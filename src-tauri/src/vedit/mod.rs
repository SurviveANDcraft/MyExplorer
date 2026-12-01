//! Video editor tool: quick trims, cuts, crop, resize, rotate and annotations, exported to a
//! new file next to the original (the source is never modified).
//!
//! - `player`: playback for editing (libmpv over the stage; overlays drawn by mpv, see there).
//! - `surface`: the video window: forwards the mouse to the page, cuts holes for popups.
//! - `thumbs`: timeline filmstrip (headless libmpv, disk-cached).
//! - `export`: lossless cut or re-encode through the bundled FFmpeg.
//! - `fx`: colour adjustment and redaction boxes (mpv shader for the preview, same maths for export).
//! - `ovl`: the transparent editing layer window laid over the video.
//! - `audio`: detached sound (audio clips mixed from the source), channel mapping.

mod audio;
mod export;
mod fx;
mod mpvapi;
mod ovl;
mod player;
mod surface;
mod thumbs;

use serde::Serialize;

use crate::error::{AppError, AppResult};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| AppError::io(e.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: u32,
    pub gen: u64,
}

/// Everything the editor holds: players and their video windows, the editing layer, filmstrip
/// decoders and FFmpeg jobs (see `media::release_all`).
pub fn release_all() {
    player::close_all();
    ovl::release();
    thumbs::cancel_all();
    export::cancel_all();
    audio::release_all();
}

#[tauri::command]
pub async fn vedit_open(path: String) -> AppResult<Opened> {
    let epoch = crate::media::epoch();
    let o = player::open(path).await?;
    // The page that asked is gone (reloaded or parked meanwhile): don't leave a player behind.
    if crate::media::epoch() != epoch {
        player::close(o.id);
        return Err(AppError::cancelled());
    }
    if let Err(e) = fx::attach(o.id) {
        eprintln!("[vedit] effects unavailable: {}", e.message);
    }
    // Warm the encoder probe and tidy the thumbnail cache while the user looks at the video.
    std::thread::spawn(|| {
        let _ = export::engine();
        thumbs::trim_cache();
    });
    Ok(Opened { id: o.id, gen: o.gen })
}

/// Physical px relative to the window's client area. The surface sits under the webview.
#[tauri::command]
pub fn vedit_place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    player::place(id, x, y, w, h, visible)
}

#[tauri::command]
pub fn vedit_control(id: u32, cmd: String, value: Option<f64>) -> AppResult<()> {
    player::control(id, &cmd, value)
}

#[tauri::command]
pub fn vedit_set(id: u32, name: String, value: String) -> AppResult<()> {
    player::set_prop(id, &name, &value)
}

/// The timeline: clips as source ranges [a, b) in play order, and the clip the playhead is in.
#[tauri::command]
pub fn vedit_ranges(id: u32, ranges: Vec<[f64; 2]>, clip: usize) -> AppResult<()> {
    player::set_ranges(id, ranges.into_iter().map(|[a, b]| (a, b)).collect(), clip)
}

/// The sound: linked to the picture (clips null) or detached audio clips (source [a, b) at
/// timeline second o, gain vol), the channel mapping and balance (see audio.rs).
#[tauri::command]
pub fn vedit_audio(id: u32, src: String, clips: Option<Vec<audio::MixClip>>, total: f64, channels: String, balance: f64) -> AppResult<()> {
    let af = audio::pan(&channels, balance).map(|f| format!("lavfi=[{f}]")).unwrap_or_default();
    player::set_audio(id, src, clips, total, af)
}

/// Seek to source time `t` within timeline clip `clip`.
#[tauri::command]
pub fn vedit_goto(id: u32, clip: usize, t: f64, exact: bool) -> AppResult<()> {
    player::goto(id, clip, t, exact)
}

