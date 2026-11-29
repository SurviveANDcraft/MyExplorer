//! "Recent changes": files the user created or edited lately, newest first.
//!
//! Straight from the live index (modified times are kept current by the watchers), with the
//! machine's own churn filtered out: app data, caches, temp, dot-folders, build output of
//! real projects, lock/partial/log files. What's left is the user's own work.

use std::collections::{BinaryHeap, HashMap};

use rayon::prelude::*;

use super::rank;
use super::store::{Index, F_DELETED, NONE};
use crate::util::*;

/// Folder names that are build output only when their parent is a project (has a marker file).
const BUILD_DIRS: &[&[u8]] = &[b"target", b"dist", b"build", b"out", b"obj", b"bin", b".output", b"coverage"];
const PROJECT_MARKERS: &[&[u8]] = &[
    b"cargo.toml",
    b"package.json",
    b"pyproject.toml",
    b"go.mod",
    b"pom.xml",
    b"build.gradle",
    b"cmakelists.txt",
    b"makefile",
];
/// Top-level folders on a drive that only the system and installers write to.
const SYSTEM_ROOTS: &[&[u8]] = &[b"windows", b"program files", b"program files (x86)", b"programdata", b"recovery", b"perflogs", b"msocache", b"$recycle.bin"];
/// Extensions that are never the user's work (locks, partial downloads, logs, journals).
const NOISE_EXTS: &[&[u8]] = &[
    b"tmp", b"temp", b"log", b"etl", b"lock", b"lck", b"crdownload", b"part", b"partial", b"download", b"opdownload",
    b"db-journal", b"db-wal", b"db-shm", b"ldb", b"pf", b"dmp", b"swp", b"swo", b"bak", b"cache", b"pyc",
];
const NOISE_NAMES: &[&[u8]] = &[b"desktop.ini", b"thumbs.db", b".ds_store", b"ntuser.dat"];

#[derive(Clone, Copy, Default)]
struct Anc {
    ok: bool,
}

fn is_project(ix: &Index, dir: u32) -> bool {
    ix.children(dir).any(|c| {
        let n = ix.lower(c);
        PROJECT_MARKERS.contains(&n) || n.ends_with(b".csproj") || n.ends_with(b".sln") || n.ends_with(b".vcxproj")
    })
}

/// Walks `dir`'s ancestors once: false if anything up the chain is deleted or noise.
fn ancestors_ok(ix: &Index, dir: u32) -> bool {
    let mut cur = dir;
    let mut depth = 0;
    while cur != NONE && depth < 512 {
        let u = cur as usize;
        if ix.flags[u] & F_DELETED != 0 {
            return false;
        }
        let par = ix.parent[u];
        if par == NONE {
            return true; // drive root
        }
        let name = ix.lower(cur);
        let fl = ix.flags[u];
        if fl & (F_HIDDEN | F_SYSTEM) != 0 || name.first() == Some(&b'.') || name.first() == Some(&b'$') || rank::is_noise_dir(name) {
            return false;
        }
        if ix.parent[par as usize] == NONE && SYSTEM_ROOTS.contains(&name) {
            return false;
        }
        if BUILD_DIRS.contains(&name) && is_project(ix, par) {
            return false;
        }
        cur = par;
        depth += 1;
    }
    true
}

fn noise_file(lower: &[u8]) -> bool {
    if NOISE_NAMES.contains(&lower) || lower.starts_with(b"~$") || lower.starts_with(b".~lock.") || lower.first() == Some(&b'.') {
        return true;
    }
    match memchr::memrchr(b'.', lower) {
        Some(d) if d > 0 => NOISE_EXTS.contains(&&lower[d + 1..]),
        _ => false,
    }
}

const CHUNK: usize = 1 << 15;

