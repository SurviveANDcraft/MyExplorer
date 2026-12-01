//! The editor's player: libmpv rendering into a native child window that sits *under* the
//! webview. The editor page leaves that rect transparent, so the video shows through and every
//! HTML layer (crop box, annotations, handles) composites on top of it in the same DWM frame:
//! no overlay windows to keep in sync, no flicker on move/resize/DPI change.
//!
//! Positions are reported per frame (throttled to ~60 Hz) so the playhead stays smooth, and
//! removed parts of the timeline are skipped right here on the event thread, one frame late at
//! most, instead of round-tripping through the UI.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

use super::mpvapi::*;
use crate::error::{AppError, AppResult};
use crate::preview::surface;
use crate::util::*;

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct EdState {
    pub id: u32,
    pub gen: u64,
    pub pos: f64,
    pub dur: f64,
    pub paused: bool,
    pub ended: bool,
    pub loaded: bool,
    /// Storage size of the decoded frames (before the container's rotation).
    pub width: i64,
    pub height: i64,
    /// Rotation the container asks for (0/90/180/270), applied on display.
    pub rotate: i64,
    pub fps: f64,
    pub codec: String,
    pub audio: bool,
    pub speed: f64,
    pub error: Option<String>,
    /// Monotonic stamp (ms) so the UI can extrapolate the playhead between reports.
    pub at: f64,
}

#[derive(Default)]
struct Skips {
    /// Removed ranges [a, b) in source seconds, sorted; playback jumps from a to b.
    gaps: Vec<(f64, f64)>,
    /// Playback stops here (end of the last kept part).
    end: f64,
    /// A jump is in flight to this target; ignore positions until it lands.
    jumping: Option<f64>,
}

pub struct EdPlayer {
    mpv: Mpv,
    pub hwnd: isize,
    gen: AtomicU64,
    state: Mutex<EdState>,
    skips: Mutex<Skips>,
    last_emit: Mutex<Instant>,
    closed: AtomicBool,
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);
static PLAYERS: LazyLock<Mutex<HashMap<u32, Arc<EdPlayer>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static EPOCH: LazyLock<Instant> = LazyLock::new(Instant::now);

fn now_stamp() -> f64 {
    EPOCH.elapsed().as_secs_f64() * 1000.0
}

fn get(id: u32) -> AppResult<Arc<EdPlayer>> {
    PLAYERS.lock().get(&id).cloned().ok_or_else(|| AppError::not_found("Editor player closed"))
}

impl EdPlayer {
    fn emit(&self, force: bool) {
        {
            let mut last = self.last_emit.lock();
            if !force && last.elapsed() < Duration::from_millis(15) {
                return;
            }
            *last = Instant::now();
        }
        let mut s = self.state.lock().clone();
        s.at = now_stamp();
        emit("vedit:state", s);
    }

    /// Called with every new position while playing: hop over removed parts, stop at the end.
    fn check_skips(&self, pos: f64) {
        let (paused, fps) = {
            let s = self.state.lock();
            (s.paused, s.fps)
        };
        if paused {
            return;
        }
        let mut k = self.skips.lock();
        if let Some(t) = k.jumping {
            if (pos - t).abs() < 0.25 {
                k.jumping = None;
            }
            return;
        }
        // React while the frame *before* a removed part is on screen, so no removed frame ever
        // shows: the seek lands before the next frame is due.
        let frame = if fps > 0.0 { 1.0 / fps } else { 1.0 / 30.0 };
        let half = frame / 2.0;
        let next = pos + frame;
        if k.end > 0.0 && next >= k.end - half {
            let end = k.end;
            drop(k);
            self.mpv.set("pause", "yes");
            if pos >= end - half {
                // Already past it (e.g. a slow report): rest on the last kept frame.
                self.mpv.cmd_async(&["seek", &format!("{}", (end - frame).max(0.0)), "absolute+exact"]);
            }
            return;
        }
        if let Some(&(_, b)) = k.gaps.iter().find(|(a, b)| next >= *a - half && pos < *b - half) {
            k.jumping = Some(b);
            drop(k);
            self.mpv.cmd_async(&["seek", &format!("{b}"), "absolute+exact"]);
        }
    }
}

