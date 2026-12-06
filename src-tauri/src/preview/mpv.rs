//! Video preview through libmpv (bundled LGPL build): GPU-decoded H.264/H.265/AV1/VP9, ProRes,
//! DNxHR and whatever else FFmpeg reads, rendered into a native surface over the preview stage.
//! Players are pooled: the second video opens without re-initializing a decoder/renderer.

use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use windows::Win32::Foundation::{FARPROC, HMODULE};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
use windows_core::{PCSTR, PCWSTR};

use super::surface;
use crate::error::{AppError, AppResult};
use crate::util::*;

type Handle = *mut c_void;

#[repr(C)]
struct Event {
    event_id: i32,
    error: i32,
    reply_userdata: u64,
    data: *mut c_void,
}
#[repr(C)]
struct EventProperty {
    name: *const c_char,
    format: i32,
    data: *mut c_void,
}
#[repr(C)]
struct EventEndFile {
    reason: i32,
    error: i32,
}

const FMT_STRING: i32 = 1;
const FMT_FLAG: i32 = 3;
const FMT_INT64: i32 = 4;
const FMT_DOUBLE: i32 = 5;
const EV_SHUTDOWN: i32 = 1;
const EV_END_FILE: i32 = 7;
const EV_FILE_LOADED: i32 = 8;
const EV_VIDEO_RECONFIG: i32 = 17;
const EV_PLAYBACK_RESTART: i32 = 21;
const EV_PROPERTY_CHANGE: i32 = 22;
const END_ERROR: i32 = 4;

struct Api {
    create: unsafe extern "C" fn() -> Handle,
    initialize: unsafe extern "C" fn(Handle) -> i32,
    set_option_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> i32,
    command: unsafe extern "C" fn(Handle, *const *const c_char) -> i32,
    command_async: unsafe extern "C" fn(Handle, u64, *const *const c_char) -> i32,
    set_property_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> i32,
    get_property_string: unsafe extern "C" fn(Handle, *const c_char) -> *mut c_char,
    observe_property: unsafe extern "C" fn(Handle, u64, *const c_char, i32) -> i32,
    wait_event: unsafe extern "C" fn(Handle, f64) -> *mut Event,
    wakeup: unsafe extern "C" fn(Handle),
    terminate_destroy: unsafe extern "C" fn(Handle),
    free: unsafe extern "C" fn(*mut c_void),
    error_string: unsafe extern "C" fn(i32) -> *const c_char,
}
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
    // SAFETY: loading a DLL by absolute path; symbols resolved below and checked for null.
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
            get_property_string: f!("mpv_get_property_string"),
            observe_property: f!("mpv_observe_property"),
            wait_event: f!("mpv_wait_event"),
            wakeup: f!("mpv_wakeup"),
            terminate_destroy: f!("mpv_terminate_destroy"),
            free: f!("mpv_free"),
            error_string: f!("mpv_error_string"),
        })
    }
}

static API: OnceLock<Option<Api>> = OnceLock::new();
fn api() -> AppResult<&'static Api> {
    API.get_or_init(load).as_ref().ok_or_else(|| AppError::unsupported("Video engine (libmpv-2.dll) is missing"))
}

/// Map the DLL ahead of the first video so opening one is instant.
pub fn preload() {
    let _ = api();
}

