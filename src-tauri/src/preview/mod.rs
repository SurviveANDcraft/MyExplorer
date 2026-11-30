//! Rich previews: native PDF pages, spreadsheet grids, Office preview handlers and video.

mod pool;
pub mod mpv;
pub mod office;
pub mod pdf;
pub mod sheet;
pub mod surface;

use crate::error::AppResult;

/// Pre-start the preview engines at idle so the first preview opens instantly.
pub fn warmup() {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(2));
        pdf::warmup();
        mpv::preload();
    });
}

#[tauri::command]
pub async fn pdf_info(path: String) -> AppResult<pdf::PdfInfo> {
    pdf::POOL.run(move || pdf::info(&path)).await?
}

#[tauri::command]
pub async fn sheet_read(path: String, sheet: Option<usize>) -> AppResult<sheet::SheetData> {
    tauri::async_runtime::spawn_blocking(move || sheet::read(&path, sheet))
        .await
        .map_err(|e| crate::error::AppError::io(e.to_string()))?
}

// ── video ───────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn video_open(path: String, volume: f64, muted: bool, paused: bool) -> AppResult<mpv::Opened> {
    mpv::open(path, volume, muted, paused).await
}

/// Rect in physical px relative to the window's client area.
#[tauri::command]
pub fn video_place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    mpv::place(id, x, y, w, h, visible)
}

#[tauri::command]
pub fn video_control(id: u32, cmd: String, value: Option<f64>) -> AppResult<()> {
    mpv::control(id, &cmd, value)
}

#[tauri::command]
pub fn video_close(id: u32) {
    mpv::close(id)
}

#[tauri::command]
pub fn video_info(id: u32) -> AppResult<std::collections::HashMap<String, String>> {
    mpv::info(id)
}

// ── documents via system preview handlers ───────────────────────────────────

#[tauri::command]
pub async fn office_open(path: String, bg: u32, fg: u32) -> AppResult<office::Opened> {
    office::open(path, bg, fg).await
}

#[tauri::command]
pub fn office_place(id: u32, x: i32, y: i32, w: i32, h: i32, visible: bool) -> AppResult<()> {
    office::place(id, x, y, w, h, visible)
}

#[tauri::command]
pub fn office_close(id: u32) {
    office::close(id)
}
