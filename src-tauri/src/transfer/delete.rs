//! Permanent delete through MyExplorer's own engine (the Recycle Bin stays with Windows).
//!
//! - Each entry is opened by handle (`DELETE` access, never data access, reparse points opened
//!   as themselves) and removed with `FILE_DISPOSITION_INFO_EX` (POSIX semantics: the name is
//!   gone at once even if a scanner still holds the file; read-only ignored). Where the file
//!   system doesn't support that (FAT, some network servers) the classic disposition is used
//!   after clearing the read-only flag.
//! - Links (symlinks, junctions, mount points) are removed as links: never entered, so their
//!   targets are never touched.
//! - Folders are walked and emptied in parallel on SSD / network, one entry at a time on
//!   spinning disks and USB (the same drive facts as copy/move).
//! - Per-item errors (in use, access denied) are collected; nothing that failed is reported as
//!   deleted. Locations that need administrator rights go to the shell so its prompt appears.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use parking_lot::Mutex;
use rayon::prelude::*;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, RemoveDirectoryW,
    SetFileAttributesW, SetFileInformationByHandle, FileDispositionInfo, FileDispositionInfoEx, FILE_FLAGS_AND_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FIND_FIRST_EX_FLAGS, OPEN_EXISTING, WIN32_FIND_DATAW,
};
use windows_core::PCWSTR;

use super::run::ext;
use super::{bump, drives, FileError, Job, Strategy, Top};
use crate::error::AppError;
use crate::fs::for_each_entry;
use crate::util::*;

/// Entries in flight at once on SSD / network (see bench_delete).
pub const PARALLEL: usize = 8;

const DELETE_ACCESS: u32 = 0x0001_0000;
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
const DISPOSITION_DELETE: u32 = 0x1;
const DISPOSITION_POSIX: u32 = 0x2;
const DISPOSITION_IGNORE_READONLY: u32 = 0x10;

const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_PATH_NOT_FOUND: u32 = 3;
const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_INVALID_FUNCTION: u32 = 1;
const ERROR_NOT_SUPPORTED: u32 = 50;
const ERROR_INVALID_PARAMETER: u32 = 87;
const ERROR_DIR_NOT_EMPTY: u32 = 145;
const ERROR_ALREADY_EXISTS: u32 = 183;

/// Tags of reparse points that are links to somewhere else (never entered).
const TAG_MOUNT_POINT: u32 = 0xA000_0003; // junctions and volume mount points
const TAG_SYMLINK: u32 = 0xA000_000C;

fn last_error() -> u32 {
    // SAFETY: trivially safe.
    unsafe { windows::Win32::Foundation::GetLastError().0 }
}

/// Attributes and reparse tag of `path` itself (not its target). None = it isn't there.
pub fn entry_info(path: &str) -> Option<(u32, u32, u64)> {
    let w = ext(path);
    let mut data = WIN32_FIND_DATAW::default();
    // SAFETY: w is null-terminated; data is a valid out buffer.
    let h = unsafe {
        FindFirstFileExW(PCWSTR(w.as_ptr()), FindExInfoBasic, &mut data as *mut _ as *mut _, FindExSearchNameMatch, None, FIND_FIRST_EX_FLAGS(0))
    }
    .ok()?;
    // SAFETY: valid find handle.
    unsafe {
        let _ = FindClose(h);
    }
    let a = data.dwFileAttributes;
    let tag = if a & FA_REPARSE != 0 { data.dwReserved0 } else { 0 };
    let size = if a & FA_DIRECTORY != 0 { 0 } else { ((data.nFileSizeHigh as u64) << 32) | data.nFileSizeLow as u64 };
    Some((a, tag, size))
}

/// A folder entry that must be removed as itself, never entered.
fn is_link_dir(attrs: u32, tag: u32) -> bool {
    attrs & FA_REPARSE != 0 && (tag == TAG_MOUNT_POINT || tag == TAG_SYMLINK || attrs_to_flags(attrs, Some(tag)) & F_LINK != 0)
}

