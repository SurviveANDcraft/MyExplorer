//! The editor's player: libmpv rendering into a native child window laid over the stage.
//! WebView2 can't show a native window through transparent page areas, so everything drawn
//! over the picture is drawn by mpv itself, in the same frame as the video: the editing chrome
//! (crop frame, handles) as ASS vector graphics, annotations as bitmaps the page paints with the
//! exact code the export uses. Nothing to keep in sync, no flicker on move/resize/DPI change.
//!
//! Positions are reported per frame (throttled to ~60 Hz) so the playhead stays smooth, and the
//! timeline's clips (an ordered list of source ranges, see `Plan`) are followed right here on the
//! event thread: at the end of a clip playback jumps to the next one, one frame early, instead of
//! round-tripping through the UI.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

use super::mpvapi::*;
use crate::error::{AppError, AppResult};
use super::audio;
use super::surface;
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
    /// Index of the timeline clip being shown (see `Plan`).
    pub clip: i64,
    /// Position in the edited video (timeline seconds, before speed).
    pub opos: f64,
}

/// The timeline: clips in play order, each a source range [a, b). Clips may come in any order
/// and may repeat footage; playback runs through them one after the other.
#[derive(Default)]
struct Plan {
    ranges: Vec<(f64, f64)>,
    /// Timeline start of each clip.
    offs: Vec<f64>,
    /// Clip being shown.
    cur: usize,
    /// A jump to the next clip is in flight to this source time; ignore positions until it lands.
    jumping: Option<(f64, Instant)>,
}

impl Plan {
    fn set(&mut self, ranges: Vec<(f64, f64)>) {
        let mut t = 0.0;
        self.offs = ranges
            .iter()
            .map(|(a, b)| {
                let o = t;
                t += b - a;
                o
            })
            .collect();
        self.ranges = ranges;
    }
    /// Timeline position of source time `pos` in the current clip.
    fn out_pos(&self, pos: f64) -> f64 {
        let Some(&(a, b)) = self.ranges.get(self.cur) else { return pos };
        if self.jumping.is_some() {
            return self.offs[self.cur];
        }
        self.offs[self.cur] + (pos - a).clamp(0.0, b - a)
    }
}

/// One annotation bitmap (premultiplied BGRA), shown by mpv while the position is in its range.
struct Overlay {
    slot: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    start: f64,
    end: f64,
    buf: Arc<Vec<u8>>,
}
#[derive(Default)]
struct Overlays {
    list: Vec<Overlay>,
    /// What mpv currently shows per slot: (x, y, buffer address).
    shown: HashMap<u32, (i32, i32, usize)>,
}

pub struct EdPlayer {
    mpv: Mpv,
    ovl: Mutex<Overlays>,
    pub hwnd: isize,
    gen: AtomicU64,
    state: Mutex<EdState>,
    plan: Mutex<Plan>,
    last_emit: Mutex<Instant>,
    closed: AtomicBool,
    /// Decoding to system memory (needed while a software filter runs).
    soft: AtomicBool,
    /// Annotation bitmaps are hidden: the editing overlay window draws them.
    suppress: AtomicBool,
    /// Detached sound: the audio-only player of the mix (see audio.rs).
    voice: Mutex<Option<Arc<audio::Voice>>>,
    aud: Mutex<Aud>,
}

/// The page's sound settings, applied to whichever player makes the sound.
#[derive(Default)]
struct Aud {
    mute: bool,
    volume: f64,
    speed: f64,
    /// The sound plays from the mix (the picture's own sound is muted).
    detached: bool,
    /// mpv `af` value (the channel mapping), '' for none.
    af: String,
    /// Latest detach request (a slow PCM copy only loads if nothing newer came).
    want: u64,
    /// Speed correction applied to the voice, and when it was last adjusted.
    nudge: f64,
    last_fix: Option<Instant>,
}

#[derive(Serialize, Clone)]
struct AudioStatus {
    id: u32,
    ready: bool,
    error: Option<String>,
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

