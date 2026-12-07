//! Whether Windows is actually drawing the window backdrop (Mica on the main window, Acrylic
//! on the search popup). When it isn't — Windows 10, Transparency effects off, energy saver,
//! Remote Desktop — the transparent window would show straight through to the desktop, so the
//! UI paints its own solid background instead.

use serde::Serialize;
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_REMOTESESSION};
use windows_core::PCWSTR;

use crate::util::{from_wide, wide};

/// First Windows 11 build; Mica doesn't exist before it.
const MICA_BUILD: u32 = 22000;

#[derive(Serialize, Clone, Copy)]
pub struct Backdrop {
    /// Mica is being drawn behind the main window.
    pub mica: bool,
    /// Acrylic is being drawn behind the search popup.
    pub acrylic: bool,
}

fn read_dword(root: HKEY, sub: &str, value: &str) -> Option<u32> {
    let (s, n) = (wide(sub), wide(value));
    let mut v = 0u32;
    let mut len = 4u32;
    // SAFETY: out pointers valid for the call; len in bytes.
    let r = unsafe { RegGetValueW(root, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr()), RRF_RT_REG_DWORD, None, Some(&mut v as *mut u32 as *mut _), Some(&mut len)) };
    r.is_ok().then_some(v)
}

fn build() -> u32 {
    let (s, n) = (wide(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"), wide("CurrentBuildNumber"));
    let mut buf = [0u16; 32];
    let mut len = (buf.len() * 2) as u32;
    // SAFETY: buffer valid for the call; len in bytes.
    let r = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, PCWSTR(s.as_ptr()), PCWSTR(n.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len))
    };
    if r.is_err() {
        return 0;
    }
    from_wide(&buf).trim().parse().unwrap_or(0)
}

/// Settings → Personalization → Colors → Transparency effects (on when the value is missing).
fn transparency_on() -> bool {
    read_dword(HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "EnableTransparency") != Some(0)
}

/// Energy / battery saver turns transparency off without touching the setting above.
fn saver_on() -> bool {
    let mut s = SYSTEM_POWER_STATUS::default();
    // SAFETY: plain out-parameter call.
    unsafe { GetSystemPowerStatus(&mut s) }.is_ok() && s.SystemStatusFlag == 1
}

pub fn current() -> Backdrop {
    // SAFETY: plain metric query.
    let remote = unsafe { GetSystemMetrics(SM_REMOTESESSION) } != 0;
    let effects = transparency_on() && !saver_on() && !remote;
    Backdrop { mica: effects && build() >= MICA_BUILD, acrylic: effects }
}
