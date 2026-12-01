//! The editing overlay: a transparent, borderless window owned by the main window and laid
//! exactly over the video. It hosts the editing layer (`vxo.html`) as ordinary DOM, so handles,
//! annotations and text editing get the browser's own pointer capture, cursors and 60 fps
//! painting, instead of mouse input relayed from the video window.
//!
//! The window never activates (keys stay with the main page). It follows the main window:
//! hidden while the main window is being moved or sized (an owned window can't move in the same
//! frame as its owner, so it would trail behind), and after any size or DPI change until the page
//! has placed it again for the new layout. While it's hidden, mpv draws the annotations itself
//! (see `player::set_suppress`), so nothing ever disappears.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{ClientToScreen, CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, HGDIOBJ, RGN_DIFF};
use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::error::{AppError, AppResult};
use crate::util::{main_hwnd, APP};

pub const LABEL: &str = "vxo";
const SUBCLASS_ID: usize = 0x7678_6f31;

#[derive(Default)]
struct St {
    /// Player whose bitmaps the overlay replaces.
    player: Option<u32>,
    /// Client-area rect of the stage (physical px).
    rect: (i32, i32, i32, i32),
    want: bool,
    /// The main window is in its move/size loop.
    moving: bool,
    /// Layout changed; wait for the page to place us again.
    stale: bool,
    client: (i32, i32),
    shown: bool,
    hwnd: isize,
    holes: Vec<[i32; 4]>,
}
static ST: LazyLock<Mutex<St>> = LazyLock::new(|| Mutex::new(St::default()));
static STALE_SEQ: AtomicU64 = AtomicU64::new(0);
static SUBCLASSED: Mutex<bool> = Mutex::new(false);

fn on_main(f: impl FnOnce() + Send + 'static) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(f);
    }
}

fn client_size(h: HWND) -> (i32, i32) {
    let mut rc = RECT::default();
    // SAFETY: reading our own window's client rect.
    unsafe {
        let _ = GetClientRect(h, &mut rc);
    }
    (rc.right, rc.bottom)
}

/// Show/hide/move the window to match the state. Main thread only.
fn apply() {
    let (hwnd, vis, rect, player, was) = {
        let s = ST.lock();
        let Some(main) = main_hwnd() else { return };
        // SAFETY: plain query on the main window.
        let iconic = unsafe { IsIconic(main).as_bool() };
        let vis = s.want && !s.moving && !s.stale && !iconic && s.hwnd != 0 && s.rect.2 > 4 && s.rect.3 > 4;
        (s.hwnd, vis, s.rect, s.player, s.shown)
    };
    if hwnd == 0 {
        return;
    }
    let h = HWND(hwnd as *mut _);
    if !vis {
        if was {
            // mpv draws the annotations again (off this thread: mpv calls never run on the UI
            // thread, which mpv's own window may be waiting on).
            if let Some(id) = player {
                std::thread::spawn(move || super::player::set_suppress(id, false));
            }
            // SAFETY: hiding our own window.
            unsafe {
                let _ = ShowWindow(h, SW_HIDE);
            }
            ST.lock().shown = false;
        }
        return;
    }
    let Some(main) = main_hwnd() else { return };
    let mut p = POINT { x: rect.0, y: rect.1 };
    // SAFETY: converting a point in the main window's client area to screen coordinates.
    unsafe {
        let _ = ClientToScreen(main, &mut p);
        let _ = SetWindowPos(h, None, p.x, p.y, rect.2, rect.3, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_SHOWWINDOW);
    }
    if !was {
        ST.lock().shown = true;
        // Hide mpv's copy once the overlay has had a frame to paint.
        if let Some(id) = player {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                if ST.lock().shown {
                    super::player::set_suppress(id, true);
                }
            });
        }
    }
}

fn mark_stale() {
    {
        let mut s = ST.lock();
        if s.stale {
            return;
        }
        s.stale = true;
    }
    apply();
    // Fallback: if the page doesn't place us again (layout unchanged), show where we were.
    let seq = STALE_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        on_main(move || {
            if STALE_SEQ.load(Ordering::Relaxed) == seq && ST.lock().stale {
                ST.lock().stale = false;
                apply();
            }
        });
    });
}

unsafe extern "system" fn subclass(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
    match msg {
        WM_ENTERSIZEMOVE => {
            {
                let mut s = ST.lock();
                s.moving = true;
                s.client = client_size(hwnd);
            }
            apply();
        }
        WM_EXITSIZEMOVE => {
            let resized = {
                let mut s = ST.lock();
                s.moving = false;
                client_size(hwnd) != s.client
            };
            if resized {
                mark_stale();
            } else {
                apply();
            }
        }
        WM_SIZE => {
            let moving = ST.lock().moving;
            if wp.0 as u32 != SIZE_MINIMIZED && !moving {
                let now = client_size(hwnd);
                let changed = {
                    let mut s = ST.lock();
                    let c = s.client != now;
                    s.client = now;
                    c
                };
                if changed {
                    mark_stale();
                } else {
                    apply();
                }
            }
        }
        WM_MOVE => {
            if !ST.lock().moving {
                apply();
            }
        }
        WM_DPICHANGED => mark_stale(),
        _ => {}
    }
    // SAFETY: default processing continues down the subclass chain.
    unsafe { DefSubclassProc(hwnd, msg, wp, lp) }
}

