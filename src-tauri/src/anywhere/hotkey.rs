//! The global hotkey: `RegisterHotKey` on a dedicated message-loop thread (a hotkey belongs
//! to the thread that registered it, so every change is posted to that thread).

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_NOREPEAT};
use windows::Win32::UI::WindowsAndMessaging::{
    GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_APP, WM_HOTKEY,
};

const ID: i32 = 0x5EA1;
const WM_CHANGE: u32 = WM_APP + 1;

pub const MOD_ALT: u32 = 1;
pub const MOD_CTRL: u32 = 2;
pub const MOD_SHIFT: u32 = 4;
pub const MOD_WIN: u32 = 8;

/// A request for the hotkey thread: the combination to hold (None = none) and where to answer.
type Req = (Option<(u32, u32)>, Sender<Result<(), u32>>);

static THREAD: AtomicU32 = AtomicU32::new(0);
static QUEUE: Mutex<Vec<Req>> = Mutex::new(Vec::new());
static ON_PRESS: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
/// The combination currently registered (mirror of the hotkey thread's state).
static HELD: Mutex<Option<(u32, u32)>> = Mutex::new(None);

pub fn held() -> Option<(u32, u32)> {
    *HELD.lock().unwrap_or_else(|e| e.into_inner())
}

fn thread_id() -> u32 {
    let t = THREAD.load(Ordering::Acquire);
    if t != 0 {
        return t;
    }
    let (tx, rx) = channel();
    let _ = std::thread::Builder::new().name("hotkey".into()).spawn(move || {
        let mut msg = MSG::default();
        // SAFETY: plain Win32 message loop owned by this thread.
        unsafe {
            // Create this thread's message queue before anyone posts to it.
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            let _ = tx.send(GetCurrentThreadId());
            let mut current: Option<(u32, u32)> = None;
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                match msg.message {
                    WM_HOTKEY if msg.wParam.0 as i32 == ID => {
                        if let Some(f) = ON_PRESS.get() {
                            f();
                        }
                    }
                    WM_CHANGE => {
                        let reqs = std::mem::take(&mut *QUEUE.lock().unwrap_or_else(|e| e.into_inner()));
                        for (want, reply) in reqs {
                            let r = apply(&mut current, want);
                            *HELD.lock().unwrap_or_else(|e| e.into_inner()) = current;
                            let _ = reply.send(r);
                        }
                    }
                    _ => {}
                }
            }
        }
    });
    let t = rx.recv().unwrap_or(0);
    // Two racing first callers would each start a thread; the loser's thread just idles.
    match THREAD.compare_exchange(0, t, Ordering::AcqRel, Ordering::Acquire) {
        Ok(_) => t,
        Err(existing) => existing,
    }
}

/// Runs on the hotkey thread. On failure the previous combination stays registered.
unsafe fn apply(current: &mut Option<(u32, u32)>, want: Option<(u32, u32)>) -> Result<(), u32> {
    if *current == want {
        return Ok(());
    }
    if current.is_some() {
        let _ = UnregisterHotKey(None, ID);
    }
    let Some((mods, vk)) = want else {
        *current = None;
        return Ok(());
    };
    match RegisterHotKey(None, ID, HOT_KEY_MODIFIERS(mods) | MOD_NOREPEAT, vk) {
        Ok(()) => {
            *current = want;
            Ok(())
        }
        Err(e) => {
            let code = crate::util::win32_code(&e);
            if let Some((m, v)) = *current {
                if RegisterHotKey(None, ID, HOT_KEY_MODIFIERS(m) | MOD_NOREPEAT, v).is_err() {
                    *current = None;
                }
            }
            Err(code)
        }
    }
}

/// Called (on the hotkey thread) every time the combination is pressed. Set once.
pub fn on_press(f: impl Fn() + Send + Sync + 'static) {
    let _ = ON_PRESS.set(Box::new(f));
}

/// Hold `want` as the global hotkey (None releases it). Err = Win32 error code.
pub fn set(want: Option<(u32, u32)>) -> Result<(), u32> {
    let tid = thread_id();
    if tid == 0 {
        return Err(0);
    }
    let (tx, rx) = channel();
    QUEUE.lock().unwrap_or_else(|e| e.into_inner()).push((want, tx));
    // SAFETY: posting to our own live thread.
    if unsafe { PostThreadMessageW(tid, WM_CHANGE, Default::default(), Default::default()) }.is_err() {
        return Err(0);
    }
    rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or(Err(0))
}

// ── chords ("Ctrl+Alt+Space", as the UI records them) ───────────────────────