pub struct Opened {
    pub id: u32,
    pub gen: u64,
}

pub async fn open(path: String) -> AppResult<Opened> {
    if crate::fs::attributes(&path).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("This video is online-only. Download it first to edit it."));
    }
    api()?;
    let hwnd = surface::on_main(|| surface::create(0)).await??;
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
        ("keep-open", "always"),
        ("pause", "yes"),
        ("vo", "gpu-next"),
        ("gpu-api", "d3d11"),
        ("hwdec", "auto-safe"),
        ("background", "color"),
        ("background-color", "#000000"),
        // The surface covers the whole stage; mpv letterboxes in the stage colour and the page
        // computes the same centred fit for its overlays.
        ("keepaspect", "yes"),
        ("hr-seek", "yes"),
        ("hr-seek-framedrop", "no"),
        ("osd-level", "0"),
        ("sub-auto", "no"),
        ("sid", "no"),
        ("audio-file-auto", "no"),
        ("volume-max", "100"),
        ("demuxer-max-back-bytes", "96MiB"),
        ("demuxer-max-bytes", "96MiB"),
    ];
    let mpv = match Mpv::new(opts) {
        Ok(m) => m,
        Err(e) => {
            surface::destroy(hwnd);
            return Err(e);
        }
    };
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let p = Arc::new(EdPlayer {
        mpv,
        hwnd,
        gen: AtomicU64::new(1),
        state: Mutex::new(EdState { id, gen: 1, paused: true, speed: 1.0, ..Default::default() }),
        skips: Mutex::new(Skips::default()),
        last_emit: Mutex::new(Instant::now()),
        closed: AtomicBool::new(false),
    });
    for (i, (name, fmt)) in [
        ("time-pos", FMT_DOUBLE),
        ("duration", FMT_DOUBLE),
        ("pause", FMT_FLAG),
        ("eof-reached", FMT_FLAG),
        ("video-params/w", FMT_INT64),
        ("video-params/h", FMT_INT64),
        ("video-params/rotate", FMT_INT64),
        ("container-fps", FMT_DOUBLE),
        ("video-codec", FMT_STRING),
        ("audio-codec-name", FMT_STRING),
        ("speed", FMT_DOUBLE),
    ]
    .iter()
    .enumerate()
    {
        p.mpv.observe(i as u64 + 1, name, *fmt);
    }
    PLAYERS.lock().insert(id, p.clone());
    let ev = p.clone();
    std::thread::Builder::new()
        .name(format!("vedit-mpv-{id}"))
        .spawn(move || event_loop(ev))
        .map_err(|e| AppError::io(e.to_string()))?;
    p.mpv.cmd(&["loadfile", &path, "replace"])?;
    Ok(Opened { id, gen: 1 })
}

