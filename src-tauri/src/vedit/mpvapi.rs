//! The libmpv entry points the video editor uses, resolved from the same bundled
//! libmpv-2.dll the preview loads (the DLL is mapped once per process either way).

use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::OnceLock;

use parking_lot::RwLock;

use windows::Win32::Foundation::{FARPROC, HMODULE};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
use windows_core::{PCSTR, PCWSTR};

use crate::error::{AppError, AppResult};
use crate::util::wide;

pub type Handle = *mut c_void;

#[repr(C)]
pub struct Event {
    pub event_id: i32,
    pub error: i32,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}
#[repr(C)]
pub struct EventProperty {
    pub name: *const c_char,
    pub format: i32,
    pub data: *mut c_void,
}
#[repr(C)]
pub struct EventEndFile {
    pub reason: i32,
    pub error: i32,
}

pub const FMT_STRING: i32 = 1;
pub const FMT_FLAG: i32 = 3;
pub const FMT_INT64: i32 = 4;
pub const FMT_DOUBLE: i32 = 5;
pub const EV_SHUTDOWN: i32 = 1;
pub const EV_END_FILE: i32 = 7;
pub const EV_FILE_LOADED: i32 = 8;
pub const EV_VIDEO_RECONFIG: i32 = 17;
pub const EV_PLAYBACK_RESTART: i32 = 21;
pub const EV_PROPERTY_CHANGE: i32 = 22;
pub const END_ERROR: i32 = 4;

pub struct Api {
    pub create: unsafe extern "C" fn() -> Handle,
    pub initialize: unsafe extern "C" fn(Handle) -> i32,
    pub set_option_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> i32,
    pub command: unsafe extern "C" fn(Handle, *const *const c_char) -> i32,
    pub command_async: unsafe extern "C" fn(Handle, u64, *const *const c_char) -> i32,
    pub set_property_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> i32,
    pub observe_property: unsafe extern "C" fn(Handle, u64, *const c_char, i32) -> i32,
    pub wait_event: unsafe extern "C" fn(Handle, f64) -> *mut Event,
    pub wakeup: unsafe extern "C" fn(Handle),
    pub error_string: unsafe extern "C" fn(i32) -> *const c_char,
    pub terminate_destroy: unsafe extern "C" fn(Handle),
    pub get_property_string: unsafe extern "C" fn(Handle, *const c_char) -> *mut c_char,
    pub free: unsafe extern "C" fn(*mut c_void),
    /// mpv_stream_cb_add_ro (custom read-only protocols), if this libmpv has it.
    pub stream_cb_add_ro: Option<unsafe extern "C" fn(Handle, *const c_char, *mut c_void, StreamOpenFn) -> i32>,
}

/// mpv_stream_cb_info: filled in by a protocol's open callback.
#[repr(C)]
pub struct StreamCbInfo {
    pub cookie: *mut c_void,
    pub read_fn: Option<unsafe extern "C" fn(*mut c_void, *mut c_char, u64) -> i64>,
    pub seek_fn: Option<unsafe extern "C" fn(*mut c_void, i64) -> i64>,
    pub size_fn: Option<unsafe extern "C" fn(*mut c_void) -> i64>,
    pub close_fn: Option<unsafe extern "C" fn(*mut c_void)>,
    pub cancel_fn: Option<unsafe extern "C" fn(*mut c_void)>,
}
pub type StreamOpenFn = unsafe extern "C" fn(*mut c_void, *mut c_char, *mut StreamCbInfo) -> i32;
pub const ERR_LOADING_FAILED: i32 = -13;
// SAFETY: plain function pointers into a DLL that stays loaded for the process lifetime.
unsafe impl Send for Api {}
unsafe impl Sync for Api {}

fn dll_path() -> Option<std::path::PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let mut cands = vec![exe_dir.join("libmpv-2.dll")];
    if cfg!(debug_assertions) {
        cands.push(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bin").join("libmpv-2.dll"));
    }
    cands.into_iter().find(|p| p.is_file())
}

