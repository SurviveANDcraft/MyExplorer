//! The editor's video window: a native child laid over the stage, on top of the webview
//! (WebView2 can't show native windows through transparent page areas). Because it covers the
//! page there, it forwards the mouse to the page (which hit-tests its own invisible overlay
//! layout), shows the cursor the page asks for, and can cut holes for popups (menus, tooltips,
//! sheets) so they stay visible over the video.

use std::collections::HashMap;
use std::sync::{LazyLock, Once};

use parking_lot::Mutex;
use serde::Serialize;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, FillRect, ScreenToClient, SetWindowRgn, HDC, HGDIOBJ, RGN_DIFF};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT, VK_CONTROL, VK_MENU, VK_SHIFT};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows_core::PCWSTR;

use crate::error::{AppError, AppResult};
use crate::util::*;

const CLASS: &str = "MyExplorerVideoEditSurface";
const MOUSELEAVE: u32 = 0x02A3;

fn on_main_detached(f: impl FnOnce() + Send + 'static) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(f);
    }
}
static REGISTER: Once = Once::new();

struct Meta {
    player: u32,
    bg: COLORREF,
    cursor: PCWSTR,
    tracking: bool,
}
// SAFETY: PCWSTR here is always one of the static IDC_* resource ids.
unsafe impl Send for Meta {}
static META: LazyLock<Mutex<HashMap<isize, Meta>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Pointer input over the video, in physical px relative to the surface.
#[derive(Serialize, Clone)]
struct Pointer {
    id: u32,
    /// down | up | move | leave | wheel
    k: &'static str,
    x: i32,
    y: i32,
    /// 0 left, 2 right.
    b: u8,
    /// 1 single, 2 double click.
    n: u8,
    shift: bool,
    ctrl: bool,
    alt: bool,
    /// Wheel delta (120 per notch, positive = away from the user).
    d: i32,
}

fn xy(lp: LPARAM) -> (i32, i32) {
    ((lp.0 & 0xffff) as i16 as i32, ((lp.0 >> 16) & 0xffff) as i16 as i32)
}

fn send(hwnd: HWND, k: &'static str, x: i32, y: i32, b: u8, n: u8, d: i32) {
    let Some(id) = META.lock().get(&(hwnd.0 as isize)).map(|m| m.player) else { return };
    // SAFETY: plain key-state queries.
    let down = |vk: i32| unsafe { GetKeyState(vk) } < 0;
    emit(
        "vedit:pointer",
        Pointer { id, k, x, y, b, n, shift: down(VK_SHIFT.0 as i32), ctrl: down(VK_CONTROL.0 as i32), alt: down(VK_MENU.0 as i32), d },
    );
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let key = hwnd.0 as isize;
    match msg {
        WM_ERASEBKGND => {
            let bg = META.lock().get(&key).map(|m| m.bg).unwrap_or(COLORREF(0));
            let mut rc = RECT::default();
            // SAFETY: hwnd is this window; wp is the HDC supplied for erasing.
            unsafe {
                let _ = GetClientRect(hwnd, &mut rc);
                let brush = CreateSolidBrush(bg);
                FillRect(HDC(wp.0 as *mut _), &rc, brush);
                let _ = DeleteObject(HGDIOBJ(brush.0));
            }
            LRESULT(1)
        }
        // Never take activation/focus from the webview: keys keep driving the editor.
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_SETCURSOR => {
            let c = META.lock().get(&key).map(|m| m.cursor).unwrap_or(IDC_ARROW);
            // SAFETY: loading a shared system cursor.
            unsafe { SetCursor(LoadCursorW(None, c).ok()) };
            LRESULT(1)
        }
        WM_MOUSEMOVE => {
            let start = META.lock().get_mut(&key).map(|m| !std::mem::replace(&mut m.tracking, true)).unwrap_or(false);
            if start {
                let mut t = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, dwHoverTime: 0 };
                // SAFETY: tracking our own window.
                unsafe {
                    let _ = TrackMouseEvent(&mut t);
                }
            }
            let (x, y) = xy(lp);
            send(hwnd, "move", x, y, 0, 0, 0);
            LRESULT(0)
        }
        MOUSELEAVE => {
            if let Some(m) = META.lock().get_mut(&key) {
                m.tracking = false;
            }
            send(hwnd, "leave", 0, 0, 0, 0, 0);
            LRESULT(0)
        }
        WM_LBUTTONDOWN | WM_LBUTTONDBLCLK | WM_RBUTTONDOWN => {
            // SAFETY: capture so drags keep reporting outside the window.
            unsafe { SetCapture(hwnd) };
            let (x, y) = xy(lp);
            send(hwnd, "down", x, y, if msg == WM_RBUTTONDOWN { 2 } else { 0 }, if msg == WM_LBUTTONDBLCLK { 2 } else { 1 }, 0);
            LRESULT(0)
        }
        WM_LBUTTONUP | WM_RBUTTONUP => {
            // SAFETY: releasing our own capture.
            unsafe {
                let _ = ReleaseCapture();
            }
            let (x, y) = xy(lp);
            send(hwnd, "up", x, y, if msg == WM_RBUTTONUP { 2 } else { 0 }, 1, 0);
            LRESULT(0)
        }
        WM_MOUSEWHEEL => {
            let (sx, sy) = xy(lp);
            let mut p = POINT { x: sx, y: sy };
            // SAFETY: converting screen to client coordinates of our window.
            unsafe {
                let _ = ScreenToClient(hwnd, &mut p);
            }
            let d = ((wp.0 >> 16) & 0xffff) as i16 as i32;
            send(hwnd, "wheel", p.x, p.y, 0, 0, d);
            LRESULT(0)
        }
        WM_NCDESTROY => {
            META.lock().remove(&key);
            // SAFETY: default handling for the final message.
            unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
        }
        // SAFETY: default handling.
        _ => unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    }
}

