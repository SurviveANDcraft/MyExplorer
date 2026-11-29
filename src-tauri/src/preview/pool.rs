//! Multithreaded-apartment worker pool for WinRT work (async ops are joined in place).

use crossbeam_channel::{unbounded, Sender};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::error::{AppError, AppResult};

type Job = Box<dyn FnOnce() + Send + 'static>;

pub struct MtaPool {
    tx: Sender<Job>,
}

impl MtaPool {
    pub fn new(name: &str, threads: usize) -> Self {
        let (tx, rx) = unbounded::<Job>();
        for i in 0..threads.max(1) {
            let rx = rx.clone();
            let _ = std::thread::Builder::new().name(format!("{name}-{i}")).spawn(move || {
                // SAFETY: MTA init for this worker thread; balanced below.
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                while let Ok(job) = rx.recv() {
                    job();
                }
                if hr.is_ok() {
                    // SAFETY: balanced with the successful CoInitializeEx.
                    unsafe { CoUninitialize() };
                }
            });
        }
        Self { tx }
    }

    pub fn spawn(&self, f: impl FnOnce() + Send + 'static) {
        let _ = self.tx.send(Box::new(f));
    }

    pub async fn run<T: Send + 'static>(&self, f: impl FnOnce() -> T + Send + 'static) -> AppResult<T> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.spawn(move || {
            let _ = tx.send(f());
        });
        rx.await.map_err(|_| AppError::io("Preview worker stopped"))
    }

    #[cfg(test)]
    pub fn block<T: Send + 'static>(&self, f: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = crossbeam_channel::bounded(1);
        self.spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv().expect("worker stopped")
    }
}
