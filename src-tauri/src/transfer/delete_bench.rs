//! Deleting: Windows' shell (IFileOperation) vs the engine, on scratch trees under %TEMP%.
//! Recycle Bin runs remove exactly the items they recycled from the bin afterwards.
//! Run: cargo test --release bench_delete -- --ignored --nocapture --test-threads=1
//! Optional env: MX_BENCH_ONLY=tree|flat|mixed, MX_BENCH_REPS=3, MX_BENCH_KIND=perm|recycle|all.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::*;

fn rng(seed: &mut u64) -> u64 {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 7;
    *seed ^= *seed << 17;
    *seed
}

fn write_file(p: &Path, size: usize, block: &[u8]) {
    let mut f = std::fs::File::create(p).unwrap();
    let mut left = size;
    while left > 0 {
        let n = left.min(block.len());
        f.write_all(&block[..n]).unwrap();
        left -= n;
    }
}

/// (a) ~20 000 small files in 200 folders, two levels deep.
fn make_tree(dir: &Path, block: &[u8]) -> Vec<String> {
    let mut s = 0x9E37_79B9_7F4A_7C15u64;
    for a in 0..20 {
        for b in 0..10 {
            let sub = dir.join(format!("a{a:02}")).join(format!("b{b:02}"));
            std::fs::create_dir_all(&sub).unwrap();
            for i in 0..100 {
                write_file(&sub.join(format!("f{i:03}.txt")), 100 + (rng(&mut s) % 4000) as usize, block);
            }
        }
    }
    vec![dir.to_string_lossy().to_string()]
}

/// (b) 5 000 files in one folder, each selected individually.
fn make_flat(dir: &Path, block: &[u8]) -> Vec<String> {
    let mut s = 0x1234_5678u64;
    std::fs::create_dir_all(dir).unwrap();
    (0..5000)
        .map(|i| {
            let p = dir.join(format!("item{i:04}.dat"));
            write_file(&p, 100 + (rng(&mut s) % 4000) as usize, block);
            p.to_string_lossy().to_string()
        })
        .collect()
}

/// (c) mixed tree: 2 000 small files, 40 × 1 MB, 6 × 40 MB (~280 MB).
fn make_mixed(dir: &Path, block: &[u8]) -> Vec<String> {
    let mut s = 0xC0FFEEu64;
    for d in 0..20 {
        let sub = dir.join(format!("m{d:02}"));
        std::fs::create_dir_all(&sub).unwrap();
        for i in 0..100 {
            write_file(&sub.join(format!("s{i:03}.txt")), 200 + (rng(&mut s) % 30_000) as usize, block);
        }
        for i in 0..2 {
            write_file(&sub.join(format!("p{i}.jpg")), 1 << 20, block);
        }
    }
    for i in 0..6 {
        write_file(&dir.join(format!("video{i}.mp4")), 40 << 20, block);
    }
    vec![dir.to_string_lossy().to_string()]
}

fn on_sta<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tauri::async_runtime::block_on(crate::sta::run_dedicated(f)).unwrap()
}

/// Returns (total s, s until the shell started on the first item).
fn shell(paths: &[String], flags: u32, purge: bool) -> (f64, f64) {
    let p = paths.to_vec();
    let t = Instant::now();
    let r = on_sta(move || crate::shellops::shell_delete_blocking(&p, flags, None)).unwrap();
    let el = t.elapsed().as_secs_f64();
    let prep = r.first_item.map(|f| f.duration_since(t).as_secs_f64()).unwrap_or(0.0);
    if !r.failed.is_empty() {
        eprintln!("   SHELL FAILURES ({}): {:?}", r.failed.len(), &r.failed[..r.failed.len().min(3)]);
    }
    if purge {
        if r.recycled.len() != r.deleted {
            eprintln!("   note: {} deleted, {} with a Recycle Bin identity", r.deleted, r.recycled.len());
        }
        let items = r.recycled.clone();
        let n = on_sta(move || crate::shellops::purge_recycled_blocking(&items)).unwrap();
        assert_eq!(n, r.recycled.len(), "bench items removed from the Recycle Bin");
    }
    (el, prep)
}

