//! "Search from anywhere": a global hotkey opens a floating search box over any app, backed by
//! the same index as the app. On by default (the UI switches it on once, see
//! src/anywhere/enable.ts); when on, the process can stay resident in the
//! notification area and start with Windows so the hotkey always works.

mod hotkey;
mod popup;
mod resident;
mod startup;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WindowEvent};

use crate::error::AppResult;
use crate::launch::LaunchReq;
pub use resident::{is_parked, show_main, MainBoot};

/// What the user chose (mirrors the UI settings `anywhere*`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub enabled: bool,
    pub hotkey: String,
    /// Keep running in the notification area when the window is closed.
    pub tray: bool,
    /// Start (into the tray) when the user signs in. Needs `tray`.
    pub startup: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub config: Config,
    /// The hotkey is registered and working.
    pub registered: bool,
    /// Why the hotkey isn't working, in words for the user.
    pub error: Option<String>,
    /// Our Run entry is in place.
    pub startup_on: bool,
    /// Turned off in Windows' Startup apps page.
    pub startup_blocked: bool,
    pub dev_build: bool,
}

struct State {
    config: Config,
    registered: bool,
    error: Option<String>,
}

static STATE: Mutex<State> = Mutex::new(State { config: default_config(), registered: false, error: None });

const fn default_config() -> Config {
    Config { enabled: false, hotkey: String::new(), tray: false, startup: false }
}

/// Process launched by the Run entry (sign-in), not by the user.
pub fn background_launch(argv: &[String]) -> bool {
    argv.iter().skip(1).any(|a| a == startup::ARG)
}

/// Feature settings as last saved by the UI.
fn saved_config() -> Config {
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase", default)]
    struct Saved {
        anywhere: bool,
        anywhere_key: String,
        anywhere_tray: Option<bool>,
        anywhere_startup: Option<bool>,
    }
    let s: Saved = crate::predict::load_settings()
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default();
    Config { enabled: s.anywhere, hotkey: s.anywhere_key, tray: s.anywhere_tray.unwrap_or(true), startup: s.anywhere_startup.unwrap_or(true) }
}

/// Before the Tauri app is built. A sign-in launch with the feature off (stale Run entry)
/// cleans up and exits; returns false then.
pub fn pre_start(argv: &[String]) -> bool {
    if !background_launch(argv) {
        return true;
    }
    let c = saved_config();
    if !(c.enabled && c.tray) {
        let _ = startup::set(false);
        return false;
    }
    resident::start_parked();
    true
}

/// In `setup`: wire the windows and apply the saved settings.
pub fn init(app: &AppHandle) {
    {
        let app2 = app.clone();
        hotkey::on_press(move || {
            let app3 = app2.clone();
            let t = std::time::Instant::now();
            let _ = app2.run_on_main_thread(move || {
                if cfg!(debug_assertions) {
                    eprintln!("[anywhere] hotkey → main thread {:.1} ms", t.elapsed().as_secs_f64() * 1000.0);
                }
                popup::toggle(&app3);
            });
        });
    }
    if let Some(main) = app.get_webview_window("main") {
        let app2 = app.clone();
        main.on_window_event(move |e| match e {
            WindowEvent::CloseRequested { api, .. } => {
                if resident::on_close_requested(&app2) {
                    api.prevent_close();
                }
            }
            // Not resident: the main window closing ends the app, even with the search box alive.
            WindowEvent::Destroyed => app2.exit(0),
            _ => {}
        });
    }
    let config = saved_config();
    if !config.enabled {
        return;
    }
    let app2 = app.clone();
    let parked = resident::is_parked();
    std::thread::spawn(move || {
        // Let the main window paint first; a sign-in start has nothing to wait for.
        if !parked {
            std::thread::sleep(std::time::Duration::from_millis(1500));
        }
        let _ = apply(&app2, config);
    });
}

/// Apply a configuration: hotkey, search window, tray icon, Run entry. Off the main thread.
pub fn apply(app: &AppHandle, mut c: Config) -> Status {
    if !c.tray {
        c.startup = false;
    }
    let mut error = None;
    let mut registered = false;
    if c.enabled {
        popup::ensure(app);
        let previous = STATE.lock().config.hotkey.clone();
        if c.hotkey.is_empty() {
            let _ = hotkey::set(None);
        } else if let Some(why) = hotkey::rejects(&c.hotkey) {
            error = Some(why);
        } else if let Some(k) = hotkey::parse(&c.hotkey) {
            match hotkey::set(Some(k)) {
                Ok(()) => registered = true,
                Err(code) => error = Some(hotkey::failure_text(&c.hotkey, code)),
            }
        }
        // Refused: the previous shortcut (if any) is still the one that works.
        if error.is_some() {
            registered = hotkey::held().is_some() && hotkey::held() == hotkey::parse(&previous);
            if !registered {
                let _ = hotkey::set(None);
            }
            if !previous.is_empty() {
                c.hotkey = previous;
            }
        }
    } else {
        let _ = hotkey::set(None);
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || popup::destroy(&app2));
    }
    resident::set_resident(c.enabled && c.tray);
    {
        let app2 = app.clone();
        let (on, key) = (c.enabled && c.tray, c.hotkey.clone());
        let _ = app.run_on_main_thread(move || resident::set_tray(&app2, on, &key));
    }
    if let Err(e) = startup::set(c.enabled && c.startup) {
        error.get_or_insert(e.message);
    }
    let mut st = STATE.lock();
    st.config = c;
    st.registered = registered;
    st.error = error;
    status_of(&st)
}

fn status_of(st: &State) -> Status {
    Status {
        config: st.config.clone(),
        registered: st.registered,
        error: st.error.clone(),
        startup_on: startup::is_on(),
        startup_blocked: startup::is_on() && startup::disabled_by_windows(),
        dev_build: cfg!(debug_assertions),
    }
}

// ── commands ────────────────────────────────────────────────────────────────

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| crate::error::AppError::io(format!("Worker failed: {e}")))
}

#[tauri::command]
pub async fn anywhere_status() -> AppResult<Status> {
    blocking(|| status_of(&STATE.lock())).await
}

#[tauri::command]
pub async fn anywhere_apply(app: AppHandle, config: Config) -> AppResult<Status> {
    blocking(move || apply(&app, config)).await
}

/// Release the hotkey while the user records a new one (so pressing it reaches the recorder).
#[tauri::command]
pub async fn anywhere_pause(paused: bool) -> AppResult<()> {
    blocking(move || {
        let st = STATE.lock();
        if st.registered {
            let _ = hotkey::set(if paused { None } else { hotkey::parse(&st.config.hotkey) });
        }
    })
    .await
}

#[tauri::command]
pub fn anywhere_hide(app: AppHandle) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || popup::hide(&app2));
}

/// From the search box: open `path` in the main window (selecting `select` inside it).
#[tauri::command]
pub fn anywhere_reveal(app: AppHandle, path: String, select: Option<String>) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        resident::show_main(&app2, Some(LaunchReq { path: Some(path), select }));
        popup::hide(&app2);
    });
}

#[tauri::command]
pub fn main_boot(app: AppHandle) -> MainBoot {
    resident::main_boot(&app)
}