// Each symbol's type is the field it's assigned to.
#[allow(clippy::missing_transmute_annotations)]
fn load() -> Option<Api> {
    let path = dll_path()?;
    let w = wide(&path.to_string_lossy());
    // SAFETY: loading a DLL by absolute path; every symbol is checked for null before use.
    unsafe {
        let m: HMODULE = LoadLibraryExW(PCWSTR(w.as_ptr()), None, LOAD_WITH_ALTERED_SEARCH_PATH).ok()?;
        let sym = |name: &str| -> FARPROC {
            let c = CString::new(name).ok()?;
            GetProcAddress(m, PCSTR(c.as_ptr() as *const u8))
        };
        macro_rules! f {
            ($n:literal) => {
                std::mem::transmute(sym($n)?)
            };
        }
        Some(Api {
            create: f!("mpv_create"),
            initialize: f!("mpv_initialize"),
            set_option_string: f!("mpv_set_option_string"),
            command: f!("mpv_command"),
            command_async: f!("mpv_command_async"),
            set_property_string: f!("mpv_set_property_string"),
            observe_property: f!("mpv_observe_property"),
            wait_event: f!("mpv_wait_event"),
            wakeup: f!("mpv_wakeup"),
            error_string: f!("mpv_error_string"),
            terminate_destroy: f!("mpv_terminate_destroy"),
            get_property_string: f!("mpv_get_property_string"),
            free: f!("mpv_free"),
            stream_cb_add_ro: sym("mpv_stream_cb_add_ro").map(|p| std::mem::transmute(p)),
        })
    }
}

static API: OnceLock<Option<Api>> = OnceLock::new();
pub fn api() -> AppResult<&'static Api> {
    API.get_or_init(load).as_ref().ok_or_else(|| AppError::unsupported("Video engine (libmpv-2.dll) is missing"))
}

