//! The floating search box: one small undecorated window, created once (hidden) and then only
//! shown and hidden, so it appears in a few milliseconds.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, SetForegroundWindow, SetWindowPos, ShowWindow,
    HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SW_RESTORE,
};

pub const LABEL: &str = "search";
/// Logical size (CSS px at 100 %).
const W: f64 = 680.0;
const H: f64 = 476.0;

static CREATING: AtomicBool = AtomicBool::new(false);
/// When the window last hid, so a click on the tray "Search" that blurred it doesn't reopen it.
static HIDDEN_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// Last placement: (x, y, scale) so an unchanged monitor costs nothing.
static PLACED: Mutex<Option<(i32, i32, u64)>> = Mutex::new(None);

/// Create the window (hidden) if it doesn't exist yet. Call off the main thread.
pub fn ensure(app: &AppHandle) {
    if app.get_webview_window(LABEL).is_some() || CREATING.swap(true, Ordering::AcqRel) {
        return;
    }
    let built = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("search.html".into()))
        .title("Search - MyExplorer")
        .inner_size(W, H)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .effects(EffectsBuilder::new().effect(Effect::Acrylic).build())
        .build();
    match built {
        Ok(w) => {
            let app2 = app.clone();
            w.on_window_event(move |e| match e {
                WindowEvent::Focused(false) => hide(&app2),
                WindowEvent::CloseRequested { api, .. } => {
                    // Alt+F4 hides; the window lives as long as the feature is on.
                    api.prevent_close();
                    hide(&app2);
                }
                _ => {}
            });
        }
        Err(e) => eprintln!("[anywhere] search window: {e}"),
    }
    CREATING.store(false, Ordering::Release);
}

/// Close the window (feature turned off).
pub fn destroy(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.destroy();
    }
    *PLACED.lock() = None;
}

fn hwnd(w: &WebviewWindow) -> Option<HWND> {
    w.hwnd().ok()
}

pub fn is_showing(app: &AppHandle) -> bool {
    app.get_webview_window(LABEL).is_some_and(|w| w.is_visible().unwrap_or(false))
}

pub fn hide(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            *HIDDEN_AT.lock() = Some(Instant::now());
            let _ = w.emit_to(LABEL, "anywhere:hidden", ());
        }
    }
}

/// The hotkey: show over whatever is in front, or hide if already showing. Main thread only.
pub fn toggle(app: &AppHandle) {
    if is_showing(app) {
        hide(app);
    } else {
        show(app);
    }
}

/// Tray "Search": the click itself blurs (and so hides) an open box; don't bounce it back.
pub fn show_from_tray(app: &AppHandle) {
    let just_hidden = HIDDEN_AT.lock().is_some_and(|t| t.elapsed() < Duration::from_millis(300));
    if !just_hidden {
        show(app);
    }
}

pub fn show(app: &AppHandle) {
    let Some(w) = app.get_webview_window(LABEL) else {
        // Only possible in the first moments after enabling: build it now, then show.
        let app2 = app.clone();
        std::thread::spawn(move || {
            ensure(&app2);
            let app3 = app2.clone();
            let _ = app2.run_on_main_thread(move || {
                if app3.get_webview_window(LABEL).is_some() {
                    show(&app3);
                }
            });
        });
        return;
    };
    let t0 = Instant::now();
    place(&w);
    let _ = w.show();
    let mut front = false;
    if let Some(h) = hwnd(&w) {
        // SAFETY: plain window calls on our own window.
        unsafe {
            let _ = SetWindowPos(h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        }
        force_foreground(h);
        // SAFETY: reads the foreground window.
        front = unsafe { GetForegroundWindow() } == h;
    }
    let _ = w.set_focus();
    let _ = w.emit_to(LABEL, "anywhere:show", ());
    if cfg!(debug_assertions) {
        eprintln!("[anywhere] shown in {:.1} ms, foreground: {front}", t0.elapsed().as_secs_f64() * 1000.0);
    }
    // Windows may still have refused the activation (it rarely does after a hotkey): retry once.
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        let app3 = app2.clone();
        let _ = app2.run_on_main_thread(move || {
            if let Some(w) = app3.get_webview_window(LABEL) {
                if let (true, Some(h)) = (w.is_visible().unwrap_or(false), hwnd(&w)) {
                    // SAFETY: reads the foreground window.
                    if unsafe { GetForegroundWindow() } != h {
                        force_foreground(h);
                        let _ = w.set_focus();
                    }
                }
            }
        });
    });
}

/// Centre on the work area of the monitor under the mouse, at that monitor's scale.
fn place(w: &WebviewWindow) {
    let app = w.app_handle();
    let mon = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = mon else {
        let _ = w.center();
        return;
    };
    let s = m.scale_factor();
    let wa = m.work_area();
    let (pw, ph) = ((W * s).round() as i32, (H * s).round() as i32);
    let x = wa.position.x + (wa.size.width as i32 - pw) / 2;
    // A little above the middle reads as centred, and leaves room below for the results.
    let y = wa.position.y + ((wa.size.height as i32 - ph).max(0) as f64 * 0.4) as i32;
    let key = (x, y, s.to_bits());
    if *PLACED.lock() == Some(key) {
        return;
    }
    // Move first: crossing to a monitor with another DPI makes Windows rescale the window,
    // so the final size and position are set after that.
    let _ = w.set_position(PhysicalPosition::new(x, y));
    let _ = w.set_size(PhysicalSize::new(pw as u32, ph as u32));
    let _ = w.set_position(PhysicalPosition::new(x, y));
    *PLACED.lock() = Some(key);
}

/// Bring our window to the front even though another app owns the foreground. Windows allows
/// it right after our hotkey; the thread-input attach covers the cases where it doesn't.
pub fn force_foreground(h: HWND) {
    // SAFETY: standard activation calls on our own window; attach is always detached again.
    unsafe {
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        if GetForegroundWindow() == h {
            return;
        }
        if SetForegroundWindow(h).as_bool() && GetForegroundWindow() == h {
            return;
        }
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, None);
        let me = GetCurrentThreadId();
        if fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, true).as_bool() {
            let _ = BringWindowToTop(h);
            let _ = SetForegroundWindow(h);
            let _ = AttachThreadInput(me, fg_thread, false);
        }
    }
}
