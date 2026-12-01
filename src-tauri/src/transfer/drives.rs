//! Facts about the drives a transfer touches: what kind of device (SSD, spinning disk,
//! USB, network) and which physical disk(s) back a volume. Read from Windows, never guessed:
//! anything that can't be determined is reported as `Unknown` and treated conservatively.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW, FILE_FLAGS_AND_ATTRIBUTES,
    FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::DeviceIoControl;
use windows_core::PCWSTR;

use crate::util::{from_wide, wide};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ssd,
    Hdd,
    /// USB / SD / optical: one file at a time.
    Removable,
    Network,
    Unknown,
}

impl Kind {
    /// Several files in flight at once only pays off (and never hurts) on these.
    pub fn parallel_friendly(self) -> bool {
        matches!(self, Kind::Ssd | Kind::Network)
    }
    pub fn label(self) -> &'static str {
        match self {
            Kind::Ssd => "SSD",
            Kind::Hdd => "Hard disk",
            Kind::Removable => "USB drive",
            Kind::Network => "Network",
            Kind::Unknown => "Drive",
        }
    }
}

#[derive(Clone, Debug)]
pub struct DriveInfo {
    pub kind: Kind,
    /// Volume identity (volume GUID path, or the root when there is none): same value = same volume.
    pub volume: String,
    /// Physical resources this volume lives on ("disk:0", "net:\\server"). Jobs sharing one queue.
    pub disks: Vec<String>,
}

static CACHE: LazyLock<Mutex<HashMap<String, (DriveInfo, Instant)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const TTL: Duration = Duration::from_secs(60);

/// Mount point that holds `path` ("C:\", "D:\mnt\x\", "\\server\share\"). Works for paths that don't exist yet.
pub fn volume_root(path: &str) -> String {
    let w = wide(&crate::util::long_path(path));
    let mut buf = vec![0u16; 1024];
    // SAFETY: w is null-terminated; buf is a valid out buffer.
    if unsafe { GetVolumePathNameW(PCWSTR(w.as_ptr()), &mut buf) }.is_ok() {
        let mut r = from_wide(&buf);
        if let Some(s) = r.strip_prefix("\\\\?\\") {
            r = if let Some(u) = s.strip_prefix("UNC\\") { format!("\\\\{u}") } else { s.to_string() };
        }
        if !r.ends_with('\\') {
            r.push('\\');
        }
        return r;
    }
    // Fallback: drive letter or \\server\share.
    if let Some(rest) = path.strip_prefix("\\\\") {
        let parts: Vec<&str> = rest.splitn(3, '\\').collect();
        if parts.len() >= 2 {
            return format!("\\\\{}\\{}\\", parts[0], parts[1]);
        }
    }
    path.chars().take(2).collect::<String>() + "\\"
}

pub fn info(path: &str) -> DriveInfo {
    let root = volume_root(path);
    let key = root.to_lowercase();
    if let Some((d, at)) = CACHE.lock().get(&key) {
        if at.elapsed() < TTL {
            return d.clone();
        }
    }
    let d = detect(&root);
    CACHE.lock().insert(key, (d.clone(), Instant::now()));
    d
}

const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_REMOTE: u32 = 4;
const DRIVE_CDROM: u32 = 5;
const DRIVE_RAMDISK: u32 = 6;

fn detect(root: &str) -> DriveInfo {
    let wroot = wide(root);
    // SAFETY: null-terminated root path.
    let dtype = unsafe { GetDriveTypeW(PCWSTR(wroot.as_ptr())) };
    let mut gbuf = vec![0u16; 64];
    // SAFETY: null-terminated mount point with trailing backslash; valid out buffer.
    let guid = unsafe { GetVolumeNameForVolumeMountPointW(PCWSTR(wroot.as_ptr()), &mut gbuf) }
        .ok()
        .map(|_| from_wide(&gbuf));
    let volume = guid.clone().unwrap_or_else(|| root.to_lowercase());

    if dtype == DRIVE_REMOTE || root.starts_with("\\\\") {
        let server = root.trim_start_matches('\\').split('\\').next().unwrap_or("").to_lowercase();
        let key = if root.starts_with("\\\\") { format!("net:\\\\{server}") } else { format!("net:{}", root.to_lowercase()) };
        return DriveInfo { kind: Kind::Network, volume, disks: vec![key] };
    }
    // The device behind the volume: "\\?\Volume{…}" (no trailing slash) opens the volume itself.
    let dev = guid.as_deref().map(|g| g.trim_end_matches('\\').to_string());
    let handle = dev.as_deref().and_then(open_device);
    let mut disks = Vec::new();
    let mut kind = match dtype {
        DRIVE_REMOVABLE | DRIVE_CDROM => Kind::Removable,
        DRIVE_RAMDISK => Kind::Ssd,
        DRIVE_FIXED => Kind::Unknown,
        _ => Kind::Unknown,
    };
    if let Some(h) = handle {
        disks = disk_numbers(h).into_iter().map(|n| format!("disk:{n}")).collect();
        if kind == Kind::Unknown {
            kind = match (bus_type(h), seek_penalty(h)) {
                (Some(BUS_USB | BUS_SD | BUS_MMC), _) => Kind::Removable,
                (_, Some(true)) => Kind::Hdd,
                (_, Some(false)) => Kind::Ssd,
                _ => Kind::Unknown,
            };
        }
        // SAFETY: handle opened above and not used afterwards.
        unsafe {
            let _ = CloseHandle(h);
        }
    }
    if disks.is_empty() {
        disks.push(format!("vol:{volume}"));
    }
    DriveInfo { kind, volume, disks }
}

