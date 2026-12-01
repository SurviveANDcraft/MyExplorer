//! Native child windows laid exactly over a DOM rect of the webview, for content WebView2 can't
//! draw itself (mpv video). Created on the main (UI) thread; positioned
//! asynchronously from any thread.

use std::collections::HashMap;
use std::sync::{LazyLock, Once};

use parking_lot::Mutex;
use serde::Serialize;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{CreateSolidBrush, DeleteObject, FillRect, HGDIOBJ};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows_core::PCWSTR;

use crate::error::{AppError, AppResult};
use crate::util::*;

const CLASS: &str = "MyExplorerPreviewSurface";
static REGISTER: Once = Once::new();

struct Meta {
    bg: COLORREF,
}
static META: LazyLock<Mutex<HashMap<isize, Meta>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Serialize, Clone)]
struct Click {
    hwnd: isize,
    double: bool,
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => {
            let bg = META.lock().get(&(hwnd.0 as isize)).map(|m| m.bg).unwrap_or(COLORREF(0));
            let mut rc = RECT::default();
            // SAFETY: hwnd is this window; wp is the HDC supplied for erasing.
            unsafe {
                let _ = GetClientRect(hwnd, &mut rc);
                let brush = CreateSolidBrush(bg);
                FillRect(windows::Win32::Graphics::Gdi::HDC(wp.0 as *mut _), &rc, brush);
                let _ = DeleteObject(HGDIOBJ(brush.0));
            }
            LRESULT(1)
        }
        // Never take activation/focus from the webview: keys keep driving the app.
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => {
            emit("surface-click", Click { hwnd: hwnd.0 as isize, double: msg == WM_LBUTTONDBLCLK });
            LRESULT(0)
        }
        WM_NCDESTROY => {
            META.lock().remove(&(hwnd.0 as isize));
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
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                lpszClassName: PCWSTR(name.as_ptr()),
                ..Default::default()
            };
            RegisterClassExW(&wc);
        }
        std::mem::forget(name);
    });
}

/// Run `f` on the main thread and wait for its result.
pub async fn on_main<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> AppResult<T> {
    let app = APP.get().ok_or_else(|| AppError::io("App not ready"))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| AppError::io(e.to_string()))?;
    rx.await.map_err(|_| AppError::io("Main thread unavailable"))
}

/// Create a hidden surface (call on the main thread). `bg` is 0x00BBGGRR.
pub fn create(bg: u32) -> AppResult<isize> {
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
    .map_err(|e| AppError::io(format!("Couldn't create preview surface: {}", e.message())))?;
    META.lock().insert(hwnd.0 as isize, Meta { bg: COLORREF(bg) });
    Ok(hwnd.0 as isize)
}

/// Position in physical px relative to the main window's client area; never blocks.
pub fn place(hwnd: isize, x: i32, y: i32, w: i32, h: i32, visible: bool) {
    let flags = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | if visible { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW };
    // SAFETY: positioning our own child window; async so the caller never waits on the UI thread.
    unsafe {
        let _ = SetWindowPos(HWND(hwnd as *mut _), Some(HWND_TOP), x, y, w.max(1), h.max(1), flags);
    }
}

/// Like `place`, but at the bottom of the z-order, under the webview: wherever the page is
/// transparent the surface shows through, and page content draws on top of it.
pub fn place_under(hwnd: isize, x: i32, y: i32, w: i32, h: i32, visible: bool) {
    let flags = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | if visible { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW };
    // SAFETY: positioning our own child window; async so the caller never waits on the UI thread.
    unsafe {
        let _ = SetWindowPos(HWND(hwnd as *mut _), Some(HWND_BOTTOM), x, y, w.max(1), h.max(1), flags);
    }
}

pub fn hide(hwnd: isize) {
    // SAFETY: hiding our own window asynchronously.
    unsafe {
        let _ = SetWindowPos(
            HWND(hwnd as *mut _),
            None,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
        );
    }
}

pub fn destroy(hwnd: isize) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(move || {
            // SAFETY: destroying our own window on its owning (main) thread.
            unsafe {
                let _ = DestroyWindow(HWND(hwnd as *mut _));
            }
        });
    }
}

