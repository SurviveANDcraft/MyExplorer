//! Office (and any other) documents through the system's registered preview handlers — the same
//! renderers Explorer's preview pane uses, so slides and documents look exactly like in Office.
//! Each document gets its own STA thread: a slow or hung handler never blocks anything else.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock};

use crossbeam_channel::{unbounded, Sender};
use parking_lot::Mutex;
use serde::Serialize;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, IBindCtx, CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, STGM_READ, STGM_SHARE_DENY_NONE};
use windows::Win32::System::Ole::{IObjectWithSite, OleInitialize, OleUninitialize};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Shell::PropertiesSystem::{IInitializeWithFile, IInitializeWithStream};
use windows::Win32::UI::Shell::{
    AssocQueryStringW, IInitializeWithItem, IPreviewHandler, IPreviewHandlerFrame, IPreviewHandlerFrame_Impl,
    IPreviewHandlerVisuals, IShellItem, SHCreateItemFromParsingName, SHCreateStreamOnFileEx, ASSOCF_INIT_DEFAULTTOSTAR,
    ASSOCSTR_SHELLEXTENSION, PREVIEWHANDLERFRAMEINFO,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{VK_ESCAPE, VK_SPACE};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateAcceleratorTableW, DispatchMessageW, MsgWaitForMultipleObjects, PeekMessageW, PostThreadMessageW,
    TranslateMessage, ACCEL, FVIRTKEY, HACCEL, MSG, PM_NOREMOVE, PM_REMOVE, QS_ALLINPUT, WM_APP, WM_KEYDOWN,
};
use windows_core::{implement, Interface, GUID, PCWSTR};

use super::surface;
use crate::error::{AppError, AppResult};
use crate::util::*;

const PREVIEW_HANDLER: &str = "{8895b1c6-b41f-4c1c-a562-0d564250836f}";