/// (modifiers, virtual key) for a chord, or None if a part isn't understood.
pub fn parse(chord: &str) -> Option<(u32, u32)> {
    let parts: Vec<&str> = chord.split('+').collect();
    let (key, mods_s) = parts.split_last()?;
    let mut mods = 0;
    for m in mods_s {
        mods |= match *m {
            "Alt" => MOD_ALT,
            "Ctrl" => MOD_CTRL,
            "Shift" => MOD_SHIFT,
            "Win" => MOD_WIN,
            _ => return None,
        };
    }
    Some((mods, vk_of(key)?))
}

fn vk_of(key: &str) -> Option<u32> {
    let b = key.as_bytes();
    if b.len() == 1 && (b[0].is_ascii_uppercase() || b[0].is_ascii_digit()) {
        return Some(b[0] as u32);
    }
    if let Some(n) = key.strip_prefix('F').and_then(|n| n.parse::<u32>().ok()) {
        return (1..=24).contains(&n).then_some(0x6F + n);
    }
    Some(match key {
        "Space" => 0x20,
        "Enter" => 0x0D,
        "Tab" => 0x09,
        "Backspace" => 0x08,
        "Escape" => 0x1B,
        "Delete" => 0x2E,
        "Insert" => 0x2D,
        "Home" => 0x24,
        "End" => 0x23,
        "PageUp" => 0x21,
        "PageDown" => 0x22,
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "Pause" => 0x13,
        "ContextMenu" => 0x5D,
        "`" => 0xC0,
        "," => 0xBC,
        "." => 0xBE,
        "/" => 0xBF,
        "\\" => 0xDC,
        "-" => 0xBD,
        "=" => 0xBB,
        "[" => 0xDB,
        "]" => 0xDD,
        ";" => 0xBA,
        "'" => 0xDE,
        _ => return None,
    })
}

/// Why this chord can't be a global shortcut, or None if it can.
pub fn rejects(chord: &str) -> Option<String> {
    let Some((mods, vk)) = parse(chord) else {
        return Some("That key can't be part of a global shortcut.".into());
    };
    if mods & (MOD_CTRL | MOD_ALT | MOD_WIN) == 0 {
        return Some("Add Ctrl, Alt or the Windows key, so the shortcut never gets in the way of typing.".into());
    }
    const RESERVED: [&str; 14] = [
        "Alt+Tab", "Alt+Shift+Tab", "Ctrl+Alt+Tab", "Alt+Escape", "Ctrl+Escape", "Ctrl+Shift+Escape", "Ctrl+Alt+Delete",
        "Alt+Space", "Alt+F4", "Win+L", "Win+D", "Win+E", "Win+R", "Win+Tab",
    ];
    if RESERVED.contains(&chord) || vk == 0x7B {
        return Some("Windows keeps this shortcut for itself.".into());
    }
    // One modifier + an ordinary key: every app has shortcuts like these (Ctrl+K, Alt+F…).
    let single = mods == MOD_CTRL || mods == MOD_ALT;
    let typing = !(0x70..=0x87).contains(&vk);
    if single && typing {
        return Some(format!("{chord} would stop working in every other app. Add another modifier, like Ctrl+Alt or Ctrl+Shift."));
    }
    None
}

/// Message for a failed `RegisterHotKey`.
pub fn failure_text(chord: &str, code: u32) -> String {
    if code == 1409 {
        format!("{chord} is already taken by another app, so Windows won't give it to MyExplorer. Choose another shortcut.")
    } else {
        format!("Windows refused {chord} as a global shortcut (error {code}). Choose another shortcut.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chords() {
        assert_eq!(parse("Ctrl+Alt+Space"), Some((MOD_CTRL | MOD_ALT, 0x20)));
        assert_eq!(parse("Win+Shift+F"), Some((MOD_WIN | MOD_SHIFT, 0x46)));
        assert_eq!(parse("Ctrl+Shift+F12"), Some((MOD_CTRL | MOD_SHIFT, 0x7B)));
        assert_eq!(parse("Ctrl+Bogus"), None);
        assert_eq!(parse("Hyper+A"), None);
    }

    #[test]
    fn rejects_bad_chords() {
        assert!(rejects("Ctrl+Alt+Space").is_none());
        assert!(rejects("Ctrl+Shift+Alt+F").is_none());
        assert!(rejects("Ctrl+K").is_some());
        assert!(rejects("Shift+A").is_some());
        assert!(rejects("Alt+Space").is_some());
        assert!(rejects("Ctrl+Alt+F12").is_some());
        assert!(rejects("Ctrl+F9").is_none());
    }
}