fn register() {
    REGISTER.call_once(|| {
        let name = wide(CLASS);
        // SAFETY: registering a window class with a static wndproc and a leaked class name.
        unsafe {
            let hinst = GetModuleHandleW(None).unwrap_or_default();
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_DBLCLKS,
                lpfnWndProc: Some(wndproc),
                hInstance: hinst.into(),
                lpszClassName: PCWSTR(name.as_ptr()),
                ..Default::default()
            };
            RegisterClassExW(&wc);
        }
        std::mem::forget(name);
    });
}

/// Create the hidden surface for `player` (call on the main thread). `bg` is 0x00BBGGRR.
pub fn create(player: u32, bg: u32) -> AppResult<isize> {
    register();
    let parent = main_hwnd().ok_or_else(|| AppError::io("No main window"))?;
    let name = wide(CLASS);
    // SAFETY: child of the live main window; class registered above.
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_NOPARENTNOTIFY,
            PCWSTR(name.as_ptr()),
            PCWSTR::null(),
            WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0,
            0,
            1,
            1,
            Some(parent),
            None,
            GetModuleHandleW(None).ok().map(|h| h.into()),
            None,
        )
    }
    .map_err(|e| AppError::io(format!("Couldn't create the video surface: {}", e.message())))?;
    META.lock().insert(hwnd.0 as isize, Meta { player, bg: COLORREF(bg), cursor: IDC_ARROW, tracking: false });
    Ok(hwnd.0 as isize)
}

/// Position in physical px relative to the main window's client area, above the webview.
pub fn place(hwnd: isize, x: i32, y: i32, w: i32, h: i32, visible: bool) {
    let flags = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | if visible { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW };
    // SAFETY: positioning our own child window; async so the caller never waits on the UI thread.
    unsafe {
        let _ = SetWindowPos(HWND(hwnd as *mut _), Some(HWND_TOP), x, y, w.max(1), h.max(1), flags);
    }
}

pub fn hide(hwnd: isize) {
    // SAFETY: hiding our own window asynchronously.
    unsafe {
        let _ = SetWindowPos(HWND(hwnd as *mut _), None, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER);
    }
}

pub fn set_cursor(hwnd: isize, name: &str) {
    let c = match name {
        "move" | "grabbing" => IDC_SIZEALL,
        "crosshair" => IDC_CROSS,
        "ew-resize" | "col-resize" => IDC_SIZEWE,
        "ns-resize" | "row-resize" => IDC_SIZENS,
        "nwse-resize" => IDC_SIZENWSE,
        "nesw-resize" => IDC_SIZENESW,
        "pointer" | "grab" => IDC_HAND,
        "text" => IDC_IBEAM,
        _ => IDC_ARROW,
    };
    let changed = META.lock().get_mut(&hwnd).map(|m| std::mem::replace(&mut m.cursor, c) != c).unwrap_or(false);
    if changed {
        let cid = c.0 as usize;
        // Apply now if the pointer is over the window (WM_SETCURSOR only comes on the next move).
        on_main_detached(move || {
            let c = PCWSTR(cid as *const u16);
            let mut p = POINT::default();
            // SAFETY: cursor queries on the UI thread.
            unsafe {
                if GetCursorPos(&mut p).is_ok() && WindowFromPoint(p).0 as isize == hwnd {
                    SetCursor(LoadCursorW(None, c).ok());
                }
            }
        });
    }
}

/// Cut `holes` (physical px, relative to the surface) out of the window so page popups show.
pub fn clip(hwnd: isize, holes: Vec<[i32; 4]>) {
    on_main_detached(move || {
        let h = HWND(hwnd as *mut _);
        // SAFETY: region handles are created here and owned by the window once set.
        unsafe {
            if holes.is_empty() {
                let _ = SetWindowRgn(h, None, true);
                return;
            }
            let mut rc = RECT::default();
            let _ = GetClientRect(h, &mut rc);
            let rgn = CreateRectRgn(0, 0, rc.right, rc.bottom);
            for [x, y, w, hh] in holes {
                let hole = CreateRectRgn(x, y, x + w, y + hh);
                CombineRgn(Some(rgn), Some(rgn), Some(hole), RGN_DIFF);
                let _ = DeleteObject(HGDIOBJ(hole.0));
            }
            let _ = SetWindowRgn(h, Some(rgn), true);
        }
    });
}

pub fn destroy(hwnd: isize) {
    on_main_detached(move || {
        // SAFETY: destroying our own window on its owning (main) thread.
        unsafe {
            let _ = DestroyWindow(HWND(hwnd as *mut _));
        }
    });
}