    /// Called with every new position while playing: at the end of a clip go on with the next
    /// one (a seek unless it continues the same footage), stop after the last.
    fn follow_plan(&self, pos: f64) {
        let (paused, fps) = {
            let s = self.state.lock();
            (s.paused, s.fps)
        };
        if paused {
            return;
        }
        let mut k = self.plan.lock();
        if let Some((t, at)) = k.jumping {
            if (pos - t).abs() < 0.25 || at.elapsed() > Duration::from_millis(1500) {
                k.jumping = None;
            }
            return;
        }
        let Some(&(a, b)) = k.ranges.get(k.cur) else { return };
        // React while the clip's last frame is on screen, so nothing past it ever shows: the seek
        // lands before the next frame is due.
        let frame = if fps > 0.0 { 1.0 / fps } else { 1.0 / 30.0 };
        let half = frame / 2.0;
        let next = pos + frame;
        if pos < a - half - 0.25 || next < b - half {
            return;
        }
        if k.cur + 1 < k.ranges.len() {
            let (na, _) = k.ranges[k.cur + 1];
            k.cur += 1;
            if (na - b).abs() < half {
                // The next clip continues this footage: keep playing.
                return;
            }
            k.jumping = Some((na, Instant::now()));
            drop(k);
            self.mpv.cmd_async(&["seek", &format!("{na}"), "absolute+exact"]);
            return;
        }
        drop(k);
        self.mpv.set("pause", "yes");
        if pos >= b - half {
            // Already past it (e.g. a slow report): rest on the clip's last frame.
            self.mpv.cmd_async(&["seek", &format!("{}", (b - frame).max(0.0)), "absolute+exact"]);
        }
    }
}

impl EdPlayer {
    /// Source time of the frame mpv renders next. Paused, that's the frame on screen. Playing,
    /// mpv reports a frame's time as it hands it to the renderer, which draws it straight away:
    /// a change made in response lands on the following frame. So while playing this looks one
    /// frame ahead, through the timeline (the next clip's first frame after a clip's last one),
    /// and time-ranged things switch on exactly the frame they start and end on.
    fn render_time(&self) -> f64 {
        let (pos, paused, fps) = {
            let s = self.state.lock();
            (s.pos, s.paused, s.fps)
        };
        if paused {
            return pos;
        }
        let frame = if fps > 0.0 { 1.0 / fps } else { 1.0 / 30.0 };
        let half = frame / 2.0;
        let k = self.plan.lock();
        if let Some((t, _)) = k.jumping {
            return t;
        }
        let next = pos + frame;
        let Some(&(_, b)) = k.ranges.get(k.cur) else { return next };
        if next < b - half {
            return next;
        }
        match k.ranges.get(k.cur + 1) {
            Some(&(na, _)) => na,
            // The end: playback stops on this frame.
            None => pos,
        }
    }
}

// ── Detached sound ──────────────────────────────────────────────────────────

impl EdPlayer {
    fn apply_mute(&self) {
        let (mute, detached) = {
            let a = self.aud.lock();
            (a.mute, a.detached)
        };
        self.mpv.set("mute", if mute || detached { "yes" } else { "no" });
        if let Some(v) = self.voice.lock().clone() {
            v.set("mute", if mute { "yes" } else { "no" });
        }
    }

    /// Keep the voice on the picture's timeline clock. Called with every new position and on
    /// pause/play. Paused it rests on the same timeline second. Playing, both players run off the
    /// same sound device clock, so they only differ by how fast each started (and by the picture's
    /// short stalls at cuts): the voice's speed is nudged by up to ±4 % to close small gaps
    /// (pitch-corrected, inaudible) and a gap over 150 ms is closed with a seek.
    fn sync_voice(&self) {
        let Some(v) = self.voice.lock().clone() else { return };
        if !v.loaded.load(Ordering::SeqCst) {
            return;
        }
        let (paused, opos, fps) = {
            let s = self.state.lock();
            (s.paused, s.opos, s.fps)
        };
        let jumping = self.plan.lock().jumping.is_some();
        let speed = self.aud.lock().speed;
        if paused {
            v.set_paused(true);
            let mut a = self.aud.lock();
            if a.nudge != 1.0 {
                a.nudge = 1.0;
                v.set_speed(speed);
            }
            drop(a);
            let frame = if fps > 0.0 { 1.0 / fps } else { 1.0 / 30.0 };
            if !jumping && (v.now() - opos).abs() > frame * 0.5 {
                v.seek(opos);
            }
            return;
        }
        if v.is_paused() {
            v.seek(opos);
            v.set_paused(false);
            self.aud.lock().last_fix = Some(Instant::now());
            return;
        }
        if jumping || v.seeking.load(Ordering::SeqCst) {
            return;
        }
        let mut a = self.aud.lock();
        if a.last_fix.is_some_and(|t| t.elapsed() < Duration::from_millis(100)) {
            return;
        }
        a.last_fix = Some(Instant::now());
        let err = v.now() - opos;
        if cfg!(debug_assertions) {
            // Dev builds report the measured gap (voice minus picture) for the sync tests.
            emit("vedit:drift", err);
        }
        if err.abs() > 0.15 {
            a.nudge = 1.0;
            v.set_speed(speed);
            v.seek(opos);
            return;
        }
        // Ahead: slower for a moment; behind: faster. Closes the gap in about a second.
        let n = 1.0 - (err * 1.0).clamp(-0.04, 0.04);
        if (n - a.nudge).abs() > 0.002 || (err.abs() < 0.004 && a.nudge != 1.0) {
            a.nudge = if err.abs() < 0.004 { 1.0 } else { n };
            v.set_speed(speed * a.nudge);
        }
    }
}