/// Benchmarks: measure the classic disposition path.
#[cfg(test)]
pub static FORCE_CLASSIC: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn use_ex() -> bool {
    #[cfg(test)]
    if FORCE_CLASSIC.load(Ordering::Relaxed) {
        return false;
    }
    true
}

#[repr(C)]
struct DispositionEx {
    flags: u32,
}
#[repr(C)]
struct Disposition {
    delete: u8,
}

/// Remove one file, empty folder or link by handle. Err(win32 code).
pub fn remove_entry(path: &str, dir: bool) -> Result<(), u32> {
    let w = ext(path);
    let flags = OPEN_REPARSE_POINT | if dir { BACKUP_SEMANTICS } else { 0 };
    // SAFETY: null-terminated path; only DELETE access, so no data is ever read (no cloud recall).
    let h: HANDLE = match unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            DELETE_ACCESS,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(flags),
            None,
        )
    } {
        Ok(h) => h,
        Err(e) => {
            let c = win32_code(&e);
            return Err(if c == 0 { last_error() } else { c });
        }
    };
    let r = set_delete(h, path);
    // SAFETY: handle opened above; the entry goes away when it closes (classic disposition).
    unsafe {
        let _ = CloseHandle(h);
    }
    r
}

fn set_delete(h: HANDLE, path: &str) -> Result<(), u32> {
    if use_ex() {
        let info = DispositionEx { flags: DISPOSITION_DELETE | DISPOSITION_POSIX | DISPOSITION_IGNORE_READONLY };
        // SAFETY: valid handle; info is a FILE_DISPOSITION_INFO_EX of the stated size.
        let r = unsafe {
            SetFileInformationByHandle(h, FileDispositionInfoEx, &info as *const _ as *const _, std::mem::size_of::<DispositionEx>() as u32)
        };
        match r {
            Ok(()) => return Ok(()),
            Err(e) => {
                let c = win32_code(&e);
                if !matches!(c, ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED | ERROR_INVALID_FUNCTION) {
                    return Err(c);
                }
                // Not supported here (FAT, older servers): classic disposition below.
            }
        }
    }
    let info = Disposition { delete: 1 };
    // SAFETY: valid handle; info is a FILE_DISPOSITION_INFO of the stated size.
    let set = |h: HANDLE| unsafe {
        SetFileInformationByHandle(h, FileDispositionInfo, &info as *const _ as *const _, std::mem::size_of::<Disposition>() as u32)
    };
    match set(h) {
        Ok(()) => Ok(()),
        Err(e) => {
            let c = win32_code(&e);
            if c == ERROR_ACCESS_DENIED && crate::fs::attributes(path).is_some_and(|a| a & FA_READONLY != 0) {
                let w = ext(path);
                let keep = crate::fs::attributes(path).unwrap_or(0) & !(FA_READONLY | FA_DIRECTORY | FA_REPARSE);
                // SAFETY: null-terminated path.
                unsafe {
                    let _ = SetFileAttributesW(PCWSTR(w.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(if keep == 0 { FA_NORMAL } else { keep }));
                }
                return set(h).map_err(|e| win32_code(&e));
            }
            Err(c)
        }
    }
}

/// Can we create entries in `dir`? Asked only after access denied: tells a protected location
/// (needs elevation) from a locked or protected item.
fn writable(dir: &str) -> bool {
    let probe = join(dir, &format!(".mx-probe-{}", std::process::id()));
    let w = ext(&probe);
    // SAFETY: null-terminated path; the probe folder is removed right away.
    unsafe {
        if CreateDirectoryW(PCWSTR(w.as_ptr()), None).is_ok() {
            let _ = RemoveDirectoryW(PCWSTR(w.as_ptr()));
            true
        } else {
            last_error() == ERROR_ALREADY_EXISTS
        }
    }
}

// ── which deletes the engine takes ───────────────────────────────────────────

fn env_dir(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty()).map(|v| norm_path(&v).to_lowercase())
}

fn inside_or_equal(p: &str, root: &str) -> bool {
    p == root || p.starts_with(&format!("{}\\", root.trim_end_matches('\\')))
}