/// Recycle in sequential batches (is the shell's per-operation preparation worse than linear?).
fn shell_chunked(paths: &[String], flags: u32, size: usize) -> f64 {
    let t = Instant::now();
    let mut all = Vec::new();
    for c in paths.chunks(size) {
        let c = c.to_vec();
        let r = on_sta(move || crate::shellops::shell_delete_blocking(&c, flags, None)).unwrap();
        assert!(r.failed.is_empty());
        all.extend(r.recycled);
    }
    let el = t.elapsed().as_secs_f64();
    on_sta(move || crate::shellops::purge_recycled_blocking(&all)).unwrap();
    el
}

/// Does the Recycle Bin keep its records straight when many items are restored / removed?
#[test]
#[ignore]
fn bin_bookkeeping_at_scale() {
    let n: usize = std::env::var("MX_BIN_N").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
    let root = std::env::temp_dir().join(format!("mx-delbench-bin-{}", std::process::id()));
    let block = vec![7u8; 4096];
    let paths = make_flat(&root, &block)[..n].to_vec();
    let orphans = |items: &[(String, String)]| items.iter().filter(|(_, r)| crate::shellops::bin_record_exists(r)).count();
    let p = paths.clone();
    let r = on_sta(move || crate::shellops::shell_delete_blocking(&p, crate::shellops::DELETE_RECYCLE | 0x4, None)).unwrap();
    eprintln!("recycled {} (identified {})", r.deleted, r.recycled.len());
    let items = r.recycled.clone();
    let t = Instant::now();
    let back = on_sta(move || crate::shellops::restore_recycled_blocking(&items)).unwrap();
    eprintln!("restored {back} in {:.2} s; $I records left right after: {}", t.elapsed().as_secs_f64(), orphans(&r.recycled));
    std::thread::sleep(std::time::Duration::from_secs(5));
    eprintln!("…after 5 s: {}", orphans(&r.recycled));
    let p = paths.clone();
    let r = on_sta(move || crate::shellops::shell_delete_blocking(&p, crate::shellops::DELETE_RECYCLE | 0x4, None)).unwrap();
    let items = r.recycled.clone();
    let gone = on_sta(move || crate::shellops::purge_recycled_blocking(&items)).unwrap();
    eprintln!("purged {gone}; $I records left right after: {}", orphans(&r.recycled));
    std::thread::sleep(std::time::Duration::from_secs(5));
    eprintln!("…after 5 s: {}", orphans(&r.recycled));
    let _ = std::fs::remove_dir_all(&root);
}

/// Cleanup after an interrupted bench: MX_PURGE_LIST = file of Recycle Bin paths ($R…) to remove.
#[test]
#[ignore]
fn purge_listed_from_recycle_bin() {
    let list = std::fs::read_to_string(std::env::var("MX_PURGE_LIST").unwrap()).unwrap();
    let items: Vec<(String, String)> =
        list.lines().map(|l| l.trim().trim_start_matches('\u{feff}')).filter(|l| l.contains("\\$Recycle.Bin\\")).map(|l| (String::new(), l.to_string())).collect();
    let n = items.len();
    let done = on_sta(move || crate::shellops::purge_recycled_blocking(&items)).unwrap();
    eprintln!("purged {done} of {n}");
    assert_eq!(done, n);
}

/// Several shell operations at once, each with a share of the items.
fn shell_split(paths: &[String], flags: u32, parts: usize) -> f64 {
    let chunk = paths.len().div_ceil(parts);
    let t = Instant::now();
    let hs: Vec<_> = paths
        .chunks(chunk)
        .map(|c| {
            let c = c.to_vec();
            std::thread::spawn(move || on_sta(move || crate::shellops::shell_delete_blocking(&c, flags, None)).unwrap())
        })
        .collect();
    let rs: Vec<_> = hs.into_iter().map(|h| h.join().unwrap()).collect();
    let el = t.elapsed().as_secs_f64();
    for r in rs {
        assert!(r.failed.is_empty());
        let items = r.recycled.clone();
        on_sta(move || crate::shellops::purge_recycled_blocking(&items)).unwrap();
    }
    el
}