/// The sound: `clips` None = linked to the picture (the file's own sound), Some = detached
/// audio clips mixed from the source (see audio.rs). `af` is the channel mapping for mpv.
pub fn set_audio(id: u32, src: String, clips: Option<Vec<super::audio::MixClip>>, total: f64, af: String) -> AppResult<()> {
    let p = get(id)?;
    {
        let mut a = p.aud.lock();
        if a.af != af {
            a.af = af.clone();
            p.mpv.set("af", &af);
            if let Some(v) = p.voice.lock().clone() {
                v.set("af", &af);
            }
        }
    }
    let Some(clips) = clips else {
        let had = {
            let mut a = p.aud.lock();
            a.want += 1;
            std::mem::replace(&mut a.detached, false)
        };
        if let Some(v) = p.voice.lock().take() {
            v.shut();
        }
        if had {
            // The picture's own sound picks up where the mix was.
            p.apply_mute();
        }
        return Ok(());
    };
    let gen = {
        let mut a = p.aud.lock();
        a.detached = true;
        a.want += 1;
        a.want
    };
    p.apply_mute();
    if let Some(pcm) = audio::pcm_ready(&src) {
        return load_mix(&p, pcm, &clips, total);
    }
    emit("vedit:audio", AudioStatus { id, ready: false, error: None });
    let epoch = crate::media::epoch();
    std::thread::spawn(move || {
        let r = audio::pcm(&src);
        if crate::media::epoch() != epoch || p.closed.load(Ordering::Relaxed) || p.aud.lock().want != gen {
            return;
        }
        let r = r.and_then(|pcm| load_mix(&p, pcm, &clips, total));
        if let Err(e) = r {
            emit("vedit:audio", AudioStatus { id, ready: false, error: Some(e.message) });
        }
    });
    Ok(())
}

