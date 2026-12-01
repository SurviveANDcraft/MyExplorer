//! Staying resident: closing the main window "parks" it (hidden, its page reloaded fresh and
//! put in low-memory mode) while the process lives on in the notification area. Opening it
//! again (tray, Win+E, a folder double-clicked anywhere, the search box) just shows it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::launch::LaunchReq;

const MAIN: &str = "main";
const TRAY: &str = "myexplorer-tray";

#[derive(Debug, Clone)]
enum MainState {
    Shown,
    /// Hidden in the tray. `ready`: its page has rebooted and listens for `app:unpark`.
    /// `pending`: asked to open while the page was still reloading.
    Parked { ready: bool, pending: Option<LaunchReq> },
}

static STATE: Mutex<MainState> = Mutex::new(MainState::Shown);
/// Closing the main window parks it instead of quitting.
static RESIDENT: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainBoot {
    /// Boot hidden and wait for `app:unpark`.
    pub parked: bool,
    /// Open this instead of the usual start page (a request that came in while reloading).
    pub launch: Option<LaunchReq>,
}

pub fn set_resident(on: bool) {
    RESIDENT.store(on, Ordering::Release);
}

pub fn is_resident() -> bool {
    RESIDENT.load(Ordering::Acquire)
}

/// Started by Windows at sign-in: the main window boots hidden.
pub fn start_parked() {
    *STATE.lock() = MainState::Parked { ready: false, pending: None };
}

pub fn is_parked() -> bool {
    matches!(*STATE.lock(), MainState::Parked { .. })
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

/// The main window's close button / Alt+F4. Returns true if the close was turned into a park.
pub fn on_close_requested(app: &AppHandle) -> bool {
    if !is_resident() {
        return false;
    }
    park(app);
    true
}

fn park(app: &AppHandle) {
    let Some(w) = main_window(app) else { return };
    *STATE.lock() = MainState::Parked { ready: false, pending: None };
    let _ = w.hide();
    // The page saves its state and reloads into a fresh, hidden start page (see main_boot).
    let _ = w.emit_to(MAIN, "app:park", ());
    first_park_hint(app);
}

/// The first time closing the window leaves the app in the tray, say so once (a quiet Windows
/// notification from the tray icon), with where to turn it off.
fn first_park_hint(app: &AppHandle) {
    let marker = crate::util::data_dir().join("tray-hint-shown");
    if marker.exists() {
        return;
    }
    let Some(tray) = app.tray_by_id(TRAY) else { return };
    let Ok(hwnd) = tray.with_inner_tray_icon(|t| t.window_handle() as isize) else { return };
    let key = super::STATE.lock().config.hotkey.clone();
    let body = if key.is_empty() {
        "Closing the window keeps it ready in the notification area. To change this, go to Settings › Windows › Search from anywhere.".to_string()
    } else {
        format!("It stays in the notification area so {key} can search from anywhere. To change this, go to Settings › Windows › Search from anywhere.")
    };
    if balloon(hwnd, "MyExplorer is still running", &body) {
        let _ = std::fs::write(marker, b"");
    }
}

/// Show a notification balloon on the tray icon owned by `hwnd`. Each tray icon has its own
/// window, but its id is private to the tray crate (a small per-process counter), so try the
/// first ids: modifying an icon that isn't there fails without side effects.
fn balloon(hwnd: isize, title: &str, body: &str) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::{Shell_NotifyIconW, NIF_INFO, NIIF_NONE, NIIF_RESPECT_QUIET_TIME, NIM_MODIFY, NOTIFYICONDATAW};
    let mut nid = NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: HWND(hwnd as *mut _),
        uFlags: NIF_INFO,
        dwInfoFlags: NIIF_NONE | NIIF_RESPECT_QUIET_TIME,
        ..Default::default()
    };
    let copy = |dst: &mut [u16], s: &str| {
        let w: Vec<u16> = s.encode_utf16().take(dst.len() - 1).collect();
        dst[..w.len()].copy_from_slice(&w);
    };
    copy(&mut nid.szInfoTitle, title);
    copy(&mut nid.szInfo, body);
    (1..=64).any(|id| {
        nid.uID = id;
        // SAFETY: nid is fully initialised; the call only reads it.
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &nid).as_bool() }
    })
}