pub fn cstr(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

pub fn err_text(code: i32) -> String {
    match api() {
        // SAFETY: mpv returns a static string for any error code.
        Ok(a) => unsafe { CStr::from_ptr((a.error_string)(code)) }.to_string_lossy().into_owned(),
        Err(_) => format!("error {code}"),
    }
}

/// A libmpv handle owned by the editor. Commands are thread-safe per the libmpv API. Calls made
/// after destroy (an IPC call racing the close) do nothing instead of touching a freed core.
pub struct Mpv {
    h: usize,
    gone: RwLock<bool>,
}

impl Mpv {
    /// Create and initialize with `opts` (set before initialize, as libmpv requires).
    pub fn new(opts: &[(&str, &str)]) -> AppResult<Mpv> {
        let api = api()?;
        // SAFETY: fresh handle; options set before initialize.
        let h = unsafe { (api.create)() };
        if h.is_null() {
            return Err(AppError::io("Couldn't start the video engine"));
        }
        for (k, v) in opts {
            let (k, v) = (cstr(k), cstr(v));
            // SAFETY: valid strings; handle not yet initialized.
            unsafe { (api.set_option_string)(h, k.as_ptr(), v.as_ptr()) };
        }
        // SAFETY: handle created above.
        if unsafe { (api.initialize)(h) } < 0 {
            // SAFETY: a handle that failed to initialize is still destroyed this way.
            unsafe { (api.terminate_destroy)(h) };
            return Err(AppError::io("Couldn't start the video engine"));
        }
        Ok(Mpv { h: h as usize, gone: RwLock::new(false) })
    }

    fn h(&self) -> Handle {
        self.h as Handle
    }

    fn argv(args: &[&str]) -> (Vec<CString>, Vec<*const c_char>) {
        let cs: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
        let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        (cs, ptrs)
    }

    pub fn cmd(&self, args: &[&str]) -> AppResult<()> {
        let api = api()?;
        let Some(_live) = self.live() else { return Err(AppError::not_found("Editor player closed")) };
        let (_keep, ptrs) = Self::argv(args);
        // SAFETY: null-terminated array of C strings that outlive the call.
        let r = unsafe { (api.command)(self.h(), ptrs.as_ptr()) };
        if r < 0 {
            return Err(AppError::io(format!("Video: {}", err_text(r))));
        }
        Ok(())
    }

    /// Fire-and-forget; mpv copies the arguments before returning.
    pub fn cmd_async(&self, args: &[&str]) {
        let Ok(api) = api() else { return };
        let Some(_live) = self.live() else { return };
        let (_keep, ptrs) = Self::argv(args);
        // SAFETY: as above.
        unsafe { (api.command_async)(self.h(), 0, ptrs.as_ptr()) };
    }

    pub fn set(&self, name: &str, value: &str) -> i32 {
        let Ok(api) = api() else { return -1 };
        let Some(_live) = self.live() else { return -1 };
        let (n, v) = (cstr(name), cstr(value));
        // SAFETY: valid C strings for the duration of the call.
        unsafe { (api.set_property_string)(self.h(), n.as_ptr(), v.as_ptr()) }
    }

    /// A property as text (None if unavailable).
    pub fn get(&self, name: &str) -> Option<String> {
        let api = api().ok()?;
        let _live = self.live()?;
        let n = cstr(name);
        // SAFETY: valid C string; the returned buffer is owned by mpv and freed with mpv_free.
        unsafe {
            let p = (api.get_property_string)(self.h(), n.as_ptr());
            if p.is_null() {
                return None;
            }
            let s = CStr::from_ptr(p).to_string_lossy().into_owned();
            (api.free)(p as *mut c_void);
            Some(s)
        }
    }

    /// Register a read-only protocol served by `open` (see audio.rs).
    pub fn add_protocol(&self, name: &str, open: StreamOpenFn) -> AppResult<()> {
        let api = api()?;
        let Some(f) = api.stream_cb_add_ro else { return Err(AppError::unsupported("This libmpv can't play generated audio")) };
        let Some(_live) = self.live() else { return Err(AppError::not_found("Player closed")) };
        let n = cstr(name);
        // SAFETY: initialized handle; mpv copies the name; `open` is a plain function.
        let r = unsafe { f(self.h(), n.as_ptr(), std::ptr::null_mut(), open) };
        if r < 0 {
            return Err(AppError::io(format!("Audio: {}", err_text(r))));
        }
        Ok(())
    }

    pub fn observe(&self, id: u64, name: &str, fmt: i32) {
        let Ok(api) = api() else { return };
        let Some(_live) = self.live() else { return };
        let n = cstr(name);
        // SAFETY: initialized handle; mpv copies the name.
        unsafe { (api.observe_property)(self.h(), id, n.as_ptr(), fmt) };
    }

    /// Next event (blocking up to `timeout` s). The pointer is valid until the next call.
    pub fn wait(&self, timeout: f64) -> Option<&Event> {
        let api = api().ok()?;
        // SAFETY: mpv returns a pointer to an event it owns; valid until the next wait_event.
        unsafe { (api.wait_event)(self.h(), timeout).as_ref() }
    }

    pub fn wakeup(&self) {
        let Some(_live) = self.live() else { return };
        if let Ok(api) = api() {
            // SAFETY: initialized handle.
            unsafe { (api.wakeup)(self.h()) };
        }
    }

    /// The handle, unless destroyed (held for the duration of a call).
    fn live(&self) -> Option<parking_lot::RwLockReadGuard<'_, bool>> {
        let g = self.gone.read();
        (!*g).then_some(g)
    }

    /// Ends the core; call once, from the thread that owns the event loop, after it exits. Waits
    /// for calls in progress on other threads; later ones do nothing.
    pub fn destroy(&self) {
        let mut gone = self.gone.write();
        if std::mem::replace(&mut *gone, true) {
            return;
        }
        if let Ok(api) = api() {
            // SAFETY: the caller guarantees no other use of the handle after this.
            unsafe { (api.terminate_destroy)(self.h()) };
        }
    }
}

/// Property value helpers for EV_PROPERTY_CHANGE events.
pub fn prop_f64(p: &EventProperty) -> Option<f64> {
    // SAFETY: mpv guarantees `data` matches `format` when non-null.
    (p.format == FMT_DOUBLE && !p.data.is_null()).then(|| unsafe { *(p.data as *const f64) })
}
pub fn prop_flag(p: &EventProperty) -> bool {
    // SAFETY: as above.
    p.format == FMT_FLAG && !p.data.is_null() && unsafe { *(p.data as *const i32) } != 0
}
pub fn prop_i64(p: &EventProperty) -> Option<i64> {
    // SAFETY: as above.
    (p.format == FMT_INT64 && !p.data.is_null()).then(|| unsafe { *(p.data as *const i64) })
}
pub fn prop_str(p: &EventProperty) -> Option<String> {
    if p.format != FMT_STRING || p.data.is_null() {
        return None;
    }
    // SAFETY: MPV_FORMAT_STRING data is a char**.
    Some(unsafe { CStr::from_ptr(*(p.data as *const *const c_char)) }.to_string_lossy().into_owned())
}
pub fn prop_name(p: &EventProperty) -> String {
    // SAFETY: name is a valid C string for the event's lifetime.
    unsafe { CStr::from_ptr(p.name) }.to_string_lossy().into_owned()
}