#[tauri::command]
pub fn vedit_close(id: u32) {
    player::close(id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn vedit_thumbs(req: u64, path: String, count: usize, height: u32, dur: f64, first: usize, last: usize, only: Option<Vec<usize>>) -> AppResult<()> {
    thumbs::request(req, path, count, height, dur, first, last, only)
}

#[tauri::command]
pub fn vedit_thumbs_cancel(req: u64) {
    thumbs::cancel(req)
}

#[tauri::command]
pub async fn vedit_engine() -> AppResult<export::Engine> {
    blocking(|| Ok(export::engine())).await
}

#[tauri::command]
pub async fn vedit_keyframes(path: String, times: Vec<f64>) -> AppResult<Vec<f64>> {
    blocking(move || export::keyframes(&path, &times)).await
}

/// Where an export would be saved (the name may still change if it gets taken meanwhile).
#[tauri::command]
pub fn vedit_output_name(path: String, lossless: bool, ext: Option<String>) -> String {
    let src_ext = std::path::Path::new(&path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ext = match ext {
        Some(e) if e == "gif" => e,
        _ if lossless && !src_ext.is_empty() => src_ext,
        _ => "mp4".into(),
    };
    export::output_name(&path, &ext).to_string_lossy().into_owned()
}

#[tauri::command]
pub async fn vedit_export(spec: export::Spec) -> AppResult<String> {
    blocking(move || export::export(spec)).await
}

#[tauri::command]
pub fn vedit_cancel(job: u64) {
    export::cancel(job)
}

/// Encode a short sample of the timeline and return its size in bytes (export estimates).
#[tauri::command]
pub async fn vedit_sample_size(spec: export::Spec) -> AppResult<u64> {
    blocking(move || export::sample_size(spec)).await
}

/// Windows' own Open dialog, filtered to videos, modal to the main window.
#[tauri::command]
pub async fn vedit_pick() -> AppResult<Option<String>> {
    crate::sta::run_dedicated(pick).await?
}

fn pick() -> AppResult<Option<String>> {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, SIGDN_FILESYSPATH};
    use windows_core::PCWSTR;
    const CANCELLED: u32 = 0x8007_04C7;
    let (vn, vs) = (crate::util::wide("Videos"), crate::util::wide("*.mp4;*.mov;*.m4v;*.mkv;*.webm;*.avi;*.wmv;*.mts;*.m2ts;*.ts;*.3gp;*.mpg;*.mpeg;*.flv;*.ogv;*.mxf"));
    let (an, asp) = (crate::util::wide("All files"), crate::util::wide("*.*"));
    let title = crate::util::wide("Choose a video to edit");
    // SAFETY: COM is initialized on this dedicated STA thread; every string outlives the dialog.
    unsafe {
        let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let filters = [
            COMDLG_FILTERSPEC { pszName: PCWSTR(vn.as_ptr()), pszSpec: PCWSTR(vs.as_ptr()) },
            COMDLG_FILTERSPEC { pszName: PCWSTR(an.as_ptr()), pszSpec: PCWSTR(asp.as_ptr()) },
        ];
        dlg.SetFileTypes(&filters)?;
        dlg.SetTitle(PCWSTR(title.as_ptr()))?;
        let opts = dlg.GetOptions()?;
        dlg.SetOptions(opts | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM)?;
        if let Err(e) = dlg.Show(crate::util::main_hwnd()) {
            if e.code().0 as u32 == CANCELLED {
                return Ok(None);
            }
            return Err(e.into());
        }
        let item = dlg.GetResult()?;
        let p = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        Ok(Some(crate::util::take_pwstr(p)))
    }
}

/// Annotation bitmaps for the video: header `x-vx` = {"id", "items": [...]}, body = RGBA pixels.
#[tauri::command]
pub fn vedit_overlays(request: tauri::ipc::Request<'_>) -> AppResult<()> {
    #[derive(serde::Deserialize)]
    struct Meta {
        id: u32,
        items: Vec<player::OverlayItem>,
    }
    let meta = request.headers().get("x-vx").and_then(|v| v.to_str().ok()).ok_or_else(|| AppError::io("Missing overlay header"))?;
    let meta: Meta = serde_json::from_str(meta).map_err(|e| AppError::io(e.to_string()))?;
    let body: &[u8] = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b,
        _ => &[],
    };
    player::set_overlays(meta.id, meta.items, body)
}

#[tauri::command]
pub fn vedit_osd(id: u32, ass: String, w: i32, h: i32) -> AppResult<()> {
    player::set_osd(id, &ass, w, h)
}

#[tauri::command]
pub fn vedit_cursor(id: u32, cursor: String) -> AppResult<()> {
    player::set_cursor(id, &cursor)
}

/// Holes (physical px, relative to the video window) where page popups must show through.
#[tauri::command]
pub fn vedit_clip(id: u32, holes: Vec<[i32; 4]>) -> AppResult<()> {
    player::clip(id, holes)
}
/// Colour, vignette, sharpening and redaction boxes for the preview (see fx.rs).
#[tauri::command]
pub async fn vedit_fx(id: u32, spec: fx::FxSpec, pos: f64) {
    // Off the UI thread: mpv may take a few ms to accept the change while it renders.
    fx::set(id, spec, pos)
}

/// Place (and show or hide) the editing layer window over the stage: client-area physical px.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn vedit_ovl(app: tauri::AppHandle, id: u32, x: i32, y: i32, w: i32, h: i32, show: bool) -> AppResult<()> {
    ovl::place(app, id, x, y, w, h, show).await
}

/// Holes [x, y, w, h] (physical px, relative to the layer) where page popups show through.
#[tauri::command]
pub fn vedit_ovl_clip(holes: Vec<[i32; 4]>) {
    ovl::clip(holes)
}

/// A click on the editing layer: bring the app to the front.
#[tauri::command]
pub fn vedit_ovl_activate() {
    ovl::activate()
}

#[tauri::command]
pub fn vedit_ovl_close(app: tauri::AppHandle) {
    ovl::close(&app)
}

/// Read-only player property (colour matrix / levels, so the export converts like the preview).
#[tauri::command]
pub fn vedit_get(id: u32, name: String) -> AppResult<Option<String>> {
    player::get_prop(id, &name)
}

/// Save the edited frame at `t` (source seconds) as `<name>.png` next to the video.
#[tauri::command]
pub async fn vedit_frame(spec: export::Spec, t: f64, name: String) -> AppResult<String> {
    blocking(move || export::frame(spec, t, name)).await
}