/// Should this permanent delete go to the shell instead of the engine? Drive roots, system
/// and program folders (the shell refuses or asks for permission), the user profile root,
/// cloud-synced folders (their provider is in charge) and network paths.
pub fn shell_only(path: &str) -> bool {
    let p = norm_path(path).to_lowercase();
    if parent_of(&p).is_none() || p.starts_with("\\\\") || p.len() < 4 {
        return true;
    }
    let root = drives::volume_root(&p).to_lowercase();
    if root.trim_end_matches('\\') == p.trim_end_matches('\\') {
        return true; // a volume (or a volume mounted in a folder)
    }
    for v in ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
        if env_dir(v).is_some_and(|r| inside_or_equal(&p, &r)) {
            return true;
        }
    }
    for v in ["USERPROFILE", "PUBLIC"] {
        if env_dir(v).is_some_and(|r| p == r || parent_of(&r).is_some_and(|u| p == u.to_lowercase())) {
            return true;
        }
    }
    // SAFETY: null-terminated root path.
    let dtype = unsafe { windows::Win32::Storage::FileSystem::GetDriveTypeW(PCWSTR(wide(&root).as_ptr())) };
    if dtype == 4 {
        return true; // mapped network drive
    }
    match entry_info(&p) {
        Some((a, tag, _)) => is_cloud_attrs(a) || (a & FA_REPARSE != 0 && !is_link_dir(a, tag) && a & FA_DIRECTORY != 0),
        None => true,
    }
}

pub fn strategy(tops: &[Top]) -> Strategy {
    let mut kinds = Vec::new();
    let mut disks: Vec<String> = Vec::new();
    for t in tops.iter().take(64) {
        let d = drives::info(&t.src);
        kinds.push(d.kind);
        for k in d.disks {
            if !disks.contains(&k) {
                disks.push(k);
            }
        }
    }
    let par = !kinds.is_empty() && kinds.iter().all(|k| k.parallel_friendly());
    let kind = kinds.first().copied().unwrap_or(drives::Kind::Unknown);
    let label = if par { format!("{} · {PARALLEL} at a time", kind.label()) } else { format!("{} · one at a time", kind.label()) };
    Strategy { parallel: if par { PARALLEL } else { 1 }, disks, label, unbuffered_from: u64::MAX }
}

// ── Recycle Bin jobs (Windows does the work) ────────────────────────────────

/// Flags for Recycle Bin jobs: today's flags, plus no shell progress window (the job shows in
/// the transfers panel). The shell's own error, "too big for the Recycle Bin" and permission
/// prompts still appear.
pub const RECYCLE_FLAGS: u32 = crate::shellops::DELETE_RECYCLE | 0x0004; // FOF_SILENT

pub fn execute_recycle(job: &Arc<Job>) {
    let tops: Vec<String> = job.inner.lock().tops.iter().map(|t| t.src.clone()).collect();
    job.total_files.store(tops.len() as u64, Ordering::Relaxed);
    job.counting.store(false, Ordering::Relaxed);
    bump();
    // SAFETY: OLE for this job thread (IFileOperation needs an STA); balanced below.
    let ole = unsafe { windows::Win32::System::Ole::OleInitialize(None) }.is_ok();
    let r = crate::shellops::shell_delete_blocking(&tops, RECYCLE_FLAGS, Some(job.clone()));
    if ole {
        // SAFETY: balanced with OleInitialize above.
        unsafe { windows::Win32::System::Ole::OleUninitialize() };
    }
    let mut errors: Vec<FileError> = Vec::new();
    let mut recycled = Vec::new();
    match r {
        Ok(sd) => {
            recycled = sd.recycled;
            for (p, e) in sd.failed {
                if e.code != "cancelled" {
                    errors.push(FileError { path: p, dest: String::new(), code: e.code, message: e.message });
                }
            }
        }
        Err(e) if e.code == "cancelled" => {}
        Err(e) => {
            for p in &tops {
                errors.push(FileError { path: p.clone(), dest: String::new(), code: e.code, message: e.message.clone() });
            }
        }
    }
    // Truthful results: whatever is still there was not deleted; whatever is gone is not an error.
    errors.retain(|e| crate::fs::attributes(&e.path).is_some());
    let mut g = job.inner.lock();
    g.retry = if errors.is_empty() { Vec::new() } else { errors.iter().map(|e| (e.path.clone(), String::new())).collect() };
    g.errors = errors;
    g.fresh = recycled;
}