fn engine(paths: &[String], parallel: usize, classic: bool) -> f64 {
    let tops: Vec<Top> = paths.iter().map(|p| Top { src: p.clone(), dst: String::new() }).collect();
    let strat = Strategy { parallel, disks: vec![], label: String::new(), unbuffered_from: u64::MAX };
    let j = new_job(Mode::Delete, Origin::Undo, String::new(), tops, strat, State::Running);
    delete::FORCE_CLASSIC.store(classic, Ordering::Relaxed);
    let t = Instant::now();
    delete::execute(&j);
    let el = t.elapsed().as_secs_f64();
    delete::FORCE_CLASSIC.store(false, Ordering::Relaxed);
    let g = j.inner.lock();
    assert!(g.errors.is_empty(), "errors: {:?}", &g.errors[..g.errors.len().min(3)]);
    el
}

#[test]
#[ignore]
fn bench_delete() {
    let root: PathBuf = std::env::temp_dir().join(format!("mx-delbench-{}", std::process::id()));
    assert!(root.starts_with(std::env::temp_dir()));
    let only = std::env::var("MX_BENCH_ONLY").unwrap_or_default();
    let kind = std::env::var("MX_BENCH_KIND").unwrap_or_else(|_| "all".into());
    let reps: usize = std::env::var("MX_BENCH_REPS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
    let mut seed = 42u64;
    let block: Vec<u8> = (0..(1 << 20)).map(|_| rng(&mut seed) as u8).collect();
    type Maker = fn(&Path, &[u8]) -> Vec<String>;
    let sets: Vec<(&str, Maker)> = vec![("tree", make_tree), ("flat", make_flat), ("mixed", make_mixed)];
    eprintln!("drive: {:?}", drives::info(&root.to_string_lossy()));
    let silent = 0x0004u32;
    let noerr = 0x0400u32;
    let recycle = crate::shellops::DELETE_RECYCLE;
    let nocfm = 0x0010u32; // FOF_NOCONFIRMATION: the bench can't click the confirmation
    for (name, make) in sets {
        if !only.is_empty() && only != name {
            continue;
        }
        let mut configs: Vec<String> = Vec::new();
        if kind != "recycle" {
            configs.extend(["perm shell (today)", "perm engine x1", "perm engine x4", "perm engine x8", "perm engine x16", "perm engine x8 classic"].map(String::from));
        }
        if kind != "perm" {
            configs.extend(["recycle shell (today)", "recycle +silent", "recycle +silent+noerrorui"].map(String::from));
            if name == "flat" {
                configs.push("recycle silent x4 ops".into());
                configs.push("recycle silent batches of 250".into());
            }
        }
        let mut row: Vec<(String, f64)> = Vec::new();
        for rep in 0..reps {
            for label in &configs {
                let src = root.join(format!("{name}-{rep}"));
                assert!(src.starts_with(std::env::temp_dir()));
                let paths = make(&src, &block);
                let (t, prep) = match label.as_str() {
                    "perm shell (today)" => shell(&paths, nocfm, false),
                    "recycle shell (today)" => shell(&paths, recycle, true),
                    "recycle +silent" => shell(&paths, recycle | silent, true),
                    "recycle +silent+noerrorui" => shell(&paths, recycle | silent | noerr, true),
                    "recycle silent x4 ops" => (shell_split(&paths, recycle | silent, 4), 0.0),
                    "recycle silent batches of 250" => (shell_chunked(&paths, recycle | silent, 250), 0.0),
                    l => {
                        let par: usize = l.split(" x").nth(1).and_then(|v| v.split(' ').next()).and_then(|v| v.parse().ok()).unwrap();
                        (engine(&paths, par, l.ends_with("classic")), 0.0)
                    }
                };
                for p in &paths {
                    assert!(std::fs::symlink_metadata(p).is_err(), "{p} still exists after {label}");
                }
                let _ = std::fs::remove_dir_all(&src);
                if prep > 0.0 {
                    eprintln!("{name:6} rep{rep} {label:28} {t:8.2} s   (preparing {prep:.2} s)");
                } else {
                    eprintln!("{name:6} rep{rep} {label:28} {t:8.2} s");
                }
                row.push((label.clone(), t));
            }
        }
        eprintln!("── {name}: best / median of {reps}");
        for label in &configs {
            let mut v: Vec<f64> = row.iter().filter(|(l, _)| l == label).map(|(_, t)| *t).collect();
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            eprintln!("   {label:28} {:8.2} s {:8.2} s", v[0], v[v.len() / 2]);
        }
    }
    let _ = std::fs::remove_dir_all(&root);
}
