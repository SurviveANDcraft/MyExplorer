//! Word and PowerPoint documents: Office itself prints them to PDF (automation, hidden), the PDF is
//! cached, and the native PDF viewer shows it, so pages look exactly as in Office. A conversion
//! runs once per file version; every later preview opens instantly from the cache.
//!
//! One long-lived PowerShell worker drives Office over COM (it keeps Office warm between documents
//! and lets go of it after idling). Jobs run one at a time; duplicate requests share a job.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use crossbeam_channel::{unbounded, Receiver, Sender};
use parking_lot::Mutex;

use crate::error::{AppError, AppResult};
use crate::util::*;

const SCRIPT: &str = include_str!("office-worker.ps1");
const PPT: &[&str] = &["ppt", "pptx", "pptm", "pps", "ppsx", "pot", "potx", "potm", "odp"];
const WORD: &[&str] = &["doc", "docx", "docm", "dot", "dotx", "dotm", "odt", "rtf"];
/// A conversion that takes longer is abandoned (a dialog Office couldn't show, a huge file).
const TIMEOUT: Duration = Duration::from_secs(90);
const CACHE_BYTES: u64 = 512 << 20;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type Reply = tokio::sync::oneshot::Sender<Result<String, String>>;
struct Job {
    kind: &'static str,
    input: String,
    out: PathBuf,
    key: String,
}

static JOBS: LazyLock<Sender<Job>> = LazyLock::new(|| {
    let (tx, rx) = unbounded();
    std::thread::Builder::new()
        .name("office-pdf".into())
        .spawn(move || run(rx))
        .expect("office worker thread");
    tx
});
/// Requests waiting on a conversion, by cache key.
static WAITING: LazyLock<Mutex<HashMap<String, Vec<Reply>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Files Office already failed on (this version of them): don't make the user wait again.
static FAILED: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn cache_dir() -> PathBuf {
    let d = data_dir().join("preview-cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// The cached PDF for `path`, converting it first if needed.
pub async fn pdf(path: String) -> AppResult<String> {
    let ext = ext_of(file_name(&path));
    let kind = if PPT.contains(&ext.as_str()) {
        "ppt"
    } else if WORD.contains(&ext.as_str()) {
        "doc"
    } else {
        return Err(AppError::unsupported("Not an Office document"));
    };
    let attrs = crate::fs::attributes(&path).ok_or_else(|| AppError::not_found("File not found"))?;
    if is_cloud_attrs(attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let meta = std::fs::metadata(&path).map_err(|e| AppError::io(e.to_string()))?;
    let mut h = DefaultHasher::new();
    path.to_lowercase().hash(&mut h);
    meta.len().hash(&mut h);
    meta.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).map(|d| d.as_millis()).hash(&mut h);
    let key = format!("{:016x}", h.finish());
    let out = cache_dir().join(format!("{key}.pdf"));
    if out.is_file() {
        // Touch so pruning keeps recently viewed documents.
        let _ = std::fs::File::options().append(true).open(&out).and_then(|f| f.set_modified(SystemTime::now()));
        return Ok(out.to_string_lossy().into_owned());
    }
    if let Some(e) = FAILED.lock().get(&key) {
        return Err(AppError::unsupported(e.clone()));
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let first = {
        let mut w = WAITING.lock();
        let list = w.entry(key.clone()).or_default();
        list.push(tx);
        list.len() == 1
    };
    if first {
        let _ = JOBS.send(Job { kind, input: path, out, key });
    }
    match rx.await {
        Ok(Ok(p)) => Ok(p),
        Ok(Err(e)) => Err(AppError::unsupported(e)),
        Err(_) => Err(AppError::io("Preview worker stopped")),
    }
}

struct Worker {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
}

impl Worker {
    fn spawn() -> Result<Worker, String> {
        let script = cache_dir().join("office-worker.ps1");
        // Rewritten each start so an app update ships its script.
        std::fs::write(&script, SCRIPT).map_err(|e| e.to_string())?;
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Couldn't start the Office converter: {e}"))?;
        // Ends with the app, however the app ends.
        if let Some(job) = crate::media::HELPERS.as_ref() {
            job.adopt(&child);
        }
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let (tx, lines) = unbounded();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(l) = line else { break };
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
        Ok(Worker { child, stdin, lines })
    }

    fn convert(&mut self, job: &Job, tmp: &Path) -> Result<(), String> {
        writeln!(self.stdin, "{}\t{}\t{}", job.kind, job.input, tmp.display()).map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())?;
        match self.lines.recv_timeout(TIMEOUT) {
            Ok(l) if l.trim() == "OK" => Ok(()),
            Ok(l) => Err(l.trim().trim_start_matches("ERR").trim().to_string()),
            Err(_) => Err("Office took too long to open this document".into()),
        }
    }
}

fn run(rx: Receiver<Job>) {
    let mut worker: Option<Worker> = None;
    for job in rx {
        let tmp = job.out.with_extension(format!("{}.tmp.pdf", std::process::id()));
        let result = (|| {
            if worker.as_mut().is_none_or(|w| w.child.try_wait().ok().flatten().is_some()) {
                worker = Some(Worker::spawn()?);
            }
            let r = worker.as_mut().unwrap().convert(&job, &tmp);
            // A stuck converter is replaced for the next job.
            if r.as_ref().is_err_and(|e| e.contains("too long")) {
                if let Some(mut w) = worker.take() {
                    let _ = w.child.kill();
                }
            }
            r?;
            std::fs::rename(&tmp, &job.out).map_err(|e| e.to_string())?;
            Ok::<_, String>(job.out.to_string_lossy().into_owned())
        })();
        let _ = std::fs::remove_file(&tmp);
        let result = result.map_err(|e| friendly(&e));
        match &result {
            Err(e) => {
                FAILED.lock().insert(job.key.clone(), e.clone());
            }
            Ok(_) => prune(&job.out),
        }
        for tx in WAITING.lock().remove(&job.key).unwrap_or_default() {
            let _ = tx.send(result.clone());
        }
    }
}

fn friendly(e: &str) -> String {
    let l = e.to_lowercase();
    if l.contains("password") {
        "Password-protected document".into()
    } else if l.contains("80040154") || l.contains("class not registered") || l.contains("activex") {
        "Microsoft Office isn't installed".into()
    } else {
        format!("Office couldn't open this document ({e})")
    }
}

/// Keep the cache under its budget, dropping the least recently viewed PDFs.
fn prune(keep: &Path) {
    let Ok(rd) = std::fs::read_dir(cache_dir()) else { return };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "pdf"))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort();
    for (_, len, p) in files {
        if total <= CACHE_BYTES {
            break;
        }
        if p != keep && std::fs::remove_file(&p).is_ok() {
            total -= len;
        }
    }
}