fn cstr(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct VideoState {
    pub id: u32,
    /// Increments per opened file; stale states are ignored by the UI.
    pub gen: u64,
    pub pos: f64,
    pub dur: f64,
    pub paused: bool,
    pub volume: f64,
    pub muted: bool,
    pub ended: bool,
    pub loaded: bool,
    pub buffering: bool,
    pub width: i64,
    pub height: i64,
    pub fps: f64,
    pub codec: String,
    /// The file has an audio track.
    pub audio: bool,
    pub error: Option<String>,
}

pub struct Player {
    id: u32,
    mpv: usize,
    pub hwnd: isize,
    gen: AtomicU64,
    state: Mutex<VideoState>,
    last_emit: Mutex<Instant>,
    /// Being destroyed: the event thread ends the core and its window.
    dead: AtomicBool,
    /// The core is destroyed: calls racing it do nothing (held for the duration of each call).
    gone: parking_lot::RwLock<bool>,
}

impl Player {
    fn h(&self) -> Handle {
        self.mpv as Handle
    }

    fn live(&self) -> Option<parking_lot::RwLockReadGuard<'_, bool>> {
        let g = self.gone.read();
        (!*g).then_some(g)
    }

    fn wakeup(&self) {
        let (Ok(api), Some(_live)) = (api(), self.live()) else { return };
        // SAFETY: live handle (guarded above).
        unsafe { (api.wakeup)(self.h()) };
    }

    fn cmd(&self, args: &[&str]) -> AppResult<()> {
        let api = api()?;
        let Some(_live) = self.live() else { return Err(AppError::not_found("Player closed")) };
        let cs: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
        let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        // SAFETY: null-terminated array of valid C strings that outlive the call.
        let r = unsafe { (api.command)(self.h(), ptrs.as_ptr()) };
        if r < 0 {
            // SAFETY: mpv returns a static string for any error code.
            let msg = unsafe { CStr::from_ptr((api.error_string)(r)) }.to_string_lossy().into_owned();
            return Err(AppError::io(format!("Video: {msg}")));
        }
        Ok(())
    }

    /// Fire-and-forget (seeks while scrubbing must never block the IPC thread).
    fn cmd_async(&self, args: &[&str]) {
        let Ok(api) = api() else { return };
        let Some(_live) = self.live() else { return };
        let cs: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
        let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        // SAFETY: as above; mpv copies the arguments before returning.
        unsafe { (api.command_async)(self.h(), 0, ptrs.as_ptr()) };
    }

    fn set(&self, name: &str, value: &str) {
        let Ok(api) = api() else { return };
        let Some(_live) = self.live() else { return };
        let (n, v) = (cstr(name), cstr(value));
        // SAFETY: valid C strings for the duration of the call.
        unsafe { (api.set_property_string)(self.h(), n.as_ptr(), v.as_ptr()) };
    }

    fn get(&self, name: &str) -> Option<String> {
        let api = api().ok()?;
        let _live = self.live()?;
        let n = cstr(name);
        // SAFETY: returned string is owned by us and released with mpv_free.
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

    fn emit(&self, force: bool) {
        let mut last = self.last_emit.lock();
        if !force && last.elapsed() < Duration::from_millis(66) {
            return;
        }
        *last = Instant::now();
        let s = self.state.lock().clone();
        emit("video-state", s);
    }
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);
static PLAYERS: LazyLock<Mutex<HashMap<u32, Arc<Player>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static IDLE: LazyLock<Mutex<Vec<Arc<Player>>>> = LazyLock::new(|| Mutex::new(Vec::new()));

fn get(id: u32) -> AppResult<Arc<Player>> {
    PLAYERS.lock().get(&id).cloned().ok_or_else(|| AppError::not_found("Player closed"))
}

async fn create() -> AppResult<Arc<Player>> {
    let api = api()?;
    let hwnd = surface::on_main(|| surface::create(0)).await??;
    // SAFETY: fresh handle; options set before initialize, as libmpv requires.
    let mpv = unsafe { (api.create)() };
    if mpv.is_null() {
        surface::destroy(hwnd);
        return Err(AppError::io("Couldn't start the video engine"));
    }
    let wid = hwnd.to_string();
    let opts: &[(&str, &str)] = &[
        ("wid", &wid),
        ("config", "no"),
        ("terminal", "no"),
        ("load-scripts", "no"),
        ("osc", "no"),
        ("ytdl", "no"),
        ("input-default-bindings", "no"),
        ("input-vo-keyboard", "no"),
        ("input-cursor", "no"),
        ("cursor-autohide", "no"),
        ("force-window", "yes"),
        ("idle", "yes"),
        ("keep-open", "yes"),
        ("vo", "gpu-next"),
        ("gpu-api", "d3d11"),
        ("hwdec", "auto-safe"),
        ("background", "color"),
        ("background-color", "#000000"),
        ("hr-seek", "yes"),
        ("hr-seek-framedrop", "yes"),
        ("osd-level", "0"),
        ("sub-auto", "fuzzy"),
        ("audio-file-auto", "no"),
        ("volume-max", "100"),
        ("demuxer-max-back-bytes", "16MiB"),
        ("demuxer-max-bytes", "64MiB"),
        ("reset-on-next-file", "pause,speed"),
    ];
    for (k, v) in opts {
        let (k, v) = (cstr(k), cstr(v));
        // SAFETY: valid strings; handle not yet initialized.
        unsafe { (api.set_option_string)(mpv, k.as_ptr(), v.as_ptr()) };
    }
    // SAFETY: handle created above.
    if unsafe { (api.initialize)(mpv) } < 0 {
        surface::destroy(hwnd);
        return Err(AppError::io("Couldn't start the video engine"));
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let p = Arc::new(Player {
        id,
        mpv: mpv as usize,
        hwnd,
        gen: AtomicU64::new(0),
        state: Mutex::new(VideoState { id, volume: 100.0, ..Default::default() }),
        last_emit: Mutex::new(Instant::now()),
        dead: AtomicBool::new(false),
        gone: parking_lot::RwLock::new(false),
    });
    for (i, (name, fmt)) in [
        ("time-pos", FMT_DOUBLE),
        ("duration", FMT_DOUBLE),
        ("pause", FMT_FLAG),
        ("volume", FMT_DOUBLE),
        ("mute", FMT_FLAG),
        ("eof-reached", FMT_FLAG),
        ("paused-for-cache", FMT_FLAG),
        ("video-params/w", FMT_INT64),
        ("video-params/h", FMT_INT64),
        ("container-fps", FMT_DOUBLE),
        ("video-codec", FMT_STRING),
        ("audio-codec-name", FMT_STRING),
    ]
    .iter()
    .enumerate()
    {
        let n = cstr(name);
        // SAFETY: initialized handle; mpv copies the name.
        unsafe { (api.observe_property)(mpv, i as u64 + 1, n.as_ptr(), *fmt) };
    }
    let ev = p.clone();
    std::thread::Builder::new()
        .name(format!("mpv-events-{id}"))
        .spawn(move || event_loop(ev))
        .map_err(|e| AppError::io(e.to_string()))?;
    Ok(p)
}

fn event_loop(p: Arc<Player>) {
    let Ok(api) = api() else { return };
    loop {
        if p.dead.load(Ordering::SeqCst) {
            break;
        }
        // SAFETY: the handle lives until this thread destroys it below.
        let ev = unsafe { &*(api.wait_event)(p.h(), -1.0) };
        match ev.event_id {
            EV_SHUTDOWN => break,
            EV_PROPERTY_CHANGE => {
                // SAFETY: data points to an mpv_event_property for this event type.
                let prop = unsafe { &*(ev.data as *const EventProperty) };
                // SAFETY: name is a valid C string for the event's lifetime.
                let name = unsafe { CStr::from_ptr(prop.name) }.to_string_lossy();
                let mut s = p.state.lock();
                // SAFETY (all reads): mpv guarantees `data` matches `format` when non-null.
                let f64v = || if prop.format == FMT_DOUBLE && !prop.data.is_null() { Some(unsafe { *(prop.data as *const f64) }) } else { None };
                let flag = || prop.format == FMT_FLAG && !prop.data.is_null() && unsafe { *(prop.data as *const i32) } != 0;
                let i64v = || if prop.format == FMT_INT64 && !prop.data.is_null() { Some(unsafe { *(prop.data as *const i64) }) } else { None };
                let mut force = true;
                match name.as_ref() {
                    "time-pos" => {
                        s.pos = f64v().unwrap_or(0.0);
                        force = false;
                    }
                    "duration" => s.dur = f64v().unwrap_or(0.0),
                    "pause" => s.paused = flag(),
                    "volume" => s.volume = f64v().unwrap_or(100.0),
                    "mute" => s.muted = flag(),
                    "eof-reached" => s.ended = flag(),
                    "paused-for-cache" => s.buffering = flag(),
                    "video-params/w" => s.width = i64v().unwrap_or(0),
                    "video-params/h" => s.height = i64v().unwrap_or(0),
                    "container-fps" => s.fps = f64v().unwrap_or(0.0),
                    "video-codec" => {
                        s.codec = if prop.format == FMT_STRING && !prop.data.is_null() {
                            // SAFETY: MPV_FORMAT_STRING data is a char**.
                            unsafe { CStr::from_ptr(*(prop.data as *const *const c_char)) }.to_string_lossy().into_owned()
                        } else {
                            String::new()
                        }
                    }
                    "audio-codec-name" => s.audio = prop.format == FMT_STRING && !prop.data.is_null(),
                    _ => {}
                }
                drop(s);
                p.emit(force);
            }
            EV_FILE_LOADED | EV_VIDEO_RECONFIG | EV_PLAYBACK_RESTART => {
                {
                    let mut s = p.state.lock();
                    s.loaded = true;
                    s.error = None;
                }
                p.emit(true);
            }
            EV_END_FILE => {
                // SAFETY: data points to an mpv_event_end_file for this event type.
                let end = unsafe { &*(ev.data as *const EventEndFile) };
                if end.reason == END_ERROR {
                    // SAFETY: static error string.
                    let msg = unsafe { CStr::from_ptr((api.error_string)(end.error)) }.to_string_lossy().into_owned();
                    p.state.lock().error = Some(msg);
                    p.emit(true);
                }
            }
            _ => {}
        }
    }
    // Wait for calls in progress elsewhere; later ones see `gone` and do nothing.
    *p.gone.write() = true;
    // SAFETY: nothing else can use the handle any more.
    unsafe { (api.terminate_destroy)(p.h()) };
    // The core is gone, so nothing renders into the window any more.
    surface::destroy(p.hwnd);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: u32,
    pub gen: u64,
    pub hwnd: isize,
}

pub async fn open(path: String, volume: f64, muted: bool, paused: bool) -> AppResult<Opened> {
    if crate::fs::attributes(&path).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let epoch = crate::media::epoch();
    let pooled = IDLE.lock().pop();
    let p = match pooled {
        Some(p) => p,
        None => create().await?,
    };
    PLAYERS.lock().insert(p.id, p.clone());
    // The page that asked is gone (reloaded or parked meanwhile): don't leave a player behind.
    if crate::media::epoch() != epoch {
        PLAYERS.lock().remove(&p.id);
        destroy(&p);
        return Err(AppError::cancelled());
    }
    let gen = p.gen.fetch_add(1, Ordering::Relaxed) + 1;
    {
        let mut s = p.state.lock();
        *s = VideoState { id: p.id, gen, volume, muted, paused, ..Default::default() };
    }
    p.set("volume", &format!("{volume}"));
    p.set("mute", if muted { "yes" } else { "no" });
    p.set("pause", if paused { "yes" } else { "no" });
    p.set("af", ""); // a pooled player may still carry the last file's key change
    p.cmd(&["loadfile", &path, "replace"])?;
    Ok(Opened { id: p.id, gen, hwnd: p.hwnd })
}

pub fn place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    let p = get(id)?;
    surface::place(p.hwnd, x, y, w, h, visible);
    Ok(())
}

pub fn control(id: u32, cmd: &str, value: Option<f64>) -> AppResult<()> {
    let p = get(id)?;
    let v = value.unwrap_or(0.0);
    match cmd {
        "toggle" => {
            if p.state.lock().ended {
                p.cmd_async(&["seek", "0", "absolute"]);
                p.set("pause", "no");
            } else {
                p.cmd_async(&["cycle", "pause"]);
            }
        }
        "play" => p.set("pause", "no"),
        "pause" => p.set("pause", "yes"),
        // Scrubbing: fast keyframe seeks while dragging, an exact one on release.
        "scrub" => p.cmd_async(&["seek", &format!("{v}"), "absolute+keyframes"]),
        "seek" => p.cmd_async(&["seek", &format!("{v}"), "absolute+exact"]),
        "skip" => p.cmd_async(&["seek", &format!("{v}"), "relative+exact"]),
        "volume" => p.set("volume", &format!("{}", v.clamp(0.0, 100.0))),
        "mute" => p.set("mute", if v != 0.0 { "yes" } else { "no" }),
        "frame" => p.cmd_async(&[if v < 0.0 { "frame-back-step" } else { "frame-step" }]),
        "speed" => p.set("speed", &format!("{}", v.clamp(0.25, 4.0))),
        // Key change preview, in semitones (the saved copy uses the high-quality engine).
        "pitch" => p.set("af", &pitch_filter(v)),
        _ => return Err(AppError::invalid_name(format!("Unknown video command {cmd}"))),
    }
    Ok(())
}

/// mpv audio filter that moves the pitch by `semitones` at the same tempo: play faster at a
/// higher rate (pitch and tempo up), then time-stretch the tempo back. Resampling to a fixed
/// rate first keeps the arithmetic right whatever the source's rate.
fn pitch_filter(semitones: f64) -> String {
    let st = semitones.clamp(-12.0, 12.0);
    if st.abs() < 0.01 {
        return String::new();
    }
    let f = 2f64.powf(st / 12.0);
    format!("lavfi=[aresample=48000,asetrate={:.3},aresample=48000,atempo={:.6}]", 48000.0 * f, 1.0 / f)
}

pub fn close(id: u32) {
    let Some(p) = PLAYERS.lock().remove(&id) else { return };
    surface::hide(p.hwnd);
    let _ = p.cmd(&["stop"]);
    p.gen.fetch_add(1, Ordering::Relaxed);
    // Players are never destroyed: at most a couple exist (pane + Quick Look) and reuse is instant.
    IDLE.lock().push(p);
}

/// Hide, silence and tear down a player that is in no map any more (never waits on mpv).
fn destroy(p: &Player) {
    surface::hide(p.hwnd);
    p.gen.fetch_add(1, Ordering::Relaxed);
    p.dead.store(true, Ordering::SeqCst);
    p.cmd_async(&["stop"]);
    p.wakeup();
}

/// Destroy every player, in use or pooled: the page that showed them is gone, and a parked app
/// keeps no decoder or video surface.
pub fn release_all() {
    let mut all: Vec<Arc<Player>> = PLAYERS.lock().drain().map(|(_, p)| p).collect();
    all.append(&mut IDLE.lock());
    for p in all {
        destroy(&p);
    }
}

/// Codec/stream details for the info line.
pub fn info(id: u32) -> AppResult<HashMap<String, String>> {
    let p = get(id)?;
    let mut m = HashMap::new();
    for k in ["video-codec", "audio-codec-name", "hwdec-current", "video-params/pixelformat", "file-format"] {
        if let Some(v) = p.get(k) {
            m.insert(k.to_string(), v);
        }
    }
    Ok(m)
}
