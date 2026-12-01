//! Delete engine on real files in scratch folders under %TEMP%.

use std::path::{Path, PathBuf};

use super::*;

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("mx-delete-test-{tag}-{}", std::process::id()));
        assert!(p.starts_with(std::env::temp_dir()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Scratch(p)
    }
    fn p(&self, rel: &str) -> PathBuf {
        self.0.join(rel.replace('/', "\\"))
    }
    fn s(&self, rel: &str) -> String {
        self.p(rel).to_string_lossy().to_string()
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(format!("\\\\?\\{}", self.0.display()));
    }
}

fn put(p: &Path, body: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

fn job(paths: &[String], parallel: usize) -> Arc<Job> {
    let tops: Vec<Top> = paths.iter().map(|p| Top { src: p.clone(), dst: String::new() }).collect();
    let strat = Strategy { parallel, disks: vec![], label: String::new(), unbuffered_from: u64::MAX };
    new_job(Mode::Delete, Origin::Undo, String::new(), tops, strat, State::Running)
}

fn del(paths: &[String], parallel: usize) -> Arc<Job> {
    let j = job(paths, parallel);
    delete::execute(&j);
    j
}

fn set_readonly(p: &Path) {
    let mut perm = std::fs::metadata(p).unwrap().permissions();
    perm.set_readonly(true);
    std::fs::set_permissions(p, perm).unwrap();
}

#[test]
fn deletes_a_deep_tree() {
    let s = Scratch::new("deep");
    let mut rel = String::from("t");
    for i in 0..60 {
        rel.push_str(&format!("/d{i}"));
        put(&s.p(&format!("{rel}/f.txt")), "x");
        put(&s.p(&format!("{rel}/g.txt")), "y");
    }
    for par in [1, 8] {
        if !s.p("t").exists() {
            let mut rel = String::from("t");
            for i in 0..60 {
                rel.push_str(&format!("/d{i}"));
                put(&s.p(&format!("{rel}/f.txt")), "x");
            }
        }
        let j = del(&[s.s("t")], par);
        assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
        assert!(!s.p("t").exists(), "tree removed (parallel {par})");
        assert!(j.inner.lock().retry.is_empty());
    }
}

#[test]
fn read_only_hidden_and_system_entries_go() {
    let s = Scratch::new("ro");
    put(&s.p("r/ro.txt"), "1");
    put(&s.p("r/sub/hidden.txt"), "2");
    put(&s.p("r/sub/sys.txt"), "3");
    put(&s.p("solo-ro.txt"), "4");
    set_readonly(&s.p("r/ro.txt"));
    set_readonly(&s.p("solo-ro.txt"));
    set_readonly(&s.p("r/sub"));
    let attr = |p: &Path, a: u32| {
        let w = crate::util::wide(&p.to_string_lossy());
        // SAFETY: null-terminated path.
        unsafe {
            windows::Win32::Storage::FileSystem::SetFileAttributesW(
                windows_core::PCWSTR(w.as_ptr()),
                windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(a),
            )
            .unwrap();
        }
    };
    attr(&s.p("r/sub/hidden.txt"), crate::util::FA_HIDDEN);
    attr(&s.p("r/sub/sys.txt"), crate::util::FA_SYSTEM | crate::util::FA_READONLY);
    let j = del(&[s.s("r"), s.s("solo-ro.txt")], 8);
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    assert!(!s.p("r").exists() && !s.p("solo-ro.txt").exists());
}

#[test]
fn locked_file_is_reported_and_kept() {
    use std::os::windows::fs::OpenOptionsExt;
    let s = Scratch::new("locked");
    put(&s.p("l/ok.txt"), "ok");
    put(&s.p("l/in/locked.txt"), "x");
    put(&s.p("l/in/ok2.txt"), "ok");
    put(&s.p("other.txt"), "o");
    let hold = std::fs::OpenOptions::new().read(true).share_mode(0).open(s.p("l/in/locked.txt")).unwrap();
    let j = del(&[s.s("l"), s.s("other.txt")], 8);
    {
        let g = j.inner.lock();
        assert_eq!(g.errors.len(), 1, "{:?}", g.errors);
        assert!(g.errors[0].path.ends_with("locked.txt"));
        assert_eq!(g.retry, vec![(s.s("l"), String::new())], "retry finishes what's left of the folder");
    }
    assert!(s.p("l/in/locked.txt").exists(), "the locked file is never reported deleted");
    assert!(!s.p("l/ok.txt").exists() && !s.p("l/in/ok2.txt").exists() && !s.p("other.txt").exists());
    // Retry once it's released: the rest goes.
    drop(hold);
    let j2 = del(&[s.s("l")], 8);
    assert!(j2.inner.lock().errors.is_empty());
    assert!(!s.p("l").exists());
}

fn mklink(args: &[&str]) -> bool {
    std::process::Command::new("cmd").arg("/c").arg("mklink").args(args).output().is_ok_and(|o| o.status.success())
}

#[test]
fn links_are_removed_not_followed() {
    let s = Scratch::new("junction");
    put(&s.p("outside/keep.txt"), "precious");
    put(&s.p("outside/deeper/keep2.txt"), "precious");
    put(&s.p("outside/file-target.txt"), "precious");
    put(&s.p("tree/a.txt"), "a");
    std::fs::create_dir_all(s.p("tree/sub")).unwrap();
    assert!(mklink(&["/J", &s.s("tree/sub/junction"), &s.s("outside")]), "junction created");
    // Symlinks need Developer Mode or admin: tested when available.
    let dsym = mklink(&["/D", &s.s("tree/dirlink"), &s.s("outside")]);
    let fsym = mklink(&[&s.s("tree/filelink.txt"), &s.s("outside/file-target.txt")]);
    eprintln!("symlinks available: dir {dsym}, file {fsym}");
    // A junction selected on its own, too.
    assert!(mklink(&["/J", &s.s("top-junction"), &s.s("outside")]));
    let j = del(&[s.s("tree"), s.s("top-junction")], 8);
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    assert!(!s.p("tree").exists() && std::fs::symlink_metadata(s.p("top-junction")).is_err());
    assert_eq!(std::fs::read_to_string(s.p("outside/keep.txt")).unwrap(), "precious");
    assert_eq!(std::fs::read_to_string(s.p("outside/deeper/keep2.txt")).unwrap(), "precious");
    assert_eq!(std::fs::read_to_string(s.p("outside/file-target.txt")).unwrap(), "precious");
}

#[test]
fn long_paths_are_deleted() {
    let s = Scratch::new("long");
    let mut rel = String::from("long");
    while rel.len() < 400 {
        rel.push_str("\\a-fairly-long-folder-name");
    }
    let deep = s.0.join(&rel);
    std::fs::create_dir_all(format!("\\\\?\\{}", deep.display())).unwrap();
    std::fs::write(format!("\\\\?\\{}\\f.txt", deep.display()), "deep").unwrap();
    let j = del(&[s.s("long")], 8);
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    assert!(!s.p("long").exists());
}

#[test]
fn cancel_stops_and_reports_truthfully() {
    let s = Scratch::new("cancel");
    let n = 4000;
    std::fs::create_dir_all(s.p("c")).unwrap();
    for i in 0..n {
        std::fs::write(s.p(&format!("c/f{i:05}.txt")), "x").unwrap();
    }
    let j = job(&[s.s("c")], 1);
    let j2 = j.clone();
    let t = std::thread::spawn(move || delete::execute(&j2));
    while j.done_files.load(Ordering::Relaxed) < 200 {
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    j.cancel.store(1, Ordering::Relaxed);
    t.join().unwrap();
    let left = std::fs::read_dir(s.p("c")).unwrap().count() as u64;
    let done = j.done_files.load(Ordering::Relaxed);
    assert!(left > 0, "stopped before the end");
    assert_eq!(left + done, n, "reported deletions match what is gone");
    let g = j.inner.lock();
    assert!(g.errors.is_empty(), "cancel is not an error");
    assert_eq!(g.retry, vec![(s.s("c"), String::new())], "what's left can be finished");
}

#[test]
fn dangerous_targets_stay_with_the_shell() {
    for p in ["C:\\", "C:", "D:\\", "C:\\Windows", "C:\\Windows\\System32", "C:\\Program Files\\x"] {
        assert!(delete::shell_only(p), "{p}");
    }
    let profile = std::env::var("USERPROFILE").unwrap();
    assert!(delete::shell_only(&profile));
    assert!(delete::shell_only(parent_of(&profile).unwrap()));
    if let Ok(od) = std::env::var("OneDrive") {
        assert!(delete::shell_only(&format!("{od}\\Documents")));
    }
    let s = Scratch::new("route");
    put(&s.p("x/y.txt"), "1");
    assert!(!delete::shell_only(&s.s("x")));
    assert!(!delete::shell_only(&s.s("x/y.txt")));
    assert!(delete::shell_only(&s.s("missing")), "unknown items keep the old path");
}

/// Recycle Bin: Windows recycles, the job knows each item's identity in the bin, and undo
/// puts it back. The test removes its own item from the bin afterwards.
#[test]
fn recycle_and_restore() {
    let s = Scratch::new("recycle");
    put(&s.p("rb/a.txt"), "a");
    put(&s.p("rb/sub/b.txt"), "b");
    put(&s.p("loose.txt"), "l");
    let tops = vec![Top { src: s.s("rb"), dst: String::new() }, Top { src: s.s("loose.txt"), dst: String::new() }];
    let j = new_job(Mode::Recycle, Origin::Undo, String::new(), tops, Strategy::default(), State::Running);
    delete::execute_recycle(&j);
    let fresh = j.inner.lock().fresh.clone();
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    assert!(!s.p("rb").exists() && !s.p("loose.txt").exists());
    assert_eq!(fresh.len(), 2, "{fresh:?}");
    eprintln!("recycled: {fresh:?}");
    for (_, r) in &fresh {
        assert!(crate::shellops::bin_record_exists(r), "the bin's record for {r} is visible to the check");
    }
    let on_sta = |f: Box<dyn FnOnce() -> crate::error::AppResult<usize> + Send>| {
        tauri::async_runtime::block_on(crate::sta::run_dedicated(f)).unwrap().unwrap()
    };
    let items = fresh.clone();
    assert_eq!(on_sta(Box::new(move || crate::shellops::restore_recycled_blocking(&items))), 2);
    assert_eq!(std::fs::read_to_string(s.p("rb/sub/b.txt")).unwrap(), "b", "restored in place");
    assert_eq!(std::fs::read_to_string(s.p("loose.txt")).unwrap(), "l");
    // No longer in the Recycle Bin. (Like Explorer's own Restore, the bin leaves the item's small
    // $I record file behind; checked against Explorer separately.)
    let it = fresh.clone();
    assert_eq!(tauri::async_runtime::block_on(crate::sta::run_dedicated(move || crate::shellops::bin_lists(&it))).unwrap(), 0);
    for (_, r) in &fresh {
        assert!(delete::entry_info(r).is_none(), "{r} left in the bin");
    }
    // Recycle again and clean the bin up.
    let tops = vec![Top { src: s.s("rb"), dst: String::new() }, Top { src: s.s("loose.txt"), dst: String::new() }];
    let j = new_job(Mode::Recycle, Origin::Undo, String::new(), tops, Strategy::default(), State::Running);
    delete::execute_recycle(&j);
    let items = j.inner.lock().fresh.clone();
    let it2 = items.clone();
    assert_eq!(on_sta(Box::new(move || crate::shellops::purge_recycled_blocking(&it2))), 2);
    for (_, r) in &items {
        assert!(delete::entry_info(r).is_none(), "{r} left in the bin");
    }
}
