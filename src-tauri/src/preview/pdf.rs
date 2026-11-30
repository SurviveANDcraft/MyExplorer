//! Native PDF preview: Windows.Data.Pdf rasterizes pages straight to bitmaps (no browser PDF
//! viewer to spin up). `pdf_info` gives the page layout; the `pdf` URI scheme serves page images.

use std::num::NonZeroUsize;
use std::sync::{Arc, LazyLock};

use lru::LruCache;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::http::{header, Response};
use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
use windows::Graphics::Imaging::BitmapEncoder;
use windows::Storage::Streams::{DataReader, IRandomAccessStream, InMemoryRandomAccessStream};
use windows::Win32::System::WinRT::CreateRandomAccessStreamOnFile;
use windows::UI::Color;

use super::pool::MtaPool;
use crate::error::{win, AppError, AppResult};
use crate::util::*;

/// Rendering is CPU-bound and WinRT-async; keep it off the shell/thumbnail STAs.
pub static POOL: LazyLock<MtaPool> = LazyLock::new(|| MtaPool::new("pdf", 3));

struct Doc {
    stamp: (i64, u64),
    doc: PdfDocument,
}
static DOCS: LazyLock<Mutex<LruCache<String, Arc<Doc>>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(6).unwrap_or(NonZeroUsize::MIN))));

struct PageCache {
    lru: LruCache<String, Arc<Vec<u8>>>,
    bytes: usize,
}
const PAGE_BYTES: usize = 96 * 1024 * 1024;
static PAGES: LazyLock<Mutex<PageCache>> = LazyLock::new(|| Mutex::new(PageCache { lru: LruCache::unbounded(), bytes: 0 }));

fn stamp(path: &str) -> AppResult<(i64, u64)> {
    let md = std::fs::metadata(path).map_err(AppError::from)?;
    let m = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((m, md.len()))
}

fn open(path: &str) -> AppResult<Arc<Doc>> {
    let key = path.to_lowercase();
    let st = stamp(path)?;
    if let Some(d) = DOCS.lock().get(&key) {
        if d.stamp == st {
            return Ok(d.clone());
        }
    }
    if crate::fs::attributes(path).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let w = wide(path);
    // SAFETY: valid null-terminated path; read-only access (FileAccessMode::Read = 0).
    let stream: IRandomAccessStream = unsafe { CreateRandomAccessStreamOnFile(windows_core::PCWSTR(w.as_ptr()), 0) }
        .map_err(|e| win(e, "Couldn't open the PDF"))?;
    let doc = PdfDocument::LoadFromStreamAsync(&stream)
        .and_then(|op| op.join())
        .map_err(|e| AppError::unsupported(format!("Can't render this PDF: {}", e.message())))?;
    let d = Arc::new(Doc { stamp: st, doc });
    DOCS.lock().put(key, d.clone());
    Ok(d)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    /// Page sizes in CSS px at 100% (96 dpi), rotation applied.
    pub pages: Vec<[f32; 2]>,
    pub protected: bool,
}

pub fn info(path: &str) -> AppResult<PdfInfo> {
    let d = open(path)?;
    let n = d.doc.PageCount().map_err(|e| win(e, "Couldn't read the PDF"))?;
    let mut pages = Vec::with_capacity(n as usize);
    for i in 0..n {
        let s = d.doc.GetPage(i).and_then(|p| p.Size()).map_err(|e| win(e, "Couldn't read the PDF"))?;
        pages.push([s.Width, s.Height]);
    }
    Ok(PdfInfo { pages, protected: d.doc.IsPasswordProtected().unwrap_or(false) })
}

fn render(path: &str, page: u32, width: u32) -> AppResult<Vec<u8>> {
    let d = open(path)?;
    let p = d.doc.GetPage(page).map_err(|e| win(e, "No such page"))?;
    let opts = PdfPageRenderOptions::new()?;
    opts.SetDestinationWidth(width.clamp(16, 8192))?;
    opts.SetBackgroundColor(Color { A: 255, R: 255, G: 255, B: 255 })?;
    // BMP: no compression pass, so a page is ready in a few ms; it never leaves the process.
    opts.SetBitmapEncoderId(BitmapEncoder::BmpEncoderId()?)?;
    let out = InMemoryRandomAccessStream::new()?;
    p.RenderWithOptionsToStreamAsync(&out, &opts)?.join().map_err(|e| win(e, "Couldn't render the page"))?;
    let size = out.Size()? as u32;
    let reader = DataReader::CreateDataReader(&out.GetInputStreamAt(0)?)?;
    reader.LoadAsync(size)?.join()?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf)?;
    Ok(buf)
}