/// The registered preview handler for an extension, if any.
pub fn handler_clsid(ext: &str) -> Option<GUID> {
    let e = wide(&format!(".{}", ext.trim_start_matches('.')));
    let iid = wide(PREVIEW_HANDLER);
    let mut buf = [0u16; 64];
    let mut n = buf.len() as u32;
    // SAFETY: valid strings and an out buffer of `n` u16s.
    let hr = unsafe {
        AssocQueryStringW(
            ASSOCF_INIT_DEFAULTTOSTAR,
            ASSOCSTR_SHELLEXTENSION,
            PCWSTR(e.as_ptr()),
            PCWSTR(iid.as_ptr()),
            Some(windows_core::PWSTR(buf.as_mut_ptr())),
            &mut n,
        )
    };
    if hr.is_err() {
        return None;
    }
    let s = from_wide(&buf);
    GUID::try_from(s.trim_matches(|c| c == '{' || c == '}')).ok()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OfficeState {
    id: u32,
    ready: bool,
    error: Option<String>,
}

#[derive(Serialize, Clone)]
struct SurfaceKey {
    hwnd: isize,
    key: &'static str,
}

/// Lets the host see keys the handler doesn't use (Esc / Space close Quick Look even when the
/// document has focus).
#[implement(IPreviewHandlerFrame)]
struct Frame {
    hwnd: isize,
    accel: isize,
}

impl IPreviewHandlerFrame_Impl for Frame_Impl {
    fn GetWindowContext(&self) -> windows_core::Result<PREVIEWHANDLERFRAMEINFO> {
        Ok(PREVIEWHANDLERFRAMEINFO { haccel: HACCEL(self.accel as *mut _), cAccelEntries: 2 })
    }
    fn TranslateAccelerator(&self, pmsg: *const MSG) -> windows_core::Result<()> {
        // SAFETY: the handler passes a valid MSG for the duration of the call.
        let m = unsafe { &*pmsg };
        if m.message == WM_KEYDOWN {
            let key = match m.wParam.0 as u16 {
                k if k == VK_ESCAPE.0 => Some("Escape"),
                k if k == VK_SPACE.0 => Some(" "),
                _ => None,
            };
            if let Some(key) = key {
                emit("surface-key", SurfaceKey { hwnd: self.hwnd, key });
                return Ok(());
            }
        }
        Err(windows_core::Error::from_hresult(windows::Win32::Foundation::S_FALSE))
    }
}

type Job = Box<dyn FnOnce(&mut Option<Loaded>) + Send>;

struct Loaded {
    handler: IPreviewHandler,
}

struct Session {
    tid: u32,
    tx: Sender<Job>,
    hwnd: isize,
}

impl Session {
    fn post(&self, job: Job) {
        let _ = self.tx.send(job);
        // SAFETY: waking the session thread's message loop.
        unsafe {
            let _ = PostThreadMessageW(self.tid, WM_APP, WPARAM(0), LPARAM(0));
        }
    }
}

static NEXT: AtomicU32 = AtomicU32::new(1);
static SESSIONS: LazyLock<Mutex<HashMap<u32, Arc<Session>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn spawn_thread(hwnd: isize) -> AppResult<Arc<Session>> {
    let (tx, rx) = unbounded::<Job>();
    let (tid_tx, tid_rx) = crossbeam_channel::bounded(1);
    std::thread::Builder::new()
        .name("preview-handler".into())
        .spawn(move || {
            // SAFETY: OLE (STA) for this thread; balanced at exit. PeekMessage creates the queue
            // before the id is published so posted wake-ups are never lost.
            let ole = unsafe { OleInitialize(None) }.is_ok();
            let mut msg = MSG::default();
            unsafe {
                let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            }
            let _ = tid_tx.send(unsafe { GetCurrentThreadId() });
            let mut state: Option<Loaded> = None;
            let mut quit = false;
            while !quit {
                while let Ok(job) = rx.try_recv() {
                    job(&mut state);
                    if state.is_none() && rx.is_empty() && QUIT.with(|q| q.get()) {
                        quit = true;
                    }
                }
                // SAFETY: standard message pump (COM needs it for out-of-process calls and the
                // handler's own windows).
                unsafe {
                    while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    if !quit && rx.is_empty() {
                        MsgWaitForMultipleObjects(None, false, 500, QS_ALLINPUT);
                    }
                }
            }
            if ole {
                // SAFETY: balanced with OleInitialize.
                unsafe { OleUninitialize() };
            }
        })
        .map_err(|e| AppError::io(e.to_string()))?;
    let tid = tid_rx.recv().map_err(|_| AppError::io("Preview thread failed"))?;
    Ok(Arc::new(Session { tid, tx, hwnd }))
}

thread_local! {
    static QUIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn load(path: &str, clsid: GUID, hwnd: isize, bg: u32, fg: u32) -> AppResult<Loaded> {
    // SAFETY: COM calls on this STA thread with valid arguments; interfaces released on drop.
    unsafe {
        // Out-of-process first (a crashing handler can't take the app down), like Explorer.
        let handler: IPreviewHandler = CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER)
            .or_else(|_| CoCreateInstance(&clsid, None, CLSCTX_INPROC_SERVER))
            .map_err(|e| AppError::unsupported(format!("No previewer for this file: {}", e.message())))?;
        let w = wide(path);
        let mode = (STGM_READ.0 | STGM_SHARE_DENY_NONE.0) as u32;
        let by_file = || handler.cast::<IInitializeWithFile>().and_then(|i| i.Initialize(PCWSTR(w.as_ptr()), mode));
        let by_stream = || handler.cast::<IInitializeWithStream>().and_then(|i| SHCreateStreamOnFileEx(PCWSTR(w.as_ptr()), mode, 0, false, None).and_then(|s| i.Initialize(&s, mode)));
        let by_item = || handler.cast::<IInitializeWithItem>().and_then(|i| SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(w.as_ptr()), None::<&IBindCtx>).and_then(|it| i.Initialize(&it, mode)));
        let init = by_stream().or_else(|_| by_file()).or_else(|_| by_item());
        init.map_err(|e| AppError::unsupported(format!("Couldn't open the document: {}", e.message())))?;
        let accels = [
            ACCEL { fVirt: FVIRTKEY, key: VK_ESCAPE.0, cmd: 1 },
            ACCEL { fVirt: FVIRTKEY, key: VK_SPACE.0, cmd: 2 },
        ];
        let accel = CreateAcceleratorTableW(&accels).map(|h| h.0 as isize).unwrap_or(0);
        if let Ok(site) = handler.cast::<IObjectWithSite>() {
            let frame: IPreviewHandlerFrame = Frame { hwnd, accel }.into();
            let _ = site.SetSite(&frame);
        }
        if let Ok(v) = handler.cast::<IPreviewHandlerVisuals>() {
            let _ = v.SetBackgroundColor(COLORREF(bg));
            let _ = v.SetTextColor(COLORREF(fg));
        }
        let h = HWND(hwnd as *mut _);
        let mut rc = RECT::default();
        let _ = windows::Win32::UI::WindowsAndMessaging::GetClientRect(h, &mut rc);
        handler.SetWindow(h, &rc).map_err(|e| AppError::io(e.message()))?;
        // Fails for files Office opens in Protected View (downloaded from the internet); the UI
        // then keeps the thumbnail.
        handler.DoPreview().map_err(|e| AppError::unsupported(format!("Couldn't preview the document: {}", e.message())))?;
        Ok(Loaded { handler })
    }
}

