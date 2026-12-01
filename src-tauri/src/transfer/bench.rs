//! Engine vs IFileOperation on this machine. Writes ~8 GB under %TEMP% and removes it.
//! Run: cargo test --release bench_transfer -- --ignored --nocapture
//! Optional env: MX_BENCH_ROOT (another drive's folder for cross-drive), MX_BENCH_ONLY=small|big|mixed.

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

fn make_small(dir: &Path, block: &[u8]) {
    let mut s = 0x9E37_79B9_7F4A_7C15u64;
    for d in 0..200 {
        let sub = dir.join(format!("d{d:03}"));
        std::fs::create_dir_all(&sub).unwrap();
        for i in 0..100 {
            let size = 1024 + (rng(&mut s) % (15 * 1024)) as usize;
            write_file(&sub.join(format!("f{i:03}.dat")), size, block);
        }
    }
}

fn make_big(dir: &Path, block: &[u8]) {
    std::fs::create_dir_all(dir).unwrap();
    write_file(&dir.join("big.bin"), 3 << 30, block);
}

fn make_mixed(dir: &Path, block: &[u8]) {
    let mut s = 0x1234_5678u64;
    for d in 0..20 {
        let sub = dir.join(format!("m{d:02}"));
        std::fs::create_dir_all(&sub).unwrap();
        for i in 0..100 {
            let size = 512 + (rng(&mut s) % (64 * 1024)) as usize;
            write_file(&sub.join(format!("s{i:03}.txt")), size, block);
        }
        for i in 0..10 {
            write_file(&sub.join(format!("m{i:02}.jpg")), (1 << 20) + (rng(&mut s) % (4 << 20)) as usize, block);
        }
    }
    for i in 0..6 {
        write_file(&dir.join(format!("video{i}.mp4")), 150 << 20, block);
    }
}

fn rm(p: &Path) {
    if p.exists() {
        let _ = std::fs::remove_dir_all(p);
    }
}

fn engine(src: &Path, dst_dir: &Path, parallel: usize, unbuffered_from: u64) -> f64 {
    let s = src.to_string_lossy().to_string();
    let d = dst_dir.join(src.file_name().unwrap()).to_string_lossy().to_string();
    let tops = vec![Top { src: s, dst: d }];
    let strat = Strategy { parallel, disks: vec![], label: String::new(), unbuffered_from };
    let j = new_job(Mode::Copy, Origin::User, dst_dir.to_string_lossy().to_string(), tops, strat, State::Running);
    let t = Instant::now();
    run::execute(&j);
    let el = t.elapsed().as_secs_f64();
    let g = j.inner.lock();
    assert!(g.errors.is_empty(), "errors: {:?}", &g.errors[..g.errors.len().min(3)]);
    el
}

fn shell(src: &Path, dst_dir: &Path) -> f64 {
    let s = src.to_string_lossy().to_string();
    let d = dst_dir.to_string_lossy().to_string();
    let t = Instant::now();
    let r = tauri::async_runtime::block_on(crate::shellops::transfer(vec![s], &d, "copy"));
    let el = t.elapsed().as_secs_f64();
    r.unwrap();
    el
}

#[test]
#[ignore]
fn bench_transfer() {
    let base: PathBuf = std::env::var_os("MX_BENCH_ROOT").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let root = base.join(format!("mx-bench-{}", std::process::id()));
    let out = std::env::var_os("MX_BENCH_DEST").map(PathBuf::from).unwrap_or_else(|| root.join("out"));
    let only = std::env::var("MX_BENCH_ONLY").unwrap_or_default();
    std::fs::create_dir_all(&out).unwrap();
    let mut seed = 42u64;
    let block: Vec<u8> = (0..(4 << 20)).map(|_| rng(&mut seed) as u8).collect();
    type Maker = fn(&Path, &[u8]);
    let sets: Vec<(&str, Maker)> = vec![("small", make_small), ("mixed", make_mixed), ("big", make_big)];
    eprintln!("src drive: {:?}\ndst drive: {:?}", drives::info(&root.to_string_lossy()), drives::info(&out.to_string_lossy()));
    for (name, make) in sets {
        if !only.is_empty() && only != name {
            continue;
        }
        let src = root.join(name);
        make(&src, &block);
        let dst = out.join(name);
        let mut row: Vec<(String, f64)> = Vec::new();
        let configs: Vec<(String, Option<(usize, u64)>)> = match name {
            "big" => vec![
                ("shell".into(), None),
                ("engine buffered".into(), Some((1, u64::MAX))),
                ("engine unbuffered".into(), Some((1, 0))),
            ],
            _ => vec![
                ("shell".into(), None),
                ("engine x1".into(), Some((1, plan::UNBUFFERED_FROM))),
                ("engine x4".into(), Some((4, plan::UNBUFFERED_FROM))),
                ("engine x8".into(), Some((8, plan::UNBUFFERED_FROM))),
                ("engine x16".into(), Some((16, plan::UNBUFFERED_FROM))),
            ],
        };
        let reps: usize = std::env::var("MX_BENCH_REPS").ok().and_then(|v| v.parse().ok()).unwrap_or(2);
        for rep in 0..reps {
            for (label, cfg) in &configs {
                rm(&dst);
                std::fs::create_dir_all(&dst).unwrap();
                let t = match cfg {
                    None => shell(&src, &dst),
                    Some((p, u)) => engine(&src, &dst, *p, *u),
                };
                eprintln!("{name:6} rep{rep} {label:18} {t:8.2} s");
                row.push((label.clone(), t));
            }
        }
        rm(&dst);
        rm(&src);
        eprintln!("── {name}: best of {reps}");
        for (label, _) in &configs {
            let best = row.iter().filter(|(l, _)| l == label).map(|(_, t)| *t).fold(f64::MAX, f64::min);
            eprintln!("   {label:18} {best:8.2} s");
        }
    }
    rm(&out);
    rm(&root);
}
