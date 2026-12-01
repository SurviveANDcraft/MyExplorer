//! Lifetime of native media: video surfaces, libmpv players, the editing layer window and the
//! FFmpeg helpers. The page asks for them, but the Rust side owns them: a page can disappear
//! without closing what it opened (closed to the tray, reloaded, crashed), and a native video
//! window left behind keeps showing its last frame over whatever the page draws next.
//!
//! So every moment after which no page can own anything releases everything here: the main page
//! starting to load (any reload or navigation), the main window closing or parking, and the app
//! exiting. Work that finishes after such a moment (an open still in flight) checks `epoch` and
//! undoes itself. FFmpeg children also live in a kill-on-close job object, so they end with the
//! app even if it is killed.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

use tauri::{AppHandle, Manager, WindowEvent};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

static EPOCH: AtomicU64 = AtomicU64::new(0);

/// Changes every time everything is released; work started under an older epoch is orphaned.
pub fn epoch() -> u64 {
    EPOCH.load(Ordering::SeqCst)
}

/// Hide and release every native media resource: video windows disappear at once, audio stops,
/// decoders and GPU surfaces are torn down (on their own threads), FFmpeg helpers are killed and
/// the editing layer window is hidden (it holds no video; see `vedit::ovl::release`). Never
/// waits on mpv, so it is safe on the UI thread.
pub fn release_all() {
    EPOCH.fetch_add(1, Ordering::SeqCst);
    crate::vedit::release_all();
    crate::preview::mpv::release_all();
}

/// Release everything when the main window closes (quitting, or parking in the tray).
pub fn watch_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        main.on_window_event(|e| {
            if let WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed = e {
                release_all();
            }
        });
    }
}

/// A job object whose processes die when it is terminated or when the app ends (its handle is
/// only closed by the process exiting, however that happens).
pub struct KillJob(isize);

impl KillJob {
    fn new() -> Option<KillJob> {
        // SAFETY: creating an unnamed job object and setting its limits; the handle is owned here.
        unsafe {
            let h = CreateJobObjectW(None, None).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .is_err()
            {
                let _ = CloseHandle(h);
                return None;
            }
            Some(KillJob(h.0 as isize))
        }
    }

    /// Put a freshly spawned child in the job.
    pub fn adopt(&self, child: &std::process::Child) {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: both handles are valid; a failure only means the child isn't tracked.
        unsafe {
            let _ = AssignProcessToJobObject(HANDLE(self.0 as *mut _), HANDLE(child.as_raw_handle()));
        }
    }

    /// Kill every process in the job (the job stays usable).
    pub fn kill_all(&self) {
        // SAFETY: valid job handle.
        unsafe {
            let _ = TerminateJobObject(HANDLE(self.0 as *mut _), 1);
        }
    }
}

/// FFmpeg processes of the video editor (export, sample sizes, keyframes, frames, encoder probe).
pub static FFMPEG: LazyLock<Option<KillJob>> = LazyLock::new(KillJob::new);
/// Helper processes that should simply never outlive the app (the Office converter).
pub static HELPERS: LazyLock<Option<KillJob>> = LazyLock::new(KillJob::new);
