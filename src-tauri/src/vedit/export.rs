//! Export through the bundled FFmpeg (LGPL build, same FFmpeg revision as libmpv): a lossless
//! stream copy when the edit is only cuts on keyframes, otherwise one re-encode pass with the
//! best H.264 encoder this PC has (NVENC / Quick Sync / AMF / Media Foundation hardware), and
//! Media Foundation's software encoder as the fallback. The output is written to a temporary
//! file and only moved into place when it is complete, so Cancel or a failure leaves nothing.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, LazyLock};
use std::time::Instant;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::util::*;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn ffmpeg_path() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let mut cands = vec![exe_dir.join("ffmpeg.exe")];
    if cfg!(debug_assertions) {
        cands.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bin").join("ffmpeg.exe"));
    }
    cands.into_iter().find(|p| p.is_file())
}

pub(super) fn ffmpeg() -> AppResult<Command> {
    let p = ffmpeg_path().ok_or_else(|| AppError::unsupported("The export engine (ffmpeg.exe) is missing. Reinstall MyExplorer."))?;
    let mut c = Command::new(p);
    c.creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null());
    c.args(["-hide_banner", "-nostdin"]);
    Ok(c)
}

/// Start FFmpeg inside the kill-on-close job: it never outlives the app, and `cancel_all` ends it.
fn spawn(c: &mut Command) -> std::io::Result<Child> {
    let ch = c.spawn()?;
    if let Some(job) = crate::media::FFMPEG.as_ref() {
        job.adopt(&ch);
    }
    Ok(ch)
}

/// `Command::output`, with the process in the job.
pub(super) fn output(c: &mut Command) -> std::io::Result<std::process::Output> {
    spawn(c)?.wait_with_output()
}

/// Kill every FFmpeg the editor started (its page is gone, or the app is ending).
pub fn cancel_all() {
    let ids: Vec<u64> = JOBS.lock().keys().copied().collect();
    match crate::media::FFMPEG.as_ref() {
        // Every FFmpeg at once: exports, samples, keyframe lookups, frames, the encoder probe.
        Some(job) => {
            CANCELLED.lock().extend(ids);
            job.kill_all();
        }
        None => ids.into_iter().for_each(cancel),
    }
}

// ── Encoder detection ───────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Engine {
    pub available: bool,
    /// FFmpeg encoder name, e.g. "h264_nvenc".
    pub encoder: String,
    pub label: String,
    pub hardware: bool,
}

static ENGINE: LazyLock<Mutex<Option<Engine>>> = LazyLock::new(|| Mutex::new(None));

/// The best working H.264 encoder (probed once with a tiny test encode, then cached).
pub fn engine() -> Engine {
    if let Some(e) = ENGINE.lock().clone() {
        return e;
    }
    let epoch = crate::media::epoch();
    let e = probe_engine();
    // A probe cut short (its FFmpeg killed by `cancel_all`) proves nothing: probe again next time.
    if crate::media::epoch() == epoch {
        *ENGINE.lock() = Some(e.clone());
    }
    e
}

fn probe_engine() -> Engine {
    if ffmpeg_path().is_none() {
        return Engine { available: false, encoder: String::new(), label: String::new(), hardware: false };
    }
    let cands: &[(&str, &[&str], &str, bool)] = &[
        ("h264_nvenc", &[], "NVIDIA NVENC", true),
        ("h264_qsv", &[], "Intel Quick Sync", true),
        ("h264_amf", &[], "AMD", true),
        ("h264_mf", &["-hw_encoding", "1"], "Windows hardware encoder", true),
        ("h264_mf", &[], "Windows software encoder", false),
    ];
    for (enc, extra, label, hw) in cands {
        let Ok(mut c) = ffmpeg() else { break };
        c.args(["-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=30:d=0.2", "-pix_fmt", "nv12", "-c:v", enc])
            .args(*extra)
            .args(["-f", "null", "-"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if spawn(&mut c).and_then(|mut ch| ch.wait()).is_ok_and(|s| s.success()) {
            return Engine { available: true, encoder: enc.to_string(), label: label.to_string(), hardware: *hw };
        }
    }
    Engine { available: false, encoder: String::new(), label: String::new(), hardware: false }
}

// ── Keyframes ───────────────────────────────────────────────────────────────

/// For each time, the keyframe at or before it (source seconds). Uses stream copy, so it reads
/// only a few packets per lookup.
pub fn keyframes(path: &str, times: &[f64]) -> AppResult<Vec<f64>> {
    let handles: Vec<_> = times
        .iter()
        .take(32)
        .map(|&t| {
            let path = path.to_string();
            std::thread::spawn(move || keyframe_before(&path, t))
        })
        .collect();
    handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(AppError::io("Keyframe lookup failed")))).collect()
}

fn keyframe_before(path: &str, t: f64) -> AppResult<f64> {
    if t <= 0.0 {
        return Ok(0.0);
    }
    keyframe_ts(path, t).map(|(pts, _)| pts)
}