fn ensure_subclass() {
    let mut done = SUBCLASSED.lock();
    if *done {
        return;
    }
    if let Some(main) = main_hwnd() {
        // SAFETY: subclassing the main window from its own (main) thread; the proc is static.
        if unsafe { SetWindowSubclass(main, Some(subclass), SUBCLASS_ID, 0) }.as_bool() {
            *done = true;
            ST.lock().client = client_size(main);
        }
    }
}

/// Create the overlay window if needed. Off the main thread (window creation waits on it).
fn ensure(app: &AppHandle) -> AppResult<()> {
    // One creation at a time: placements arrive in bursts while the first window is still being
    // built, and each would otherwise build its own (the extra one stayed on screen, unplaced,
    // swallowing the pointer over the stage).
    static CREATING: Mutex<()> = Mutex::new(());
    let _g = CREATING.lock();
    if app.get_webview_window(LABEL).is_some() {
        return Ok(());
    }
    let main = app.get_webview_window("main").ok_or_else(|| AppError::io("No main window"))?;
    let w = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("vxo.html".into()))
        .title("Video editing layer")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .parent(&main)
        .map_err(|e| AppError::io(e.to_string()))?
        .build()
        .map_err(|e| AppError::io(format!("Couldn't create the editing layer: {e}")))?;
    let h = w.hwnd().map_err(|e| AppError::io(e.to_string()))?;
    // SAFETY: style change on our own new window: never activates, no taskbar/Alt+Tab entry.
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0) as isize);
    }
    ST.lock().hwnd = h.0 as isize;
    Ok(())
}

/// Place the overlay over the stage (client-area physical px) and show or hide it.
pub async fn place(app: AppHandle, player: u32, x: i32, y: i32, w: i32, h: i32, show: bool) -> AppResult<()> {
    // Only over a live player: a placement that arrives after the editor (or its page) is gone
    // must not bring the layer back.
    let show = show && super::player::exists(player);
    if show {
        let a = app.clone();
        tauri::async_runtime::spawn_blocking(move || ensure(&a)).await.map_err(|e| AppError::io(e.to_string()))??;
        if !super::player::exists(player) {
            // Closed while the window was being built.
            if !super::player::any() {
                release();
            }
            return Ok(());
        }
    }
    {
        let mut s = ST.lock();
        s.player = Some(player);
        s.rect = (x, y, w, h);
        s.want = show;
        s.stale = false;
    }
    STALE_SEQ.fetch_add(1, Ordering::Relaxed);
    let _ = app.run_on_main_thread(move || {
        ensure_subclass();
        apply();
    });
    Ok(())
}

/// Cut holes (physical px relative to the overlay) where page popups must show through.
pub fn clip(holes: Vec<[i32; 4]>) {
    {
        let mut s = ST.lock();
        if s.holes == holes {
            return;
        }
        s.holes = holes.clone();
    }
    on_main(move || {
        let hwnd = ST.lock().hwnd;
        if hwnd == 0 {
            return;
        }
        let h = HWND(hwnd as *mut _);
        // SAFETY: region handles are created here and owned by the window once set.
        unsafe {
            if holes.is_empty() {
                let _ = SetWindowRgn(h, None, true);
                return;
            }
            let rgn = CreateRectRgn(0, 0, 16384, 16384);
            for [x, y, w, hh] in holes {
                let hole = CreateRectRgn(x, y, x + w, y + hh);
                CombineRgn(Some(rgn), Some(rgn), Some(hole), RGN_DIFF);
                let _ = DeleteObject(HGDIOBJ(hole.0));
            }
            let _ = SetWindowRgn(h, Some(rgn), true);
        }
    });
}

/// A click on the overlay brings the app to the front (the overlay itself never activates).
pub fn activate() {
    on_main(|| {
        if let Some(main) = main_hwnd() {
            // SAFETY: activating our own main window right after the user clicked into our app.
            unsafe {
                if GetForegroundWindow() != main {
                    let _ = SetForegroundWindow(main);
                }
            }
        }
    });
}

/// No editor any more (closed, or its page is gone): hide the layer now and forget the editor's
/// placement and holes. Safe from any thread, including inside window and webview callbacks.
///
/// The window itself stays (hidden, no video in it) and is reused by the next editor: destroying
/// a WebView2 window while other webview messages are queued re-enters the runtime's event loop
/// ("RefCell already mutably borrowed" panic seen in testing). It goes with the app.
pub fn release() {
    let (hwnd, player) = {
        let mut s = ST.lock();
        s.want = false;
        s.shown = false;
        s.holes.clear();
        (s.hwnd, s.player.take())
    };
    STALE_SEQ.fetch_add(1, Ordering::Relaxed);
    if hwnd != 0 {
        let h = HWND(hwnd as *mut _);
        // SAFETY: hiding our own window (posted when called off its thread) and dropping its holes.
        unsafe {
            let _ = ShowWindowAsync(h, SW_HIDE);
        }
        on_main(move || {
            // SAFETY: our own window, on its thread.
            unsafe {
                let _ = SetWindowRgn(HWND(hwnd as *mut _), None, false);
            }
        });
    }
    if let Some(id) = player {
        // Off this thread: mpv calls never run on the UI thread.
        std::thread::spawn(move || super::player::set_suppress(id, false));
    }
}

/// The editor closed (the `vedit_ovl_close` command): same as `release`.
pub fn close(_app: &AppHandle) {
    release();
}