// ── running a delete job ────────────────────────────────────────────────────

struct Del<'a> {
    job: &'a Job,
    errors: Mutex<Vec<FileError>>,
    /// Tops that hit access denied in a location we can't write to: handed to the shell.
    elevate: Mutex<Vec<String>>,
    top: usize,
}

impl Del<'_> {
    fn fail(&self, path: &str, code: u32) {
        let e = AppError::from_win32(code, "");
        let message = match code {
            32 | 33 => "In use by another program".to_string(),
            ERROR_DIR_NOT_EMPTY => "The folder isn't empty (something was added or couldn't be deleted)".to_string(),
            206 => "The path is too long".to_string(),
            _ => e.message,
        };
        self.errors.lock().push(FileError { path: path.to_string(), dest: String::new(), code: e.code, message });
        bump();
    }
    fn done(&self, bytes: u64) {
        self.job.done_files.fetch_add(1, Ordering::Relaxed);
        self.job.done_bytes.fetch_add(bytes, Ordering::Relaxed);
    }
    fn count(&self, files: u64, bytes: u64) {
        self.job.total_files.fetch_add(files, Ordering::Relaxed);
        self.job.total_bytes.fetch_add(bytes, Ordering::Relaxed);
    }
    fn set_current(&self, p: &str) {
        if let Some(mut g) = self.job.inner.try_lock() {
            g.current.clear();
            g.current.push_str(file_name(p));
        }
    }
    /// Remove one entry; true if it's gone.
    fn remove(&self, path: &str, dir: bool, size: u64, tops: &[Top]) -> bool {
        match remove_entry(path, dir) {
            Ok(()) => {
                self.done(size);
                true
            }
            Err(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => true, // already gone
            Err(ERROR_ACCESS_DENIED) if !writable(parent_of(path).unwrap_or("")) => {
                // A protected location: the shell asks for permission at the end.
                let top = &tops[self.top].src;
                let mut el = self.elevate.lock();
                if !el.iter().any(|t| t.eq_ignore_ascii_case(top)) {
                    el.push(top.clone());
                }
                false
            }
            Err(c) => {
                self.fail(path, c);
                false
            }
        }
    }
}

pub fn execute(job: &Arc<Job>) {
    let (tops, strategy) = {
        let g = job.inner.lock();
        (g.tops.clone(), g.strategy.clone())
    };
    let hint_tops: Vec<String> = tops.iter().map(|t| t.src.clone()).collect();
    let hj = job.clone();
    std::thread::spawn(move || super::run::index_hint(&hj, &hint_tops));

    let mut d = Del { job, errors: Mutex::new(Vec::new()), elevate: Mutex::new(Vec::new()), top: 0 };
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(strategy.parallel.max(1))
        .thread_name(|i| format!("delete-{i}"))
        .stack_size(32 << 20) // deep trees recurse (reserved, not committed)
        .build();
    let run_all = |d: &mut Del| {
        for (i, t) in tops.iter().enumerate() {
            if !job.wait_if_paused() {
                break;
            }
            d.top = i;
            delete_top(d, &t.src, &tops);
        }
    };
    match pool {
        Ok(p) => p.install(|| run_all(&mut d)),
        Err(_) => run_all(&mut d),
    }
    job.counting.store(false, Ordering::Relaxed);
    bump();

    // Protected locations: the shell's permission prompt, then its own delete.
    let elevate = std::mem::take(&mut *d.elevate.lock());
    if !elevate.is_empty() && !job.cancelled() {
        job.inner.lock().current = "Waiting for permission…".into();
        bump();
        let r = tauri::async_runtime::block_on(crate::shellops::delete_confirmed(elevate.clone()));
        for s in &elevate {
            if crate::fs::attributes(s).is_none() {
                continue;
            }
            let (code, message) = match &r {
                Err(e) if e.code == "cancelled" => ("access_denied", "Administrator permission was not given".to_string()),
                Err(e) => (e.code, e.message.clone()),
                Ok(()) => ("access_denied", "Access denied".to_string()),
            };
            d.errors.lock().push(FileError { path: s.clone(), dest: String::new(), code, message });
        }
    }

    let mut errors = std::mem::take(&mut *d.errors.lock());
    // Never report an item as failed once it is gone, nor as deleted while it is still there.
    errors.retain(|e| crate::fs::attributes(&e.path).is_some());
    let mut g = job.inner.lock();
    // Retry: whatever is left of each top (the engine finishes what's there).
    g.retry = tops.iter().filter(|t| crate::fs::attributes(&t.src).is_some()).map(|t| (t.src.clone(), String::new())).collect();
    if errors.is_empty() && !job.cancelled() {
        g.retry.clear();
    }
    g.errors = errors;
    g.dest_paths = Vec::new();
}