/// The first render in a process pays ~250 ms of engine start-up (D2D, fonts); pay it at idle
/// with a one-page document so the first real preview is instant.
pub fn warmup() {
    POOL.spawn(|| {
        let mut pdf = b"%PDF-1.4
".to_vec();
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            "<< /Length 34 >>
stream
BT /F1 12 Tf 8 30 Td (Aa) Tj ET
endstream",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        ];
        let mut offs = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offs.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj
{o}
endobj
", i + 1).as_bytes());
        }
        let xref = pdf.len();
        let mut tail = format!("xref
0 {}
0000000000 65535 f 
", objs.len() + 1);
        for o in offs {
            tail += &format!("{o:010} 00000 n 
");
        }
        tail += &format!("trailer
<< /Size {} /Root 1 0 R >>
startxref
{xref}
%%EOF
", objs.len() + 1);
        pdf.extend_from_slice(tail.as_bytes());
        let path = std::env::temp_dir().join("myexplorer-pdf-warmup.pdf");
        if std::fs::write(&path, &pdf).is_ok() {
            let p = path.to_string_lossy().into_owned();
            let _r = render(&p, 0, 64);
            #[cfg(test)]
            eprintln!("warmup: {:?}", _r.as_ref().map(|b| b.len()).map_err(|e| e.to_string()));
            DOCS.lock().pop(&p.to_lowercase());
            let _ = std::fs::remove_file(&path);
        }
    });
}

fn respond(status: u16, ctype: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, ctype)
        .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// `pdf://localhost/?path=…&page=N&w=PX&m=STAMP` → page bitmap.
pub fn page_response(uri: &str) -> Response<Vec<u8>> {
    let params = query_params(uri);
    let get = |k: &str| params.iter().find(|(a, _)| a == k).map(|(_, v)| v.as_str());
    let Some(path) = get("path").filter(|p| !p.is_empty()).map(norm_path) else {
        return respond(400, "text/plain", Vec::new());
    };
    let page: u32 = get("page").and_then(|v| v.parse().ok()).unwrap_or(0);
    // Snap widths so small resizes reuse renders instead of re-rasterizing.
    let w: u32 = get("w").and_then(|v| v.parse().ok()).unwrap_or(1024);
    let w = (w.div_ceil(64) * 64).clamp(64, 8192);
    let key = format!("{}|{page}|{w}|{}", path.to_lowercase(), get("m").unwrap_or(""));
    if let Some(b) = PAGES.lock().lru.get(&key) {
        return respond(200, "image/bmp", b.as_ref().clone());
    }
    match render(&path, page, w) {
        Ok(bmp) => {
            let bmp = Arc::new(bmp);
            let mut c = PAGES.lock();
            c.bytes += bmp.len();
            if let Some(old) = c.lru.put(key, bmp.clone()) {
                c.bytes -= old.len();
            }
            while c.bytes > PAGE_BYTES {
                match c.lru.pop_lru() {
                    Some((_, v)) => c.bytes -= v.len(),
                    None => break,
                }
            }
            drop(c);
            respond(200, "image/bmp", Arc::unwrap_or_clone(bmp))
        }
        Err(e) => respond(500, "text/plain", e.to_string().into_bytes()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore]
    fn bench() {
        let Ok(paths) = std::env::var("MX_PDF") else { return };
        super::warmup();
        std::thread::sleep(std::time::Duration::from_millis(800));
        super::POOL.block(move || {
            for path in paths.split('|') {
                let t = std::time::Instant::now();
                let i = super::info(path).unwrap();
                eprintln!("info: {} pages in {:?}", i.pages.len(), t.elapsed());
                for w in [1600, 1600] {
                    let t = std::time::Instant::now();
                    let b = super::render(path, 0, w).unwrap();
                    eprintln!("render w={w}: {} KB in {:?}", b.len() / 1024, t.elapsed());
                }
            }
        });
    }
}