fn open_device(path: &str) -> Option<HANDLE> {
    let w = wide(path);
    // SAFETY: null-terminated path; zero access rights are enough for the storage queries used here.
    unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
        )
    }
    .ok()
    .filter(|h| !h.is_invalid())
}

// Minimal mirrors of the storage IOCTL structs (winioctl.h).
const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;
const IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS: u32 = 0x0056_0000;
const STORAGE_DEVICE_PROPERTY: i32 = 0;
const STORAGE_DEVICE_SEEK_PENALTY_PROPERTY: i32 = 7;
const BUS_USB: i32 = 7;
const BUS_SD: i32 = 12;
const BUS_MMC: i32 = 13;

#[repr(C)]
struct PropertyQuery {
    property_id: i32,
    query_type: i32,
    additional: [u8; 4],
}

#[repr(C)]
#[derive(Default)]
struct SeekPenalty {
    version: u32,
    size: u32,
    incurs_seek_penalty: u8,
}

#[repr(C)]
#[derive(Default)]
struct DeviceDescriptor {
    version: u32,
    size: u32,
    device_type: u8,
    device_type_modifier: u8,
    removable_media: u8,
    command_queueing: u8,
    vendor_id_offset: u32,
    product_id_offset: u32,
    product_revision_offset: u32,
    serial_number_offset: u32,
    bus_type: i32,
    raw_properties_length: u32,
    raw: [u8; 4],
}

fn query<T: Default>(h: HANDLE, prop: i32) -> Option<T> {
    let q = PropertyQuery { property_id: prop, query_type: 0, additional: [0; 4] };
    let mut out = T::default();
    let mut got = 0u32;
    // SAFETY: in/out buffers are valid for their stated sizes for the duration of the call.
    unsafe {
        DeviceIoControl(
            h,
            IOCTL_STORAGE_QUERY_PROPERTY,
            Some(&q as *const _ as *const _),
            std::mem::size_of::<PropertyQuery>() as u32,
            Some(&mut out as *mut _ as *mut _),
            std::mem::size_of::<T>() as u32,
            Some(&mut got),
            None,
        )
    }
    .ok()?;
    (got as usize >= 8).then_some(out)
}

fn seek_penalty(h: HANDLE) -> Option<bool> {
    query::<SeekPenalty>(h, STORAGE_DEVICE_SEEK_PENALTY_PROPERTY)
        .filter(|s| s.size as usize >= 9)
        .map(|s| s.incurs_seek_penalty != 0)
}

fn bus_type(h: HANDLE) -> Option<i32> {
    query::<DeviceDescriptor>(h, STORAGE_DEVICE_PROPERTY).map(|d| d.bus_type)
}

fn disk_numbers(h: HANDLE) -> Vec<u32> {
    // VOLUME_DISK_EXTENTS: u32 count (+4 pad), then { u32 disk, (pad), i64 offset, i64 length } × n.
    let mut buf = vec![0u8; 8 + 24 * 16];
    let mut got = 0u32;
    // SAFETY: buf is a valid out buffer of the stated size.
    let ok = unsafe {
        DeviceIoControl(
            h,
            IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS,
            None,
            0,
            Some(buf.as_mut_ptr() as *mut _),
            buf.len() as u32,
            Some(&mut got),
            None,
        )
    }
    .is_ok();
    if !ok || got < 8 {
        return Vec::new();
    }
    let n = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let mut out = Vec::new();
    for i in 0..n.min(16) {
        let o = 8 + i * 24;
        if o + 4 > got as usize {
            break;
        }
        let d = u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]);
        if !out.contains(&d) {
            out.push(d);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn system_drive_is_detected() {
        let d = super::info("C:\\Windows");
        eprintln!("C: {d:?}");
        assert!(d.volume.starts_with("\\\\?\\Volume{"));
        assert!(!d.disks.is_empty());
        assert_eq!(super::volume_root("C:\\Windows\\System32\\does-not-exist"), "C:\\");
    }
}