/// Ids of files modified in `[since, now + 5 min]`, newest first, at most `limit`.
pub fn run(ix: &Index, since: i64, now: i64, limit: usize) -> Vec<u32> {
    let n = ix.len();
    let until = now + 5 * 60_000;
    let chunks = n.div_ceil(CHUNK);
    let heap = (0..chunks)
        .into_par_iter()
        .map(|ch| {
            let (start, end) = (ch * CHUNK, ((ch + 1) * CHUNK).min(n));
            let mut heap: BinaryHeap<std::cmp::Reverse<(i64, u32)>> = BinaryHeap::new();
            let mut cache: HashMap<u32, Anc> = HashMap::new();
            for i in start..end {
                let m = ix.modified[i];
                if m < since || m > until {
                    continue;
                }
                let fl = ix.flags[i];
                if fl & (F_DIR | F_DELETED | F_HIDDEN | F_SYSTEM) != 0 {
                    continue;
                }
                let parent = ix.parent[i];
                if parent == NONE {
                    continue;
                }
                if heap.len() >= limit && heap.peek().is_some_and(|t| t.0 .0 >= m) {
                    continue;
                }
                let id = i as u32;
                if noise_file(ix.lower(id)) {
                    continue;
                }
                let ok = cache.entry(parent).or_insert_with(|| Anc { ok: ancestors_ok(ix, parent) }).ok;
                if !ok {
                    continue;
                }
                heap.push(std::cmp::Reverse((m, id)));
                if heap.len() > limit {
                    heap.pop();
                }
            }
            heap
        })
        .reduce(BinaryHeap::new, |mut a, b| {
            for x in b {
                a.push(x);
                if a.len() > limit {
                    a.pop();
                }
            }
            a
        });
    let mut v: Vec<(i64, u32)> = heap.into_iter().map(|r| r.0).collect();
    v.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    v.into_iter().map(|(_, id)| id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_noise() {
        let mut ix = Index::default();
        let root = ix.add_root("C:");
        let users = ix.add_child(root, "Users", 0, 0, F_DIR);
        let me = ix.add_child(users, "me", 0, 0, F_DIR);
        let docs = ix.add_child(me, "Documents", 0, 0, F_DIR);
        let appdata = ix.add_child(me, "AppData", 0, 0, F_DIR | F_HIDDEN);
        let dot = ix.add_child(me, ".claude", 0, 0, F_DIR);
        let proj = ix.add_child(docs, "app", 0, 0, F_DIR);
        let target = ix.add_child(proj, "target", 0, 0, F_DIR);
        let plain_build = ix.add_child(docs, "build", 0, 0, F_DIR);
        ix.add_child(proj, "Cargo.toml", 1, 10, 0);
        ix.add_child(docs, "report.docx", 1, 500, 0);
        ix.add_child(docs, "~$report.docx", 1, 600, 0);
        ix.add_child(docs, "movie.crdownload", 1, 700, 0);
        ix.add_child(appdata, "state.json", 1, 800, 0);
        ix.add_child(dot, "session.jsonl", 1, 900, 0);
        ix.add_child(target, "app.exe", 1, 950, 0);
        ix.add_child(plain_build, "photo.jpg", 1, 400, 0);
        ix.add_child(docs, "old.txt", 1, 5, 0);
        let names: Vec<String> = run(&ix, 100, 1000, 10).into_iter().map(|i| ix.name(i).to_string()).collect();
        assert_eq!(names, vec!["report.docx", "photo.jpg"]);
    }
}

#[cfg(test)]
mod real {
    /// Manual check against the real cached index: `cargo test recent_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn recent_real() {
        let base = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("MyExplorer").join("index.bin");
        let ix = super::Index::load(&base).expect("no index.bin");
        println!("newest modified: {:?}, now {}", ix.modified.iter().max(), crate::util::now_ms());
        let now = crate::util::now_ms();
        let t = std::time::Instant::now();
        let ids = super::run(&ix, now - 7 * 86_400_000, now, 2000);
        println!("{} hits in {:?} over {} entries", ids.len(), t.elapsed(), ix.len());
        for id in ids.iter().take(80) {
            println!("{}", ix.path(*id));
        }
    }
}