/// Called by the main page at every boot.
pub fn main_boot(app: &AppHandle) -> MainBoot {
    let mut st = STATE.lock();
    match &mut *st {
        MainState::Shown => MainBoot { parked: false, launch: None },
        MainState::Parked { pending: Some(req), .. } => {
            let launch = Some(req.clone());
            *st = MainState::Shown;
            MainBoot { parked: false, launch }
        }
        MainState::Parked { ready, pending: None } => {
            *ready = true;
            drop(st);
            if let Some(w) = main_window(app) {
                low_memory(&w, true);
            }
            MainBoot { parked: true, launch: None }
        }
    }
}

/// Bring the main window up, optionally opening `req` (None = just show what's there).
pub fn show_main(app: &AppHandle, req: Option<LaunchReq>) {
    let Some(w) = main_window(app) else { return };
    let mut st = STATE.lock();
    match &mut *st {
        MainState::Shown => {
            drop(st);
            if let Some(r) = req {
                let _ = w.emit_to(MAIN, "app:open", r);
            }
            raise(&w);
        }
        MainState::Parked { ready: false, pending } => {
            // Still reloading: the page picks this up in main_boot and shows itself.
            *pending = Some(req.unwrap_or(LaunchReq { path: None, select: None }));
        }
        MainState::Parked { ready: true, .. } => {
            *st = MainState::Shown;
            drop(st);
            low_memory(&w, false);
            // The page opens the request, then shows itself after painting it (no stale frame).
            let _ = w.emit_to(MAIN, "app:unpark", req);
            // Safety net: never leave the user without a window.
            let app2 = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(700));
                let app3 = app2.clone();
                let _ = app2.run_on_main_thread(move || {
                    if let Some(w) = main_window(&app3) {
                        if !is_parked() && !w.is_visible().unwrap_or(true) {
                            raise(&w);
                        }
                    }
                });
            });
        }
    }
}

fn raise(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    if let Ok(h) = w.hwnd() {
        super::popup::force_foreground(h);
    }
    let _ = w.set_focus();
}

/// Ask WebView2 to give back memory while the page is parked.
fn low_memory(w: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let _ = w.with_webview(move |pw| {
        // SAFETY: COM calls on the live controller, on the main thread (with_webview).
        unsafe {
            if let Ok(core) = pw.controller().CoreWebView2() {
                if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
                    let level =
                        if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
                    let _ = c19.SetMemoryUsageTargetLevel(level);
                }
            }
        }
    });
}

// ── tray ────────────────────────────────────────────────────────────────────

fn menu(app: &AppHandle, hotkey: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let search_label = if hotkey.is_empty() { "Search files".to_string() } else { format!("Search files\t{hotkey}") };
    let open = MenuItem::with_id(app, "tray-open", "Open MyExplorer", true, None::<&str>)?;
    let search = MenuItem::with_id(app, "tray-search", search_label, true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit MyExplorer", true, None::<&str>)?;
    Menu::with_items(app, &[&open, &search, &sep, &quit])
}

/// Show the tray icon (or refresh its menu); `on = false` removes it.
pub fn set_tray(app: &AppHandle, on: bool, hotkey: &str) {
    if !on {
        drop(app.remove_tray_by_id(TRAY));
        return;
    }
    if let Some(t) = app.tray_by_id(TRAY) {
        if let Ok(m) = menu(app, hotkey) {
            let _ = t.set_menu(Some(m));
        }
        return;
    }
    let Ok(m) = menu(app, hotkey) else { return };
    let mut b = TrayIconBuilder::with_id(TRAY)
        .tooltip(if cfg!(debug_assertions) { "MyExplorer Dev" } else { "MyExplorer" })
        .menu(&m)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "tray-open" => show_main(app, None),
            "tray-search" => super::popup::show_from_tray(app),
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_main(tray.app_handle(), None);
            }
        });
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    if let Err(e) = b.build(app) {
        eprintln!("[anywhere] tray icon: {e}");
    }
}