/// The keyframe at or before `t`: (presentation time, decode time), source seconds.
fn keyframe_ts(path: &str, t: f64) -> AppResult<(f64, f64)> {
    let out = output(
        ffmpeg()?
            .args(["-loglevel", "info", "-ss", &format!("{t:.6}"), "-i", path, "-map", "0:v:0", "-c", "copy", "-copyts", "-frames:v", "1", "-f", "framecrc", "-"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    // "Duration: 00:00:12.00, start: 0.000000, bitrate: …"
    let start = stderr
        .lines()
        .find_map(|l| l.split("start: ").nth(1).and_then(|r| r.split(',').next()).and_then(|v| v.trim().parse::<f64>().ok()))
        .unwrap_or(0.0);
    let mut tb = None;
    for l in stdout.lines() {
        if let Some(r) = l.strip_prefix("#tb 0: ") {
            let mut it = r.trim().split('/');
            if let (Some(n), Some(d)) = (it.next().and_then(|v| v.parse::<f64>().ok()), it.next().and_then(|v| v.parse::<f64>().ok())) {
                tb = Some(n / d);
            }
        } else if !l.starts_with('#') {
            let cols: Vec<&str> = l.split(',').map(str::trim).collect();
            if cols.len() >= 3 {
                if let (Some(tb), Ok(dts), Ok(pts)) = (tb, cols[1].parse::<f64>(), cols[2].parse::<f64>()) {
                    return Ok(((pts * tb - start).max(0.0), dts * tb - start));
                }
            }
        }
    }
    Err(AppError::io("Couldn't read keyframes"))
}

// ── Export ──────────────────────────────────────────────────────────────────

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Overlay {
    /// PNG, base64, already at output scale.
    pub png: String,
    pub x: i32,
    pub y: i32,
    /// Source-time range it shows in.
    pub start: f64,
    pub end: f64,
    /// Fade in / out (seconds of output time; 0 = none).
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Blur {
    /// Output pixels.
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub start: f64,
    pub end: f64,
    /// 0 blur, 1 pixelate, 2 solid colour.
    #[serde(default)]
    pub kind: u8,
    /// Blur sigma or pixel block size, output px (0 = the old automatic blur).
    #[serde(default)]
    pub amount: f64,
    /// Soft edge width, output px (0 = hard).
    #[serde(default)]
    pub feather: f64,
    #[serde(default)]
    pub ellipse: bool,
    #[serde(default)]
    pub color: [u8; 3],
}

/// Colour adjustment and picture effects (see fx.rs for the shared maths).
#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportFx {
    pub grade: super::fx::Grade,
    /// 0..1
    pub vignette: f64,
    pub sharpen: f64,
    /// How the player decoded the colours (mpv's video-params), so the export converts alike.
    pub colormatrix: Option<String>,
    pub colorlevels: Option<String>,
}

impl ExportFx {
    fn active(&self) -> bool {
        !self.grade.is_identity() || self.vignette > 0.0 || self.sharpen > 0.0
    }
    /// The YUV matrix and range the player decoded with, as FFmpeg's scaler names them.
    fn matrix(&self) -> Option<(&'static str, &'static str)> {
        let m = match self.colormatrix.as_deref()? {
            "bt.709" => "bt709",
            "bt.601" => "bt601",
            "bt.2020-ncl" | "bt.2020-cl" => "bt2020",
            _ => return None,
        };
        Some((m, if self.colorlevels.as_deref() == Some("full") { "pc" } else { "tv" }))
    }
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub job: u64,
    pub src: String,
    /// The timeline's clips, source seconds, in play order (any order; footage may repeat).
    pub segments: Vec<[f64; 2]>,
    pub lossless: bool,
    /// Extra clockwise rotation: 0, 90, 180, 270.
    pub rotate: i32,
    /// x, y, w, h in the rotated picture's pixels.
    pub crop: Option<[i32; 4]>,
    pub width: u32,
    pub height: u32,
    pub mute: bool,
    pub audio: bool,
    pub speed: f64,
    pub fps: f64,
    /// Target video bitrate (bits/s) for re-encodes.
    pub bitrate: u64,
    pub overlays: Vec<Overlay>,
    pub blurs: Vec<Blur>,
    /// "gif": an animated GIF at width × height and `gif_fps`, instead of an MP4.
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub gif_fps: Option<f64>,
    /// Re-encode so the file ends up no larger than this (bytes); `bitrate` is the first try.
    #[serde(default)]
    pub max_bytes: Option<u64>,
    /// Audio bits per second for re-encodes (default 192k).
    #[serde(default)]
    pub audio_bitrate: Option<u32>,
    /// Encode into a temporary file and return that (size estimates); never saved.
    #[serde(skip)]
    pub sample: bool,
    #[serde(default)]
    pub fx: ExportFx,
    /// Audio gain (1 = unchanged) and fades (seconds).
    #[serde(default)]
    pub volume: Option<f64>,
    #[serde(default)]
    pub afade_in: f64,
    #[serde(default)]
    pub afade_out: f64,
    /// Detached sound: audio clips mixed from the source (None = the picture's own sound).
    #[serde(default)]
    pub audio_clips: Option<Vec<super::audio::MixClip>>,
    /// Channel mapping (stereo | mono | left | right | swap) and balance -1..1 (see audio::pan).
    #[serde(default)]
    pub channels: Option<String>,
    #[serde(default)]
    pub balance: f64,
}

impl Spec {
    fn is_gif(&self) -> bool {
        self.format.as_deref() == Some("gif")
    }
    fn has_audio(&self) -> bool {
        self.audio && !self.mute
    }
    fn pan(&self) -> Option<String> {
        super::audio::pan(self.channels.as_deref().unwrap_or("stereo"), self.balance)
    }
    /// Timeline length before speed.
    fn timeline(&self) -> f64 {
        self.segments.iter().map(|[a, b]| b - a).sum()
    }
    /// The sound is made anew rather than copied from the original.
    fn audio_changed(&self) -> bool {
        self.has_audio()
            && (self.audio_clips.is_some()
                || self.pan().is_some()
                || self.volume.is_some_and(|v| (v - 1.0).abs() > 1e-3)
                || self.afade_in > 0.0
                || self.afade_out > 0.0)
    }
    /// Input index of the mixed sound (after the segments, overlay PNGs and masks), if detached.
    fn mix_input(&self) -> Option<usize> {
        self.audio_clips.as_ref().filter(|_| self.has_audio() && !self.is_gif())?;
        Some(self.segments.len() + self.overlays.len() + self.blurs.iter().filter(|b| b.masked()).count())
    }
}

/// Audio filters after the sound is assembled (in timeline time): channels, speed, gain, fades.
fn audio_chain(s: &Spec) -> String {
    let mut a: Vec<String> = Vec::new();
    if let Some(p) = s.pan() {
        a.push(p);
    }
    let mut sp = s.speed;
    while sp > 2.0 {
        a.push("atempo=2.0".into());
        sp /= 2.0;
    }
    while sp < 0.5 {
        a.push("atempo=0.5".into());
        sp /= 0.5;
    }
    if (sp - 1.0).abs() > 1e-6 {
        a.push(format!("atempo={sp:.6}"));
    }
    if let Some(v) = s.volume.filter(|v| (v - 1.0).abs() > 1e-3) {
        a.push(format!("volume={:.4}", v.max(0.0)));
    }
    let total = s.timeline() / s.speed.max(0.01);
    if s.afade_in > 0.0 {
        a.push(format!("afade=t=in:st=0:d={:.4}", s.afade_in.min(total)));
    }
    if s.afade_out > 0.0 {
        a.push(format!("afade=t=out:st={:.4}:d={:.4}", (total - s.afade_out).max(0.0), s.afade_out.min(total)));
    }
    if a.is_empty() { "anull".into() } else { a.join(",") }
}

/// The detached sound's mix as an input (a WAV in `work`), sample-exact like the preview's.
fn add_mix_input(c: &mut Command, s: &Spec, work: &Path, dead: &dyn Fn() -> bool) -> AppResult<()> {
    let Some(clips) = s.audio_clips.as_ref().filter(|_| s.mix_input().is_some()) else { return Ok(()) };
    let pcm = super::audio::pcm(&s.src)?;
    let f = work.join("mix.wav");
    super::audio::Mix::new(pcm, clips, s.timeline()).write_wav(&f, dead)?;
    c.arg("-i").arg(&f);
    Ok(())
}

/// Audio codec for a lossless copy whose sound is re-made, by container.
fn copy_audio_codec(ext: &str) -> Option<&'static str> {
    match ext {
        "mp4" | "m4v" | "mov" | "mkv" | "ts" | "mts" | "m2ts" => Some("aac"),
        "webm" => Some("libopus"),
        "avi" => Some("libmp3lame"),
        _ => None,
    }
}


impl Blur {
    /// Needs an edge mask (soft edge or ellipse) rather than a plain rectangle.
    fn masked(&self) -> bool {
        self.feather >= 0.5 || self.ellipse
    }
}

/// Grayscale PGM (what image2 reads) of a redaction box's edge.
fn write_mask(path: &Path, w: i64, h: i64, feather: f64, ellipse: bool) -> AppResult<()> {
    let mut v = format!("P5\n{w} {h}\n255\n").into_bytes();
    v.reserve((w * h) as usize);
    for y in 0..h {
        for x in 0..w {
            let m = super::fx::mask_at(x as f64 + 0.5, y as f64 + 0.5, w as f64, h as f64, feather, ellipse);
            v.push((m * 255.0).round() as u8);
        }
    }
    std::fs::write(path, v)?;
    Ok(())
}

/// Box clamped to the output frame, even-free (crop takes any size here).
fn blur_box(b: &Blur, ow: i64, oh: i64) -> (i64, i64, i64, i64) {
    let x = (b.x as i64).clamp(0, ow - 2);
    let y = (b.y as i64).clamp(0, oh - 2);
    let w = (b.w as i64).min(ow - x).max(2);
    let h = (b.h as i64).min(oh - y).max(2);
    (x, y, w, h)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job: u64,
    frac: f64,
    /// Seconds left; negative = not known yet.
    eta: f64,
    phase: &'static str,
}

type Job = Arc<Mutex<Option<Child>>>;
static JOBS: LazyLock<Mutex<HashMap<u64, Job>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static CANCELLED: LazyLock<Mutex<std::collections::HashSet<u64>>> = LazyLock::new(|| Mutex::new(Default::default()));

pub fn cancel(job: u64) {
    CANCELLED.lock().insert(job);
    if let Some(c) = JOBS.lock().get(&job).cloned() {
        if let Some(ch) = c.lock().as_mut() {
            let _ = ch.kill();
        }
    }
}

/// "clip.mp4" → "clip (edited).mp4", "clip (edited 2).mp4", … next to the source.
pub fn output_name(src: &str, ext: &str) -> PathBuf {
    let p = Path::new(src);
    let dir = p.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "video".into());
    let mut n = 1;
    loop {
        let name = if n == 1 { format!("{stem} (edited).{ext}") } else { format!("{stem} (edited {n}).{ext}") };
        let cand = dir.join(name);
        if !cand.exists() {
            return cand;
        }
        n += 1;
    }
}

fn same_volume(a: &Path, b: &Path) -> bool {
    let vol = |p: &Path| p.to_string_lossy().get(..2).map(|s| s.to_ascii_lowercase());
    let (x, y) = (vol(a), vol(b));
    x.is_some() && x == y && x.as_deref().is_some_and(|s| s.ends_with(':'))
}

fn fmt_for(ext: &str) -> &'static str {
    match ext {
        "mov" => "mov",
        "mkv" => "matroska",
        "webm" => "webm",
        "m4v" => "ipod",
        "avi" => "avi",
        "ts" | "mts" | "m2ts" => "mpegts",
        _ => "mp4",
    }
}

