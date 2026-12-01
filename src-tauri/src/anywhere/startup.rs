//! Start with Windows: one per-user Run entry (HKCU, no admin) that launches the app quietly
//! into the notification area. Dev builds use their own entry name, so they never touch the
//! installed app's.

use windows::Win32::System::Registry::{
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_BINARY, RRF_RT_REG_SZ,
};
use windows_core::PCWSTR;

use crate::error::{AppError, AppResult};
use crate::util::{from_wide, wide};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// Where Settings → Apps → Startup (and Task Manager) record "disabled".
const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
pub const ARG: &str = "--background";

fn name() -> &'static str {
    if cfg!(debug_assertions) { "MyExplorer Dev" } else { "MyExplorer" }
}

fn command() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!("\"{}\" {ARG}", exe.to_string_lossy()))
}

fn read_sz(sub: &str, value: &str) -> Option<String> {
    let (s, n) = (wide(sub), wide(value));
    let mut buf = vec![0u16; 2048];
    let mut len = (buf.len() * 2) as u32;
    // SAFETY: buffers valid for the call; len in bytes.
    let r = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len))
    };
    r.is_ok().then(|| from_wide(&buf))
}

fn delete(sub: &str, value: &str) {
    let (s, n) = (wide(sub), wide(value));
    // SAFETY: plain registry call.
    let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr())) };
}

/// Windows' own Startup apps switch is off for our entry.
pub fn disabled_by_windows() -> bool {
    let (s, n) = (wide(APPROVED), wide(name()));
    let mut buf = [0u8; 16];
    let mut len = buf.len() as u32;
    // SAFETY: buffers valid for the call; len in bytes.
    let r = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr()), RRF_RT_REG_BINARY, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len))
    };
    // First byte: 2 / 6 = enabled, 3 / 7 = disabled.
    r.is_ok() && len > 0 && buf[0] & 1 == 1
}

/// Our Run entry exists and launches this exe.
pub fn is_on() -> bool {
    match (read_sz(RUN, name()), command()) {
        (Some(have), Some(want)) => have.eq_ignore_ascii_case(&want),
        _ => false,
    }
}

pub fn set(on: bool) -> AppResult<()> {
    if !on {
        delete(RUN, name());
        delete(APPROVED, name());
        return Ok(());
    }
    if is_on() && !disabled_by_windows() {
        return Ok(());
    }
    let cmd = command().ok_or_else(|| AppError::io("Can't find this app's location"))?;
    let (s, n, v) = (wide(RUN), wide(name()), wide(&cmd));
    // SAFETY: buffers valid for the call; size in bytes incl. terminator.
    let r = unsafe {
        RegSetKeyValueW(HKEY_CURRENT_USER, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr()), REG_SZ.0, Some(v.as_ptr() as *const _), (v.len() * 2) as u32)
    };
    r.ok().map_err(|e| AppError::io(format!("Couldn't add MyExplorer to startup apps: {}", e.message())))?;
    // Turning it on here also clears an old "disabled" mark from Windows' Startup apps page.
    delete(APPROVED, name());
    Ok(())
}
