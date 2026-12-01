//! Engine behaviour on real files in a scratch folder under %TEMP%.

use std::path::{Path, PathBuf};

use super::*;

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("mx-transfer-test-{tag}-{}", std::process::id()));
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
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn put(p: &Path, body: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

/// Plan + answer conflicts + run, like the UI does.
fn go(paths: &[String], dest: &str, mode: Mode, default: Res, answers: &[(usize, Res)]) -> Arc<Job> {
    let p = plan::plan(paths, dest, mode).unwrap();
    let j = new_job(mode, Origin::Undo, dest.to_string(), p.tops, p.strategy, State::Conflicts);
    j.inner.lock().conflicts = p.conflicts;
    {
        let mut g = j.inner.lock();
        let mut map = HashMap::new();
        for c in &g.conflicts {
            map.insert(c.dest.to_lowercase(), default);
        }
        for (i, r) in answers {
            map.insert(g.conflicts[*i].dest.to_lowercase(), *r);
        }
        g.res = Resolutions { default, map };
    }
    run::execute(&j);
    j
}

#[test]
fn copies_a_tree_and_records_it() {
    let s = Scratch::new("copy");
    put(&s.p("src/a/one.txt"), "1");
    put(&s.p("src/a/sub/two.txt"), "22");
    std::fs::create_dir_all(s.p("src/a/empty")).unwrap();
    std::fs::create_dir_all(s.p("dst")).unwrap();
    let j = go(&[s.s("src/a")], &s.s("dst"), Mode::Copy, Res::Keep, &[]);
    let g = j.inner.lock();
    assert!(g.errors.is_empty(), "{:?}", g.errors);
    assert_eq!(std::fs::read_to_string(s.p("dst/a/sub/two.txt")).unwrap(), "22");
    assert!(s.p("dst/a/empty").is_dir());
    assert!(s.p("src/a/one.txt").exists());
    assert_eq!(g.fresh, vec![(s.s("src/a"), s.s("dst/a"))]);
    assert_eq!(j.done_files.load(Ordering::Relaxed), 2);
    assert_eq!(j.total_bytes.load(Ordering::Relaxed), 3);
}

#[test]
fn conflicts_are_found_up_front_and_answered() {
    let s = Scratch::new("conflict");
    put(&s.p("src/f/same.txt"), "new");
    put(&s.p("src/f/skip.txt"), "new");
    put(&s.p("src/f/keep.txt"), "new");
    put(&s.p("src/f/fresh.txt"), "new");
    put(&s.p("dst/f/same.txt"), "old");
    put(&s.p("dst/f/skip.txt"), "old");
    put(&s.p("dst/f/keep.txt"), "old");
    let p = plan::plan(&[s.s("src/f")], &s.s("dst"), Mode::Copy).unwrap();
    assert_eq!(p.conflicts.len(), 3);
    let idx = |n: &str| p.conflicts.iter().position(|c| c.name == n).unwrap();
    let answers = [(idx("same.txt"), Res::Replace), (idx("skip.txt"), Res::Skip)];
    let j = go(&[s.s("src/f")], &s.s("dst"), Mode::Copy, Res::Keep, &answers);
    assert!(j.inner.lock().errors.is_empty());
    let rd = |r: &str| std::fs::read_to_string(s.p(r)).unwrap();
    assert_eq!(rd("dst/f/same.txt"), "new");
    assert_eq!(rd("dst/f/skip.txt"), "old");
    assert_eq!(rd("dst/f/keep.txt"), "old");
    assert_eq!(rd("dst/f/keep (2).txt"), "new");
    assert_eq!(rd("dst/f/fresh.txt"), "new");
    // Undo must only remove what the job created inside the merged folder.
    let fresh: Vec<String> = j.inner.lock().fresh.iter().map(|p| p.1.clone()).collect();
    assert!(fresh.contains(&s.s("dst/f/keep (2).txt")) && fresh.contains(&s.s("dst/f/fresh.txt")));
    assert!(!fresh.contains(&s.s("dst/f")) && !fresh.contains(&s.s("dst/f/same.txt")));
}

#[test]
fn same_volume_move_is_a_rename_and_merges() {
    let s = Scratch::new("move");
    put(&s.p("src/m/a.txt"), "a");
    put(&s.p("src/m/deep/b.txt"), "b");
    put(&s.p("dst/m/deep/c.txt"), "c");
    let j = go(&[s.s("src/m")], &s.s("dst"), Mode::Move, Res::Keep, &[]);
    assert!(j.inner.lock().errors.is_empty());
    assert!(!s.p("src/m").exists());
    assert!(s.p("dst/m/a.txt").exists() && s.p("dst/m/deep/b.txt").exists() && s.p("dst/m/deep/c.txt").exists());
}

#[test]
fn cross_volume_move_copies_then_removes_sources() {
    let s = Scratch::new("xmove");
    put(&s.p("src/x/a.txt"), "a");
    put(&s.p("src/x/d/b.txt"), "b");
    std::fs::create_dir_all(s.p("dst")).unwrap();
    FORCE_COPY.with(|f| f.set(true));
    let j = go(&[s.s("src/x")], &s.s("dst"), Mode::Move, Res::Keep, &[]);
    FORCE_COPY.with(|f| f.set(false));
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    assert!(!s.p("src/x").exists(), "source folders removed");
    assert_eq!(std::fs::read_to_string(s.p("dst/x/d/b.txt")).unwrap(), "b");
}

#[test]
fn cancel_leaves_no_partial_file() {
    let s = Scratch::new("cancel");
    let big = s.p("src/d/sub/big.bin");
    std::fs::create_dir_all(s.p("src/d/sub")).unwrap();
    std::fs::create_dir_all(s.p("dst")).unwrap();
    {
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(1 << 30).unwrap(); // 1 GB (sparse-free zeros are still copied block by block)
    }
    let p = plan::plan(&[s.s("src/d")], &s.s("dst"), Mode::Copy).unwrap();
    let mut strat = p.strategy.clone();
    strat.unbuffered_from = 0; // unbuffered: slow enough to cancel midway
    let j = new_job(Mode::Copy, Origin::Undo, s.s("dst"), p.tops, strat, State::Running);
    let j2 = j.clone();
    let t = std::thread::spawn(move || run::execute(&j2));
    while j.done_bytes.load(Ordering::Relaxed) == 0 {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    j.paused.store(true, Ordering::Relaxed);
    std::thread::sleep(std::time::Duration::from_millis(100));
    let at_pause = j.done_bytes.load(Ordering::Relaxed);
    std::thread::sleep(std::time::Duration::from_millis(200));
    assert_eq!(j.done_bytes.load(Ordering::Relaxed), at_pause, "paused means no progress");
    j.cancel.store(1, Ordering::Relaxed);
    t.join().unwrap();
    assert!(!s.p("dst/d/sub/big.bin").exists(), "partial copy removed");
    assert!(!s.p("dst/d").exists(), "folders it created and left empty are removed");
    assert!(j.inner.lock().errors.is_empty(), "cancel is not an error");
}

#[test]
fn locked_file_is_reported_not_fatal() {
    use std::os::windows::fs::OpenOptionsExt;
    let s = Scratch::new("locked");
    put(&s.p("src/l/ok.txt"), "ok");
    put(&s.p("src/l/locked.txt"), "x");
    std::fs::create_dir_all(s.p("dst")).unwrap();
    let _hold = std::fs::OpenOptions::new().read(true).share_mode(0).open(s.p("src/l/locked.txt")).unwrap();
    let j = go(&[s.s("src/l")], &s.s("dst"), Mode::Copy, Res::Keep, &[]);
    let g = j.inner.lock();
    assert_eq!(g.errors.len(), 1, "{:?}", g.errors);
    assert!(g.errors[0].path.ends_with("locked.txt"));
    assert_eq!(g.retry.len(), 1);
    assert!(s.p("dst/l/ok.txt").exists());
    assert!(!s.p("dst/l/locked.txt").exists());
}

#[test]
fn long_paths_work() {
    let s = Scratch::new("long");
    let mut rel = String::from("src");
    while rel.len() < 300 {
        rel.push_str("\\a-fairly-long-folder-name");
    }
    let deep = s.0.join(&rel);
    std::fs::create_dir_all(format!("\\\\?\\{}", deep.display())).unwrap();
    std::fs::write(format!("\\\\?\\{}\\f.txt", deep.display()), "deep").unwrap();
    std::fs::create_dir_all(s.p("dst")).unwrap();
    let j = go(&[s.s("src")], &s.s("dst"), Mode::Copy, Res::Keep, &[]);
    assert!(j.inner.lock().errors.is_empty(), "{:?}", j.inner.lock().errors);
    let copied = format!("\\\\?\\{}\\dst\\{}\\f.txt", s.0.display(), rel);
    assert_eq!(std::fs::read_to_string(copied).unwrap(), "deep");
    let _ = std::fs::remove_dir_all(format!("\\\\?\\{}", s.0.display()));
}