fn b64decode(s: &str) -> Vec<u8> {
    let s = s.split(',').next_back().unwrap_or("");
    let val = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes().filter_map(val) {
        acc = (acc << 6) | c;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// Map a source-time range to output-time ranges (cuts removed, speed applied).
fn out_ranges(segs: &[[f64; 2]], speed: f64, s0: f64, s1: f64) -> Vec<(f64, f64)> {
    let mut v = Vec::new();
    let mut off = 0.0;
    for [a, b] in segs {
        let (x, y) = (s0.max(*a), s1.min(*b));
        if y > x {
            v.push(((off + x - a) / speed, (off + y - a) / speed));
        }
        off += b - a;
    }
    v
}

fn enable_expr(r: &[(f64, f64)]) -> String {
    // Half-open [a, b): the frame at the end time no longer shows it. Both edges sit half a
    // millisecond early so rounding can't move them past a frame time.
    r.iter().map(|(a, b)| format!("gte(t,{:.4})*lt(t,{:.4})", a - 0.0005, b - 0.0005)).collect::<Vec<_>>().join("+")
}

fn even(v: i64) -> i64 {
    (v / 2) * 2
}

/// Video filter graph for a re-encode. Inputs: one per segment, then the overlay PNGs.
fn graph(s: &Spec, enc: &str) -> (String, bool) {
    let n = s.segments.len();
    let audio = s.has_audio();
    // Detached: the sound is the mix input, not the segments' own.
    let mix = s.mix_input();
    let seg_audio = audio && mix.is_none();
    let mut g = String::new();
    for i in 0..n {
        g += &format!("[{i}:v:0]setpts=PTS-STARTPTS[v{i}];");
        if seg_audio {
            g += &format!("[{i}:a:0]asetpts=PTS-STARTPTS[a{i}];");
        }
    }
    if n > 1 {
        for i in 0..n {
            g += &format!("[v{i}]");
            if seg_audio {
                g += &format!("[a{i}]");
            }
        }
        g += &format!("concat=n={n}:v=1:a={}[vc]", if seg_audio { 1 } else { 0 });
        g += if seg_audio { "[ac];" } else { ";" };
    } else {
        g += "[v0]null[vc];";
        if seg_audio {
            g += "[a0]anull[ac];";
        }
    }
    if let (true, Some(m)) = (audio, mix) {
        g += &format!("[{m}:a:0]anull[ac];");
    }
    let mut chain: Vec<String> = Vec::new();
    match s.rotate.rem_euclid(360) {
        90 => chain.push("transpose=clock".into()),
        180 => chain.push("hflip,vflip".into()),
        270 => chain.push("transpose=cclock".into()),
        _ => {}
    }
    if let Some([x, y, w, h]) = s.crop {
        chain.push(format!("crop={}:{}:{}:{}", even(w as i64).max(2), even(h as i64).max(2), even(x as i64).max(0), even(y as i64).max(0)));
    }
    // Work in RGB when grading or writing an image: converted once, here, with the player's matrix
    // (an automatic conversion later would use FFmpeg's BT.601 default).
    let rgb = s.fx.active() || enc == "png";
    if rgb {
        if let Some((m, r)) = s.fx.matrix() {
            chain.push(format!("scale=in_color_matrix={m}:in_range={r}"));
        }
        chain.push("format=gbrp".into());
    }
    chain.extend(fx_chain(&s.fx));
    let (ow, oh) = (even(s.width as i64).max(2), even(s.height as i64).max(2));
    chain.push(format!("scale={ow}:{oh}:flags=lanczos"));
    if rgb {
        chain.push("format=gbrp".into());
    }
    chain.push("setsar=1".into());
    if (s.speed - 1.0).abs() > 1e-6 {
        chain.push(format!("setpts=PTS/{:.6}", s.speed));
        // Back to the source frame rate by picking frames evenly (2× keeps every other one).
        chain.push(format!("fps={:.6}", if s.fps > 1.0 { s.fps } else { 30.0 }));
    }
    g += &format!("[vc]{}[vb0];", chain.join(","));
    let mut cur = "vb0".to_string();
    let mut k = 0;
    // Edge masks are inputs after the overlay PNGs, one per masked box (with or without a range).
    let mut mi = n + s.overlays.len();
    for b in &s.blurs {
        let r = out_ranges(&s.segments, s.speed, b.start, b.end);
        if r.is_empty() {
            if b.masked() {
                mi += 1;
            }
            continue;
        }
        let (x, y, w, h) = blur_box(b, ow, oh);
        let mut crop = format!("crop={w}:{h}:{x}:{y}");
        // Crop, then hide the detail inside the box only (the preview shader samples the same
        // way, see fx.rs): Gaussian blur, pixel blocks, or a solid fill.
        let hide = match b.kind {
            1 => format!("pixelize=w={0}:h={0}", (b.amount.round() as i64).max(2)),
            2 => format!("drawbox=x=0:y=0:w=iw:h=ih:t=fill:color=0x{:02x}{:02x}{:02x}@1", b.color[0], b.color[1], b.color[2]),
            _ if b.amount > 0.0 => {
                let blur = format!("gblur=sigma={:.3}:steps=3", b.amount.max(0.5));
                // FFmpeg's gblur crashes on a width that isn't a multiple of 4: blur a slightly
                // wider strip of the picture and cut the box back out of it.
                let w4 = (w + 3) / 4 * 4;
                if w4 == w {
                    blur
                } else if w4 <= ow {
                    let x4 = x.min(ow - w4);
                    crop = format!("crop={w4}:{h}:{x4}:{y}");
                    format!("{blur},crop={w}:{h}:{}:0", x - x4)
                } else {
                    format!("pad={w4}:{h},{blur},crop={w}:{h}:0:0")
                }
            }
            _ => {
                // Older documents: shrink hard, grow back smoothly, soften.
                let m = w.min(h);
                let f = ((m as f64 / 10.0).round() as i64).clamp(4, 40);
                let sw = ((w as f64 / f as f64).round() as i64).max(2);
                let sh = ((h as f64 / f as f64).round() as i64).max(2);
                let soft = ((f as f64 / 2.0).round() as i64).min(m / 2 - 1).max(1);
                format!("scale={sw}:{sh}:flags=area,scale={w}:{h}:flags=bilinear,avgblur=sizeX={soft}")
            }
        };
        k += 1;
        g += &format!("[{cur}]split=2[bm{k}][bs{k}];[bs{k}]{crop},{hide}[bb{k}];");
        if b.masked() {
            g += &format!("[bb{k}][{mi}:v]alphamerge[bq{k}];");
            mi += 1;
        } else {
            g += &format!("[bb{k}]null[bq{k}];");
        }
        g += &format!("[bm{k}][bq{k}]overlay={x}:{y}:format=auto:enable='{}'[vb{k}];", enable_expr(&r));
        cur = format!("vb{k}");
    }
    for (j, o) in s.overlays.iter().enumerate() {
        let r = out_ranges(&s.segments, s.speed, o.start, o.end);
        if r.is_empty() {
            continue;
        }
        k += 1;
        let mut src = format!("[{}:v]", n + j);
        let mut f = vec!["format=rgba".to_string()];
        if o.fade_in > 0.0 || o.fade_out > 0.0 {
            // A looped still (see export): fade its alpha at the first start and the last end.
            // Timed from the annotation's own start and end like the preview, even when they were
            // cut away (a saved frame, or a clip starting midway): the fade is then already
            // under way, so the times are shifted to stay positive.
            let (a, b) = (r[0].0, r[r.len() - 1].1);
            let mut segs = s.segments.iter().filter(|[sa, sb]| sb.min(o.end) > sa.max(o.start));
            let lead_in = segs.clone().next().map_or(0.0, |[sa, _]| (sa.max(o.start) - o.start) / s.speed);
            let lead_out = segs.next_back().map_or(0.0, |[_, sb]| (o.end - sb.min(o.end)) / s.speed);
            let (st_in, st_out) = (a - lead_in, b + lead_out - o.fade_out);
            let shift = (-st_in).max(-st_out).max(0.0);
            if shift > 0.0 {
                f.push(format!("setpts=PTS+{shift:.4}/TB"));
            }
            if o.fade_in > 0.0 {
                f.push(format!("fade=t=in:st={:.4}:d={:.4}:alpha=1", st_in + shift, o.fade_in));
            }
            if o.fade_out > 0.0 {
                f.push(format!("fade=t=out:st={:.4}:d={:.4}:alpha=1", st_out + shift, o.fade_out));
            }
            if shift > 0.0 {
                f.push(format!("setpts=PTS-{shift:.4}/TB"));
            }
        }
        // Onto YUV video: convert the colours with the video's own matrix (the default is BT.601,
        // which shifts them on HD video).
        if let (false, Some((m, rg))) = (rgb, s.fx.matrix()) {
            f.push(format!("scale=out_color_matrix={m}:out_range={rg}"));
            f.push("format=yuva444p".into());
        }
        if f.len() > 1 {
            g += &format!("{src}{}[of{k}];", f.join(","));
            src = format!("[of{k}]");
        }
        g += &format!("[{cur}]{src}overlay={}:{}:format=auto:enable='{}'[vb{k}];", o.x, o.y, enable_expr(&r));
        cur = format!("vb{k}");
    }
    let pix = match enc {
        "h264_mf" | "h264_qsv" => "nv12",
        "png" => "rgb24",
        _ => "yuv420p",
    };
    // RGB <-> YUV with the source's matrix, like the player (and the encoder's YUV is read back alike).
    let conv = match (rgb && pix != "rgb24", s.fx.matrix()) {
        (true, Some((m, r))) => format!("scale=out_color_matrix={m}:out_range={r},"),
        _ => String::new(),
    };
    g += &format!("[{cur}]{conv}format={pix}[vout]");
    if audio {
        g += &format!(";[ac]{}[aout]", audio_chain(s));
    }
    (g, audio)
}

fn encoder_args(enc: &str, bitrate: u64) -> Vec<String> {
    let b = bitrate.max(100_000);
    let (bs, max, buf) = (b.to_string(), (b * 3 / 2).to_string(), (b * 2).to_string());
    let v: Vec<&str> = match enc {
        "h264_nvenc" => vec!["-preset", "p5", "-tune", "hq", "-rc", "vbr", "-b:v", &bs, "-maxrate", &max, "-bufsize", &buf, "-spatial-aq", "1"],
        "h264_qsv" => vec!["-preset", "medium", "-b:v", &bs, "-maxrate", &max, "-bufsize", &buf],
        "h264_amf" => vec!["-quality", "quality", "-rc", "vbr_peak", "-b:v", &bs, "-maxrate", &max, "-bufsize", &buf],
        _ => vec!["-rate_control", "pc_vbr", "-b:v", &bs, "-maxrate", &max, "-bufsize", &buf, "-scenario", "archive"],
    };
    let mut out: Vec<String> = vec!["-c:v".into(), enc.into()];
    out.extend(v.into_iter().map(String::from));
    if enc == "h264_mf" && engine().hardware {
        out.extend(["-hw_encoding".into(), "1".into()]);
    }
    // High profile (h264_mf only takes the numeric id, and otherwise falls back to Baseline).
    out.extend(["-profile:v".into(), if enc == "h264_mf" { "100" } else { "high" }.into()]);
    out
}

/// Inputs after the source segments: overlay PNGs (looped when they fade), then one edge mask
/// per masked redaction box. Also writes the colour LUT; ffmpeg must run in `work`.
fn effect_inputs(c: &mut Command, s: &Spec, work: &Path, fps: f64, total: f64) -> AppResult<()> {
    for (j, o) in s.overlays.iter().enumerate() {
        let f = work.join(format!("o{j}.png"));
        std::fs::write(&f, b64decode(&o.png))?;
        if o.fade_in > 0.0 || o.fade_out > 0.0 {
            c.args(["-loop", "1", "-framerate", &format!("{fps:.6}"), "-t", &format!("{:.6}", total + 1.0)]);
        }
        c.arg("-i").arg(&f);
    }
    let (ow, oh) = (even(s.width as i64).max(2), even(s.height as i64).max(2));
    for (j, b) in s.blurs.iter().enumerate().filter(|(_, b)| b.masked()) {
        let (_, _, w, h) = blur_box(b, ow, oh);
        let f = work.join(format!("m{j}.pgm"));
        write_mask(&f, w, h, b.feather, b.ellipse)?;
        c.args(["-loop", "1", "-framerate", &format!("{fps:.6}"), "-t", &format!("{:.6}", total + 1.0)]).arg("-i").arg(&f);
    }
    if s.fx.active() && !s.fx.grade.is_identity() {
        super::fx::write_cube(&s.fx.grade, &work.join("grade.cube"))?;
    }
    c.current_dir(work);
    Ok(())
}

/// The edited picture at source time `t` as a PNG next to the video (crop, colour, redaction
/// and annotations exactly as the export makes them). Returns its path.
pub fn frame(mut s: Spec, t: f64, name: String) -> AppResult<String> {
    if crate::fs::attributes(&s.src).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let fps = if s.fps > 1.0 { s.fps } else { 30.0 };
    s.segments = vec![[t, t + 2.0 / fps]];
    s.speed = 1.0;
    s.mute = true;
    s.audio = false;
    let dir = Path::new(&s.src).parent().map(Path::to_path_buf).unwrap_or_default();
    let mut out = dir.join(format!("{name}.png"));
    let mut n = 2;
    while out.exists() {
        out = dir.join(format!("{name} ({n}).png"));
        n += 1;
    }
    let work = std::env::temp_dir().join(format!("mx-vframe-{}-{}", std::process::id(), s.job));
    std::fs::create_dir_all(&work)?;
    let tmp = work.join("frame.png");
    let r = (|| {
        let mut c = ffmpeg()?;
        c.args(["-y", "-loglevel", "error"]);
        if t > 0.0 {
            c.args(["-ss", &format!("{t:.6}")]);
        }
        c.args(["-t", &format!("{:.6}", 2.0 / fps), "-i", &s.src]);
        effect_inputs(&mut c, &s, &work, fps, 2.0 / fps)?;
        let (g, _) = graph(&s, "png");
        c.args(["-filter_complex", &g, "-map", "[vout]", "-an", "-frames:v", "1", "-update", "1"]).arg(&tmp);
        let o = output(c.stdout(Stdio::null()).stderr(Stdio::piped()))?;
        if !o.status.success() || !tmp.is_file() {
            let e = String::from_utf8_lossy(&o.stderr);
            return Err(AppError::io(format!("Couldn't save the frame: {}", e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("the export engine stopped").trim())));
        }
        if std::fs::rename(&tmp, &out).is_err() {
            std::fs::copy(&tmp, &out).map_err(|e| AppError::from(e).ctx(&out.to_string_lossy()))?;
        }
        Ok(out.to_string_lossy().into_owned())
    })();
    let _ = std::fs::remove_dir_all(&work);
    r
}

/// Export the timeline. With a size limit, a file that came out too big is encoded again at a
/// bitrate scaled by the overshoot (hardware encoders only roughly hit an average bitrate).
pub fn export(s: Spec) -> AppResult<String> {
    let Some(cap) = s.max_bytes.filter(|_| !s.lossless && !s.is_gif() && !s.sample) else { return export_once(s) };
    let total: f64 = s.segments.iter().map(|[a, b]| b - a).sum::<f64>() / s.speed.max(0.01);
    let audio_bytes = if s.audio && !s.mute { s.audio_bitrate.unwrap_or(192_000) as f64 * total / 8.0 } else { 0.0 };
    let mut s = s;
    for attempt in 0..4 {
        let path = export_once(s.clone())?;
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size <= cap {
            return Ok(path);
        }
        let _ = std::fs::remove_file(&path);
        if attempt == 3 {
            break;
        }
        let video_now = (size as f64 - audio_bytes).max(1.0);
        let video_want = (cap as f64 * 0.96 - audio_bytes).max(cap as f64 * 0.2);
        s.bitrate = ((s.bitrate as f64) * video_want / video_now).max(50_000.0) as u64;
    }
    Err(AppError::io("Couldn't get the video under the size limit. Pick a larger size or a shorter part."))
}

/// Encode a short sample (the spec's segments) into a temporary file and return its size.
pub fn sample_size(mut s: Spec) -> AppResult<u64> {
    s.sample = true;
    let path = export_once(s)?;
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let _ = std::fs::remove_file(&path);
    Ok(size)
}

fn export_once(s: Spec) -> AppResult<String> {
    if crate::fs::attributes(&s.src).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    if s.segments.is_empty() {
        return Err(AppError::invalid_name("Nothing to export: every part of the video was removed"));
    }
    let job = s.job;
    CANCELLED.lock().remove(&job);
    // Started for a page that is gone by the time it runs: stop (see media::release_all).
    let ep = crate::media::epoch();
    let dead = || CANCELLED.lock().contains(&job) || crate::media::epoch() != ep;
    let src_ext = Path::new(&s.src).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let gif = s.is_gif();
    let ext = if gif { "gif" } else if s.lossless && !src_ext.is_empty() { src_ext.as_str() } else { "mp4" };
    let final_path = output_name(&s.src, ext);
    let dir = final_path.parent().map(Path::to_path_buf).unwrap_or_default();
    let temp = std::env::temp_dir();
    let tmp_out = if s.sample || same_volume(&temp, &dir) {
        temp.join(format!("mx-vedit-{}-{job}.{ext}", std::process::id()))
    } else {
        dir.join(format!(".{}.mxpart", final_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))
    };
    let work = temp.join(format!("mx-vedit-{}-{job}", std::process::id()));
    std::fs::create_dir_all(&work)?;
    let cleanup = |also_out: bool| {
        let _ = std::fs::remove_dir_all(&work);
        if also_out {
            let _ = std::fs::remove_file(&tmp_out);
        }
    };

    let total: f64 = s.segments.iter().map(|[a, b]| b - a).sum::<f64>() / s.speed.max(0.01);
    let mut c = ffmpeg()?;
    c.args(["-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1"]);
    let fps = if s.fps > 1.0 { s.fps } else { 30.0 };
    // Cut points sit exactly on frame times; aim a quarter frame inside so rounding can't
    // gain or lose a frame.
    let q = 0.25 / fps;
    if s.lossless {
        // Sound changes (detached, channels, gain, fades) don't stop a lossless picture: only the
        // sound is encoded, in a codec the container takes.
        let remake = if s.audio_changed() {
            match copy_audio_codec(ext) {
                Some(c) => Some(c),
                None => {
                    cleanup(false);
                    return Err(AppError::unsupported("This container can't take re-made sound: export as MP4"));
                }
            }
        } else {
            None
        };
        let copy_audio = s.has_audio() && remake.is_none();
        // Starts are keyframe times (seek to them exactly: aiming past one would hide it behind
        // the edit list). A stream copy stops at a decode time, and B-frames are stored out of
        // order, so an end on a keyframe stops at that keyframe's decode time: everything shown
        // before it, nothing after. Any other end (the video's own end) keeps everything up to it.
        let ends: Vec<f64> = {
            let handles: Vec<_> = s
                .segments
                .iter()
                .map(|&[_, b]| {
                    let src = s.src.clone();
                    std::thread::spawn(move || match keyframe_ts(&src, b + q) {
                        Ok((pts, dts)) if (pts - b).abs() < 2.0 * q => dts,
                        _ => b - q,
                    })
                })
                .collect();
            handles.into_iter().zip(&s.segments).map(|(h, [_, b])| h.join().unwrap_or(b - q)).collect()
        };
        let part = |c: &mut Command, a: f64, end: f64| {
            if a > 0.0 {
                c.args(["-ss", &format!("{a:.6}")]);
            }
            c.args(["-to", &format!("{end:.6}"), "-i", &s.src]);
        };
        if s.segments.len() == 1 {
            part(&mut c, s.segments[0][0], ends[0]);
        } else {
            // Cut each part on its own (exact, as above), then join the finished parts: joining
            // straight from the source with in/out points loses the first frame of later parts.
            let mut txt = String::from("ffconcat version 1.0\n");
            for (i, ([a, _], end)) in s.segments.iter().zip(&ends).enumerate() {
                let f = work.join(format!("p{i}.{ext}"));
                let mut pc = ffmpeg()?;
                pc.args(["-y", "-loglevel", "error"]);
                part(&mut pc, *a, *end);
                pc.args(["-map", "0:v:0"]);
                if copy_audio {
                    pc.args(["-map", "0:a?"]);
                }
                let log = work.join(format!("p{i}.log"));
                pc.args(["-c", "copy", "-f", fmt_for(ext)]).arg(&f).stdout(Stdio::null()).stderr(std::fs::File::create(&log)?);
                let ch = spawn(&mut pc).map_err(|e| AppError::io(format!("Couldn't start the export: {e}")))?;
                let slot = Arc::new(Mutex::new(Some(ch)));
                JOBS.lock().insert(job, slot.clone());
                if dead() {
                    if let Some(ch) = slot.lock().as_mut() {
                        let _ = ch.kill();
                    }
                }
                // Poll, so Cancel can reach the process meanwhile.
                let st = loop {
                    let r = slot.lock().as_mut().map(|ch| ch.try_wait());
                    match r {
                        Some(Ok(Some(st))) => break Some(st),
                        Some(Ok(None)) => std::thread::sleep(std::time::Duration::from_millis(15)),
                        _ => break None,
                    }
                };
                JOBS.lock().remove(&job);
                if CANCELLED.lock().remove(&job) | (crate::media::epoch() != ep) {
                    cleanup(true);
                    return Err(AppError::cancelled());
                }
                if !st.is_some_and(|s| s.success()) {
                    let e = std::fs::read_to_string(&log).unwrap_or_default();
                    cleanup(true);
                    return Err(AppError::io(format!("Export failed: {}", e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("the export engine stopped").trim())));
                }
                emit("vedit:progress", Progress { job, frac: (i + 1) as f64 / (s.segments.len() + 1) as f64, eta: -1.0, phase: "encoding" });
                let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                txt += &format!("file '{name}'\n");
            }
            let list = work.join("parts.ffconcat");
            std::fs::write(&list, txt)?;
            c.args(["-f", "concat", "-safe", "0", "-i"]).arg(&list);
            // The original's tags (creation date…) come from the original.
            c.arg("-i").arg(&s.src);
        }
        if let Some(codec) = remake {
            // The picture is copied; the sound is made anew from the original (linked: the same
            // cuts, sample-exact) or from the mix (detached), then encoded.
            let base = if s.segments.len() == 1 { 1 } else { 2 };
            let mut g = String::new();
            if s.audio_clips.is_some() {
                if let Err(e) = add_mix_input(&mut c, &s, &work, &dead) {
                    cleanup(true);
                    return Err(e);
                }
                g += &format!("[{base}:a:0]anull[ac];");
            } else {
                let n = s.segments.len();
                for (i, [a, b]) in s.segments.iter().enumerate() {
                    if *a > 0.0 {
                        c.args(["-ss", &format!("{a:.6}")]);
                    }
                    c.args(["-to", &format!("{b:.6}"), "-i", &s.src]);
                    g += &format!("[{}:a:0]asetpts=PTS-STARTPTS[a{i}];", base + i);
                }
                g += &(0..n).map(|i| format!("[a{i}]")).collect::<String>();
                g += &format!("concat=n={n}:v=0:a=1[ac];");
            }
            g += &format!("[ac]{}[aout]", audio_chain(&s));
            c.args(["-filter_complex", &g, "-map", "0:v:0", "-map", "[aout]", "-c:v", "copy", "-c:a", codec]);
            c.args(["-b:a", &s.audio_bitrate.unwrap_or(192_000).to_string()]);
        } else {
            c.args(["-map", "0:v:0"]);
            if copy_audio {
                c.args(["-map", "0:a?"]);
            }
            c.args(["-c", "copy"]);
        }
        let meta = if s.segments.len() == 1 { "0" } else { "1" };
        c.args(["-map_metadata", meta, "-avoid_negative_ts", "make_zero"]);
        if matches!(ext, "mp4" | "m4v" | "mov") {
            c.args(["-movflags", "+faststart"]);
        }
        c.args(["-f", fmt_for(ext)]).arg(&tmp_out);
    } else if gif {
        for [a, b] in &s.segments {
            if *a > q {
                c.args(["-ss", &format!("{:.6}", a - q)]);
            }
            c.args(["-to", &format!("{:.6}", b - q), "-i", &s.src]);
        }
        // The same effect inputs as a video (looped overlays for fades, redaction masks, the
        // colour LUT): the graph below refers to them.
        effect_inputs(&mut c, &s, &work, fps, total)?;
        let mut gs = s.clone();
        gs.audio = false;
        let (g, _) = graph(&gs, "gif");
        // One palette for the whole clip, made from what's actually in it; error-diffusion
        // dithering, and only changed rectangles re-dithered (smaller, no shimmering).
        let gf = s.gif_fps.unwrap_or(15.0).clamp(5.0, 30.0);
        let tail = format!("fps={gf:.3},split[gs0][gs1];[gs0]palettegen=max_colors=256[gp];[gs1][gp]paletteuse=dither=sierra2_4a:diff_mode=rectangle[vout]");
        let g = g.replacen("format=yuv420p[vout]", &tail, 1);
        c.args(["-filter_complex", &g, "-map", "[vout]", "-an", "-t", &format!("{total:.6}"), "-loop", "0", "-f", "gif"]).arg(&tmp_out);
    } else {
        let eng = engine();
        if !eng.available {
            cleanup(false);
            return Err(AppError::unsupported("No H.264 encoder is available on this PC"));
        }
        for [a, b] in &s.segments {
            if *a > q {
                c.args(["-ss", &format!("{:.6}", a - q)]);
            }
            c.args(["-to", &format!("{:.6}", b - q), "-i", &s.src]);
        }
        effect_inputs(&mut c, &s, &work, fps, total)?;
        if let Err(e) = add_mix_input(&mut c, &s, &work, &dead) {
            cleanup(true);
            return Err(e);
        }
        let (g, audio) = graph(&s, &eng.encoder);
        c.args(["-filter_complex", &g, "-map", "[vout]"]);
        if audio {
            c.args(["-map", "[aout]", "-c:a", "aac", "-b:a", &s.audio_bitrate.unwrap_or(192_000).to_string()]);
        } else {
            c.arg("-an");
        }
        // The exact edited length: the last frame keeps its source duration otherwise.
        c.args(["-r", &format!("{fps:.6}"), "-t", &format!("{total:.6}")]);
        let mut ea = encoder_args(&eng.encoder, s.bitrate);
        if s.max_bytes.is_some() {
            // A size limit: cap the peaks at the average so the file can't run over.
            if let Some(i) = ea.iter().position(|x| x == "-maxrate") {
                ea[i + 1] = s.bitrate.max(100_000).to_string();
            }
            if let Some(i) = ea.iter().position(|x| x == "pc_vbr") {
                ea[i] = "cbr".into();
            }
        }
        c.args(ea);
        c.args(["-map_metadata", "0", "-map_chapters", "-1", "-movflags", "+faststart", "-f", "mp4"]).arg(&tmp_out);
    }
    c.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = spawn(&mut c).map_err(|e| AppError::io(format!("Couldn't start the export: {e}")))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let slot = Arc::new(Mutex::new(Some(child)));
    JOBS.lock().insert(job, slot.clone());
    if dead() {
        if let Some(ch) = slot.lock().as_mut() {
            let _ = ch.kill();
        }
    }
    let err_text = Arc::new(Mutex::new(String::new()));
    let err_thread = stderr.map(|mut e| {
        let err_text = err_text.clone();
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = e.read_to_string(&mut s);
            *err_text.lock() = s;
        })
    });
    let started = Instant::now();
    let mut last_emit = Instant::now();
    emit("vedit:progress", Progress { job, frac: 0.0, eta: -1.0, phase: "encoding" });
    if let Some(out) = stdout {
        let mut speed = 0.0f64;
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(v) = line.strip_prefix("out_time_us=") {
                let Ok(us) = v.trim().parse::<f64>() else { continue };
                let done = (us / 1e6).max(0.0);
                let frac = if total > 0.0 { (done / total).clamp(0.0, 1.0) } else { 0.0 };
                if last_emit.elapsed().as_millis() >= 200 {
                    last_emit = Instant::now();
                    let el = started.elapsed().as_secs_f64();
                    let eta = if speed > 0.01 {
                        (total - done).max(0.0) / speed
                    } else if frac > 0.02 && el > 1.0 {
                        el * (1.0 - frac) / frac
                    } else {
                        -1.0
                    };
                    emit("vedit:progress", Progress { job, frac, eta, phase: "encoding" });
                }
            } else if let Some(v) = line.strip_prefix("speed=") {
                if let Ok(x) = v.trim().trim_end_matches('x').parse::<f64>() {
                    speed = if speed > 0.0 { speed * 0.7 + x * 0.3 } else { x };
                }
            } else if line.trim() == "progress=end" {
                emit("vedit:progress", Progress { job, frac: 1.0, eta: 0.0, phase: "finishing" });
            }
        }
    }
    let status = slot.lock().as_mut().map(|ch| ch.wait());
    JOBS.lock().remove(&job);
    if let Some(t) = err_thread {
        let _ = t.join();
    }
    let cancelled = CANCELLED.lock().remove(&job) | (crate::media::epoch() != ep);
    if cancelled {
        cleanup(true);
        return Err(AppError::cancelled());
    }
    match status {
        Some(Ok(st)) if st.success() && tmp_out.is_file() => {}
        _ => {
            cleanup(true);
            let e = err_text.lock().clone();
            let msg = e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("The export engine stopped unexpectedly").trim().to_string();
            return Err(AppError::io(format!("Export failed: {msg}")));
        }
    }
    if s.sample {
        cleanup(false);
        return Ok(tmp_out.to_string_lossy().into_owned());
    }
    // Pick the name again: something may have taken it meanwhile.
    let final_path = if final_path.exists() { output_name(&s.src, ext) } else { final_path };
    if std::fs::rename(&tmp_out, &final_path).is_err() {
        let r = std::fs::copy(&tmp_out, &final_path);
        let _ = std::fs::remove_file(&tmp_out);
        if let Err(e) = r {
            let _ = std::fs::remove_file(&final_path);
            cleanup(true);
            return Err(AppError::from(e).ctx(&final_path.to_string_lossy()));
        }
    }
    cleanup(false);
    Ok(final_path.to_string_lossy().into_owned())
}

/// Colour, vignette and sharpening, applied right after the crop (picture px, like the preview).
fn fx_chain(fx: &ExportFx) -> Vec<String> {
    let mut v = Vec::new();
    if !fx.active() {
        return v;
    }
    // The picture is RGB already (graph).
    if !fx.grade.is_identity() {
        // Written next to the job by export(); ffmpeg runs in that folder.
        v.push("lut3d=file=grade.cube:interp=tetrahedral".into());
    }
    if fx.vignette > 0.0 {
        v.push(format!("vignette=angle={:.5}:eval=init", super::fx::vignette_angle(fx.vignette)));
    }
    if fx.sharpen > 0.0 {
        // Luma only (Rec.709 weights, like the preview), then back to RGB.
        v.push("scale=out_color_matrix=bt709:out_range=pc,format=yuv444p".into());
        v.push(format!("unsharp=5:5:{:.4}:5:5:0", super::fx::sharpen_amount(fx.sharpen)));
        v.push("scale=in_color_matrix=bt709:in_range=pc,format=gbrp".into());
    }
    v
}