#[derive(Serialize)]
pub struct Opened {
    pub id: u32,
    pub hwnd: isize,
}

/// `bg`/`fg`: 0x00BBGGRR. Returns at once; readiness arrives as an `office-state` event.
pub async fn open(path: String, bg: u32, fg: u32) -> AppResult<Opened> {
    if crate::fs::attributes(&path).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let ext = ext_of(file_name(&path));
    let clsid = handler_clsid(&ext).ok_or_else(|| AppError::unsupported("No previewer installed for this file type"))?;
    let hwnd = surface::on_main(move || surface::create(bg)).await??;
    let s = spawn_thread(hwnd)?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    SESSIONS.lock().insert(id, s.clone());
    let sz = s.clone();
    surface::on_size(
        hwnd,
        Arc::new(move |w, h| {
            sz.post(Box::new(move |st| {
                if let Some(l) = st {
                    let rc = RECT { left: 0, top: 0, right: w, bottom: h };
                    // SAFETY: handler owned by this thread.
                    unsafe {
                        let _ = l.handler.SetRect(&rc);
                    }
                }
            }));
        }),
    );
    s.post(Box::new(move |st| {
        // Handlers fail on a hidden 1×1 window: wait (briefly) for the UI to place the surface.
        let t = std::time::Instant::now();
        while t.elapsed() < std::time::Duration::from_millis(1500) {
            let mut rc = RECT::default();
            // SAFETY: querying our own window.
            let ok = unsafe { windows::Win32::UI::WindowsAndMessaging::GetClientRect(HWND(hwnd as *mut _), &mut rc).is_ok() };
            if ok && rc.right > 8 && rc.bottom > 8 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let r = load(&path, clsid, hwnd, bg, fg);
        let (ready, error) = match r {
            Ok(l) => {
                *st = Some(l);
                (true, None)
            }
            Err(e) => (false, Some(e.message)),
        };
        emit("office-state", OfficeState { id, ready, error });
    }));
    Ok(Opened { id, hwnd })
}

pub fn place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    let s = SESSIONS.lock().get(&id).cloned().ok_or_else(|| AppError::not_found("Preview closed"))?;
    surface::place(s.hwnd, x, y, w, h, visible);
    Ok(())
}

pub fn close(id: u32) {
    let Some(s) = SESSIONS.lock().remove(&id) else { return };
    surface::hide(s.hwnd);
    let hwnd = s.hwnd;
    s.post(Box::new(move |st| {
        if let Some(l) = st.take() {
            // SAFETY: handler owned by this thread; released right after.
            unsafe {
                if let Ok(site) = l.handler.cast::<IObjectWithSite>() {
                    let _ = site.SetSite(None);
                }
                let _ = l.handler.Unload();
            }
        }
        QUIT.with(|q| q.set(true));
        surface::destroy(hwnd);
    }));
}