fn event_loop(p: Arc<EdPlayer>) {
    while let Some(ev) = p.mpv.wait(-1.0) {
        match ev.event_id {
            EV_SHUTDOWN => break,
            EV_PROPERTY_CHANGE => {
                // SAFETY: data points to an mpv_event_property for this event type.
                let prop = unsafe { &*(ev.data as *const EventProperty) };
                let name = prop_name(prop);
                let mut force = true;
                let mut new_pos = None;
                {
                    let mut s = p.state.lock();
                    match name.as_str() {
                        "time-pos" => {
                            s.pos = prop_f64(prop).unwrap_or(0.0);
                            new_pos = Some(s.pos);
                            force = false;
                        }
                        "duration" => s.dur = prop_f64(prop).unwrap_or(0.0),
                        "pause" => s.paused = prop_flag(prop),
                        "eof-reached" => s.ended = prop_flag(prop),
                        "video-params/w" => s.width = prop_i64(prop).unwrap_or(0),
                        "video-params/h" => s.height = prop_i64(prop).unwrap_or(0),
                        "video-params/rotate" => s.rotate = prop_i64(prop).unwrap_or(0),
                        "container-fps" => s.fps = prop_f64(prop).unwrap_or(0.0),
                        "video-codec" => s.codec = prop_str(prop).unwrap_or_default(),
                        "audio-codec-name" => s.audio = prop_str(prop).is_some_and(|c| !c.is_empty()),
                        "speed" => s.speed = prop_f64(prop).unwrap_or(1.0),
                        _ => {}
                    }
                }
                if let Some(pos) = new_pos {
                    p.check_skips(pos);
                }
                p.emit(force);
            }
            EV_FILE_LOADED | EV_VIDEO_RECONFIG => {
                {
                    let mut s = p.state.lock();
                    s.loaded = true;
                    s.error = None;
                }
                p.emit(true);
            }
            EV_PLAYBACK_RESTART => p.emit(true),
            EV_END_FILE => {
                // SAFETY: data points to an mpv_event_end_file for this event type.
                let end = unsafe { &*(ev.data as *const EventEndFile) };
                if end.reason == END_ERROR {
                    p.state.lock().error = Some(err_text(end.error));
                    p.emit(true);
                }
            }
            _ => {}
        }
        if p.closed.load(Ordering::Relaxed) {
            break;
        }
    }
    p.mpv.destroy();
    // The core is gone, so nothing renders into the window any more.
    surface::destroy(p.hwnd);
}

pub fn place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    let p = get(id)?;
    surface::place_under(p.hwnd, x, y, w, h, visible);
    Ok(())
}

pub fn control(id: u32, cmd: &str, value: Option<f64>) -> AppResult<()> {
    let p = get(id)?;
    let v = value.unwrap_or(0.0);
    let m = &p.mpv;
    match cmd {
        "play" => {
            p.skips.lock().jumping = None;
            m.set("pause", "no");
        }
        "pause" => {
            m.set("pause", "yes");
        }
        // Dragging: fast keyframe seeks; an exact one when the pointer rests or lets go.
        "scrub" => m.cmd_async(&["seek", &format!("{v}"), "absolute+keyframes"]),
        "seek" => m.cmd_async(&["seek", &format!("{v}"), "absolute+exact"]),
        "frame" => {
            m.set("pause", "yes");
            m.cmd_async(&[if v < 0.0 { "frame-back-step" } else { "frame-step" }]);
        }
        "speed" => {
            m.set("speed", &format!("{}", v.clamp(0.25, 4.0)));
        }
        "mute" => {
            m.set("mute", if v != 0.0 { "yes" } else { "no" });
        }
        "volume" => {
            m.set("volume", &format!("{}", v.clamp(0.0, 100.0)));
        }
        _ => return Err(AppError::invalid_name(format!("Unknown video command {cmd}"))),
    }
    Ok(())
}

/// Properties the page may drive (display-only: the source file is never touched).
pub fn set_prop(id: u32, name: &str, value: &str) -> AppResult<()> {
    const ALLOWED: &[&str] = &["video-crop", "video-rotate", "vf", "background-color"];
    if !ALLOWED.contains(&name) {
        return Err(AppError::invalid_name(format!("Property {name} is not editable")));
    }
    let p = get(id)?;
    let r = p.mpv.set(name, value);
    if r < 0 {
        return Err(AppError::io(format!("Video: {}", err_text(r))));
    }
    Ok(())
}

pub fn set_skips(id: u32, gaps: Vec<(f64, f64)>, end: f64) -> AppResult<()> {
    let p = get(id)?;
    let mut k = p.skips.lock();
    let mut g: Vec<(f64, f64)> = gaps.into_iter().filter(|(a, b)| b > a).collect();
    g.sort_by(|a, b| a.0.total_cmp(&b.0));
    k.gaps = g;
    k.end = end;
    k.jumping = None;
    Ok(())
}

pub fn close(id: u32) {
    let Some(p) = PLAYERS.lock().remove(&id) else { return };
    surface::hide(p.hwnd);
    p.closed.store(true, Ordering::Relaxed);
    p.mpv.cmd_async(&["stop"]);
    p.mpv.wakeup();
    p.gen.fetch_add(1, Ordering::Relaxed);
}