fn delete_top(d: &Del, path: &str, tops: &[Top]) {
    let Some((attrs, tag, size)) = entry_info(path) else {
        return; // already gone
    };
    if attrs & FA_DIRECTORY == 0 {
        d.count(1, size);
        d.set_current(path);
        d.remove(path, false, size, tops);
        bump();
        return;
    }
    d.count(1, 0);
    if is_link_dir(attrs, tag) {
        d.remove(path, true, 0, tops);
        return;
    }
    delete_dir(d, path, tops, 0);
}

/// Empty `dir` (in parallel where the strategy allows) and remove it. True if it's gone.
fn delete_dir(d: &Del, dir: &str, tops: &[Top], depth: u32) -> bool {
    if !d.job.wait_if_paused() {
        return false;
    }
    if depth > 1024 {
        d.fail(dir, 206);
        return false;
    }
    let mut files: Vec<(String, u64)> = Vec::new();
    let mut dirs: Vec<(String, bool)> = Vec::new();
    if let Err(e) = for_each_entry(dir, |e| {
        let name = String::from_utf16_lossy(e.name);
        if e.attrs & FA_DIRECTORY != 0 {
            dirs.push((join(dir, &name), is_link_dir(e.attrs, e.tag)));
        } else {
            files.push((join(dir, &name), e.size));
        }
    }) {
        if e.code == "not_found" {
            return true;
        }
        d.fail(dir, if e.code == "access_denied" { ERROR_ACCESS_DENIED } else { 1117 });
        return false;
    }
    let bytes: u64 = files.iter().map(|f| f.1).sum();
    d.count((files.len() + dirs.len()) as u64, bytes);
    if let Some(f) = files.first() {
        d.set_current(&f.0);
    }
    let files_ok = files
        .par_iter()
        .map(|(p, size)| d.job.wait_if_paused() && d.remove(p, false, *size, tops))
        .fold(|| true, |a, b| a & b)
        .reduce(|| true, |a, b| a & b);
    let dirs_ok = dirs
        .par_iter()
        .map(|(p, link)| {
            if !d.job.wait_if_paused() {
                return false;
            }
            if *link {
                d.remove(p, true, 0, tops)
            } else {
                delete_dir(d, p, tops, depth + 1)
            }
        })
        .fold(|| true, |a, b| a & b)
        .reduce(|| true, |a, b| a & b);
    bump();
    if !(files_ok && dirs_ok) || d.job.cancelled() {
        return false;
    }
    remove_dir_retry(d, dir, tops)
}

/// A folder whose last entries were deleted classically can still be "not empty" for a moment.
fn remove_dir_retry(d: &Del, dir: &str, tops: &[Top]) -> bool {
    for i in 0..5 {
        match remove_entry(dir, true) {
            Ok(()) => {
                d.done(0);
                return true;
            }
            Err(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => return true,
            Err(ERROR_DIR_NOT_EMPTY) if i < 4 => std::thread::sleep(std::time::Duration::from_millis(20 << i)),
            Err(_) => return d.remove(dir, true, 0, tops),
        }
    }
    false
}