fn load_mix(p: &Arc<EdPlayer>, pcm: Arc<audio::Pcm>, clips: &[audio::MixClip], total: f64) -> AppResult<()> {
    let id = p.state.lock().id;
    let v = {
        let mut g = p.voice.lock();
        match g.as_ref() {
            Some(v) => v.clone(),
            None => {
                let v = audio::Voice::new(id)?;
                let a = p.aud.lock();
                v.set("volume", &format!("{}", a.volume));
                v.set("mute", if a.mute { "yes" } else { "no" });
                v.set("af", &a.af);
                v.set_speed(a.speed);
                *g = Some(v.clone());
                v
            }
        }
    };
    let (opos, paused) = {
        let s = p.state.lock();
        (s.opos, s.paused)
    };
    v.load(Arc::new(audio::Mix::new(pcm, clips, total)), opos, paused);
    emit("vedit:audio", AudioStatus { id, ready: true, error: None });
    Ok(())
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
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let hwnd = crate::preview::surface::on_main(move || surface::create(id, 0)).await??;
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
    // Tests send the sound nowhere (e.g. MX_VEDIT_AO=null).
    let ao = std::env::var("MX_VEDIT_AO").unwrap_or_default();
    let mut opts = opts.to_vec();
    if !ao.is_empty() {
        opts.push(("ao", &ao));
    }
    let mpv = match Mpv::new(&opts) {
        Ok(m) => m,
        Err(e) => {
            surface::destroy(hwnd);
            return Err(e);
        }
    };
    let p = Arc::new(EdPlayer {
        mpv,
        ovl: Mutex::new(Overlays::default()),
        hwnd,
        gen: AtomicU64::new(1),
        state: Mutex::new(EdState { id, gen: 1, paused: true, speed: 1.0, ..Default::default() }),
        plan: Mutex::new(Plan::default()),
        last_emit: Mutex::new(Instant::now()),
        closed: AtomicBool::new(false),
        soft: AtomicBool::new(false),
        suppress: AtomicBool::new(false),
        voice: Mutex::new(None),
        aud: Mutex::new(Aud { volume: 100.0, speed: 1.0, nudge: 1.0, ..Default::default() }),
    });
    for (i, (name, fmt)) in [
        ("time-pos", FMT_DOUBLE),
        ("duration", FMT_DOUBLE),
        ("pause", FMT_FLAG),
        ("eof-reached", FMT_FLAG),
        ("video-params/w", FMT_INT64),
        ("video-params/h", FMT_INT64),
        ("video-dec-params/rotate", FMT_INT64),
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
                let mut retime = false;
                {
                    let mut s = p.state.lock();
                    match name.as_str() {
                        "time-pos" => {
                            s.pos = prop_f64(prop).unwrap_or(0.0);
                            new_pos = Some(s.pos);
                            force = false;
                        }
                        "duration" => s.dur = prop_f64(prop).unwrap_or(0.0),
                        "pause" => {
                            s.paused = prop_flag(prop);
                            retime = true;
                        }
                        "eof-reached" => s.ended = prop_flag(prop),
                        "video-params/w" => s.width = prop_i64(prop).unwrap_or(0),
                        "video-params/h" => s.height = prop_i64(prop).unwrap_or(0),
                        // The file's own rotation (video-params would include ours too).
                        "video-dec-params/rotate" => s.rotate = prop_i64(prop).unwrap_or(0),
                        "container-fps" => s.fps = prop_f64(prop).unwrap_or(0.0),
                        "video-codec" => s.codec = prop_str(prop).unwrap_or_default(),
                        "audio-codec-name" => s.audio = prop_str(prop).is_some_and(|c| !c.is_empty()),
                        "speed" => s.speed = prop_f64(prop).unwrap_or(1.0),
                        _ => {}
                    }
                }
                if let Some(pos) = new_pos {
                    p.follow_plan(pos);
                    retime = true;
                }
                if retime {
                    // Time-ranged picture parts (redaction boxes, annotation bitmaps) follow the
                    // frame that renders next.
                    let t = p.render_time();
                    p.sync_overlays(t);
                    let id = p.state.lock().id;
                    super::fx::on_time(id, t);
                }
                {
                    let k = p.plan.lock();
                    let mut s = p.state.lock();
                    s.clip = k.cur as i64;
                    s.opos = k.out_pos(s.pos);
                }
                if retime {
                    p.sync_voice();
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
    surface::place(p.hwnd, x, y, w, h, visible);
    Ok(())
}

pub fn control(id: u32, cmd: &str, value: Option<f64>) -> AppResult<()> {
    let p = get(id)?;
    let v = value.unwrap_or(0.0);
    let m = &p.mpv;
    match cmd {
        "play" => {
            p.plan.lock().jumping = None;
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
            let sp = v.clamp(0.25, 4.0);
            m.set("speed", &format!("{sp}"));
            let n = {
                let mut a = p.aud.lock();
                a.speed = sp;
                a.nudge
            };
            if let Some(vc) = p.voice.lock().clone() {
                vc.set_speed(sp * n);
            }
        }
        "mute" => {
            p.aud.lock().mute = v != 0.0;
            p.apply_mute();
        }
        "volume" => {
            let vol = format!("{}", v.clamp(0.0, 100.0));
            m.set("volume", &vol);
            p.aud.lock().volume = v.clamp(0.0, 100.0);
            if let Some(vc) = p.voice.lock().clone() {
                vc.set("volume", &vol);
            }
        }
        _ => return Err(AppError::invalid_name(format!("Unknown video command {cmd}"))),
    }
    Ok(())
}

/// Properties the page may drive (display-only: the source file is never touched).
pub fn set_prop(id: u32, name: &str, value: &str) -> AppResult<()> {
    const ALLOWED: &[&str] = &["video-crop", "video-rotate", "vf", "background-color", "glsl-shaders", "glsl-shader-opts"];
    if !ALLOWED.contains(&name) {
        return Err(AppError::invalid_name(format!("Property {name} is not editable")));
    }
    let p = get(id)?;
    if name == "vf" {
        // Software filters (the live blur) need decoded frames in system memory. Switch only on a
        // change: every hwdec write reopens the decoder.
        let soft = !value.is_empty();
        if p.soft.swap(soft, Ordering::SeqCst) != soft {
            p.mpv.set("hwdec", if soft { "auto-copy-safe" } else { "auto-safe" });
        }
    }
    let r = p.mpv.set(name, value);
    if r < 0 {
        return Err(AppError::io(format!("Video: {}", err_text(r))));
    }
    Ok(())
}

/// The timeline's clips (source ranges in play order) and the clip the playhead is in.
pub fn set_ranges(id: u32, ranges: Vec<(f64, f64)>, clip: usize) -> AppResult<()> {
    let p = get(id)?;
    {
        let mut k = p.plan.lock();
        k.set(ranges.into_iter().filter(|(a, b)| b > a).collect());
        k.cur = clip.min(k.ranges.len().saturating_sub(1));
        k.jumping = None;
        let mut s = p.state.lock();
        s.clip = k.cur as i64;
        s.opos = k.out_pos(s.pos);
    }
    p.emit(true);
    Ok(())
}

/// Show source time `t` as part of timeline clip `clip` (exact, or the nearest keyframe).
pub fn goto(id: u32, clip: usize, t: f64, exact: bool) -> AppResult<()> {
    let p = get(id)?;
    {
        let mut k = p.plan.lock();
        k.cur = clip.min(k.ranges.len().saturating_sub(1));
        k.jumping = None;
        let mut s = p.state.lock();
        s.clip = k.cur as i64;
    }
    p.mpv.cmd_async(&["seek", &format!("{t}"), if exact { "absolute+exact" } else { "absolute+keyframes" }]);
    Ok(())
}

/// Hide the video at once, stop playback (and sound), then tear the core and its window down on
/// the player's own thread. Never waits on mpv.
pub fn close(id: u32) {
    let (p, last) = {
        let mut all = PLAYERS.lock();
        let Some(p) = all.remove(&id) else { return };
        (p, all.is_empty())
    };
    shut(&p);
    if last {
        // The editor closed: the editing layer disappears with the video, whatever the page does.
        super::ovl::release();
        // And the PCM copies of its sound.
        super::audio::release_all();
    }
}

fn shut(p: &EdPlayer) {
    let id = p.state.lock().id;
    super::fx::detach(id);
    surface::hide(p.hwnd);
    p.closed.store(true, Ordering::Relaxed);
    p.mpv.cmd_async(&["stop"]);
    p.mpv.wakeup();
    p.gen.fetch_add(1, Ordering::Relaxed);
    if let Some(v) = p.voice.lock().take() {
        v.shut();
    }
}

/// Close every player (the page that owned them is gone).
pub fn close_all() {
    let all: Vec<Arc<EdPlayer>> = PLAYERS.lock().drain().map(|(_, p)| p).collect();
    for p in all {
        shut(&p);
    }
}

pub fn exists(id: u32) -> bool {
    PLAYERS.lock().contains_key(&id)
}

pub fn any() -> bool {
    !PLAYERS.lock().is_empty()
}

impl EdPlayer {
    /// Show the annotation bitmaps that belong at `pos`, hide the rest (only changes are sent).
    fn sync_overlays(&self, pos: f64) {
        let mut o = self.ovl.lock();
        let mut want: HashMap<u32, (i32, i32, usize)> = HashMap::new();
        let hidden = self.suppress.load(Ordering::Relaxed);
        for v in o.list.iter().filter(|_| !hidden) {
            if pos >= v.start - 1e-4 && pos < v.end - 1e-4 {
                want.insert(v.slot, (v.x, v.y, v.buf.as_ptr() as usize));
            }
        }
        for v in &o.list {
            let Some(&w) = want.get(&v.slot) else { continue };
            if o.shown.get(&v.slot) == Some(&w) {
                continue;
            }
            let args = [
                "overlay-add".to_string(),
                v.slot.to_string(),
                v.x.to_string(),
                v.y.to_string(),
                format!("&{}", w.2),
                "0".into(),
                "bgra".into(),
                v.w.to_string(),
                v.h.to_string(),
                (v.w * 4).to_string(),
            ];
            let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
            // Synchronous: mpv has taken the new image before any old buffer is released.
            let _ = self.mpv.cmd(&a);
        }
        let gone: Vec<u32> = o.shown.keys().filter(|k| !want.contains_key(k)).copied().collect();
        for slot in gone {
            let _ = self.mpv.cmd(&["overlay-remove", &slot.to_string()]);
        }
        o.shown = want;
    }
}

/// Item of `set_overlays`: placement in surface px plus where its RGBA pixels start in the body
/// (`keep`: same pixels as before, only moved or retimed).
#[derive(serde::Deserialize)]
pub struct OverlayItem {
    slot: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    start: f64,
    end: f64,
    #[serde(default)]
    off: usize,
    #[serde(default)]
    keep: bool,
}

/// Replace the annotation bitmaps. `rgba` holds the new pixels (straight alpha, as a canvas
/// gives them) for every item that isn't `keep`.
pub fn set_overlays(id: u32, items: Vec<OverlayItem>, rgba: &[u8]) -> AppResult<()> {
    const MAX_SLOTS: u32 = 63;
    let p = get(id)?;
    let old: HashMap<u32, Arc<Vec<u8>>> = p.ovl.lock().list.iter().map(|o| (o.slot, o.buf.clone())).collect();
    let mut list = Vec::with_capacity(items.len());
    for it in items {
        if it.slot > MAX_SLOTS || it.w <= 0 || it.h <= 0 || it.w > 8192 || it.h > 8192 {
            continue;
        }
        let n = (it.w * it.h * 4) as usize;
        let buf = if it.keep {
            match old.get(&it.slot) {
                Some(b) if b.len() == n => b.clone(),
                _ => continue,
            }
        } else {
            let Some(src) = rgba.get(it.off..it.off + n) else { continue };
            // RGBA (straight) → BGRA (premultiplied), what mpv's overlay-add expects.
            let mut out = vec![0u8; n];
            for (d, s) in out.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
                let a = s[3] as u32;
                d[0] = ((s[2] as u32 * a + 127) / 255) as u8;
                d[1] = ((s[1] as u32 * a + 127) / 255) as u8;
                d[2] = ((s[0] as u32 * a + 127) / 255) as u8;
                d[3] = s[3];
            }
            Arc::new(out)
        };
        list.push(Overlay { slot: it.slot, x: it.x, y: it.y, w: it.w, h: it.h, start: it.start, end: it.end, buf });
    }
    let t = p.render_time();
    let prev = std::mem::replace(&mut p.ovl.lock().list, list);
    p.sync_overlays(t);
    // Old buffers are released only now, after mpv switched to the new ones.
    drop(prev);
    Ok(())
}

/// The editing chrome (crop frame, selection handles…) as ASS events in surface px; empty clears it.
pub fn set_osd(id: u32, ass: &str, w: i32, h: i32) -> AppResult<()> {
    let p = get(id)?;
    if ass.is_empty() {
        p.mpv.cmd_async(&["osd-overlay", "1", "none", ""]);
    } else {
        p.mpv.cmd_async(&["osd-overlay", "1", "ass-events", ass, &w.max(1).to_string(), &h.max(1).to_string(), "0", "no", "no"]);
    }
    Ok(())
}

pub fn set_cursor(id: u32, name: &str) -> AppResult<()> {
    surface::set_cursor(get(id)?.hwnd, name);
    Ok(())
}

pub fn clip(id: u32, holes: Vec<[i32; 4]>) -> AppResult<()> {
    surface::clip(get(id)?.hwnd, holes);
    Ok(())
}

/// Hide (or show again) the annotation bitmaps; while hidden the overlay window draws them.
pub fn set_suppress(id: u32, on: bool) {
    let Ok(p) = get(id) else { return };
    if p.suppress.swap(on, Ordering::SeqCst) != on {
        let t = p.render_time();
        p.sync_overlays(t);
    }
}

/// Read-only property (e.g. video-params/colormatrix).
pub fn get_prop(id: u32, name: &str) -> AppResult<Option<String>> {
    const ALLOWED: &[&str] = &["video-params/colormatrix", "video-params/colorlevels"];
    if !ALLOWED.contains(&name) {
        return Err(AppError::invalid_name(format!("Property {name} is not readable")));
    }
    Ok(get(id)?.mpv.get(name))
}
