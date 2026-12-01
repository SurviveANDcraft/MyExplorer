//! Before a job starts: validate, pick the strategy from drive facts, and find every conflict
//! (so the user answers once, up front). Only folders that exist on both sides are walked;
//! nothing is read beyond directory metadata, so cloud placeholders are never hydrated.

use std::collections::HashMap;

use serde::Serialize;

use super::drives::{self, Kind};
use super::{Mode, Strategy, Top};
use crate::error::{AppError, AppResult};
use crate::fs::for_each_entry;
use crate::util::*;

/// Files in flight at once on SSD / network (chosen from benchmarks, see bench.rs).
pub const PARALLEL: usize = 8;
/// Files at least this big are copied unbuffered. Measured slower than buffered on this NVMe
/// (3 GB: 15.3 s vs 14.2 s), so off; kept as a knob for other hardware.
pub const UNBUFFERED_FROM: u64 = u64::MAX;
/// Conflicts listed individually; the rest follow the "apply to all" answer.
const MAX_LISTED: usize = 5_000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub name: String,
    pub src: String,
    pub dest: String,
    pub src_dir: bool,
    pub dest_dir: bool,
    pub src_size: u64,
    pub src_modified: i64,
    pub dest_size: u64,
    pub dest_modified: i64,
    /// Same size and modified time: almost certainly the same file.
    pub same: bool,
}

pub struct Planned {
    pub tops: Vec<Top>,
    pub conflicts: Vec<Conflict>,
    pub conflict_total: usize,
    pub strategy: Strategy,
}

fn is_dir_attr(a: u32) -> bool {
    a & FA_DIRECTORY != 0
}

pub fn plan(paths: &[String], dest_dir: &str, mode: Mode) -> AppResult<Planned> {
    let dest = norm_path(dest_dir);
    if crate::fs::attributes(&dest).is_none_or(|a| !is_dir_attr(a)) {
        return Err(AppError::not_found(format!("Folder not found: {dest}")));
    }
    let dl = dest.to_lowercase();
    let mut tops = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for p in paths {
        let src = norm_path(p);
        if !seen.insert(src.to_lowercase()) {
            continue;
        }
        let sl = src.to_lowercase();
        if dl == sl || dl.starts_with(&format!("{}\\", sl.trim_end_matches('\\'))) {
            return Err(AppError::unsupported("A folder can't be copied or moved into itself"));
        }
        let same_parent = parent_of(&src).map(|x| x.to_lowercase()) == Some(dl.clone());
        if mode == Mode::Move && same_parent {
            continue; // already there
        }
        let Some(a) = crate::fs::attributes(&src) else {
            return Err(AppError::not_found(format!("Not found: {src}")));
        };
        let name = file_name(&src).to_string();
        // Copying next to itself always makes "name (2)", like Explorer.
        let dst = if same_parent { crate::shellops::unique_path(&dest, &name, is_dir_attr(a)) } else { join(&dest, &name) };
        tops.push(Top { src, dst });
    }
    let mut conflicts = Vec::new();
    let mut total = 0usize;
    for t in &tops {
        let Some(da) = crate::fs::attr_data(&t.dst) else { continue };
        let Some(sa) = crate::fs::attr_data(&t.src) else { continue };
        let (sd, dd) = (is_dir_attr(sa.dwFileAttributes), is_dir_attr(da.dwFileAttributes));
        if sd && dd {
            scan_merge(&t.src, &t.dst, &mut conflicts, &mut total, 0);
        } else {
            total += 1;
            let size = |d: &windows::Win32::Storage::FileSystem::WIN32_FILE_ATTRIBUTE_DATA| {
                if is_dir_attr(d.dwFileAttributes) { 0 } else { ((d.nFileSizeHigh as u64) << 32) | d.nFileSizeLow as u64 }
            };
            let (ss, ds) = (size(&sa), size(&da));
            let sm = ft_to_ms(sa.ftLastWriteTime.dwLowDateTime, sa.ftLastWriteTime.dwHighDateTime);
            let dm = ft_to_ms(da.ftLastWriteTime.dwLowDateTime, da.ftLastWriteTime.dwHighDateTime);
            conflicts.push(Conflict {
                name: file_name(&t.src).to_string(),
                src: t.src.clone(),
                dest: t.dst.clone(),
                src_dir: sd,
                dest_dir: dd,
                src_size: ss,
                src_modified: sm,
                dest_size: ds,
                dest_modified: dm,
                same: !sd && !dd && ss == ds && (sm - dm).abs() < 2_000,
            });
        }
    }
    let strategy = strategy(&tops, mode);
    Ok(Planned { tops, conflicts, conflict_total: total, strategy })
}

/// Walk a folder that exists on both sides; every same-named file pair is a conflict.
fn scan_merge(src: &str, dst: &str, out: &mut Vec<Conflict>, total: &mut usize, depth: u32) {
    if depth > 64 {
        return;
    }
    let mut existing: HashMap<String, (bool, u64, i64)> = HashMap::new();
    let _ = for_each_entry(dst, |e| {
        existing.insert(String::from_utf16_lossy(e.name).to_lowercase(), (is_dir_attr(e.attrs), e.size, e.modified));
    });
    if existing.is_empty() {
        return;
    }
    let mut subs = Vec::new();
    let _ = for_each_entry(src, |e| {
        let name = String::from_utf16_lossy(e.name);
        let Some(&(dd, ds, dm)) = existing.get(&name.to_lowercase()) else { return };
        let sd = is_dir_attr(e.attrs);
        if sd && dd {
            subs.push(name);
            return;
        }
        *total += 1;
        if out.len() < MAX_LISTED {
            out.push(Conflict {
                src: join(src, &name),
                dest: join(dst, &name),
                name,
                src_dir: sd,
                dest_dir: dd,
                src_size: e.size,
                src_modified: e.modified,
                dest_size: ds,
                dest_modified: dm,
                same: !sd && !dd && e.size == ds && (e.modified - dm).abs() < 2_000,
            });
        }
    });
    for s in subs {
        scan_merge(&join(src, &s), &join(dst, &s), out, total, depth + 1);
    }
}

/// How to run: drive facts → parallelism and the disks the job occupies.
pub fn strategy(tops: &[Top], mode: Mode) -> Strategy {
    let mut src_infos: Vec<drives::DriveInfo> = Vec::new();
    for t in tops {
        let d = drives::info(&t.src);
        if !src_infos.iter().any(|x| x.volume == d.volume) {
            src_infos.push(d);
        }
    }
    let dst_info = tops.first().map(|t| drives::info(&t.dst));
    let Some(dst_info) = dst_info else { return Strategy::default() };
    let all_same_volume = src_infos.iter().all(|s| s.volume == dst_info.volume);
    if mode == Mode::Move && all_same_volume {
        // Renames: metadata only, instant, no reason to wait for anything.
        return Strategy { parallel: 1, disks: Vec::new(), label: "Same drive · instant".into(), unbuffered_from: u64::MAX };
    }
    let kinds: Vec<Kind> = src_infos.iter().map(|s| s.kind).chain(std::iter::once(dst_info.kind)).collect();
    let fast = kinds.iter().all(|k| k.parallel_friendly());
    let parallel = if fast { PARALLEL } else { 1 };
    let mut disks: Vec<String> = Vec::new();
    for d in src_infos.iter().flat_map(|s| s.disks.iter()).chain(dst_info.disks.iter()) {
        if !disks.contains(d) {
            disks.push(d.clone());
        }
    }
    let src_label = if src_infos.len() == 1 { src_infos[0].kind.label() } else { "Several drives" };
    let label = if all_same_volume {
        format!("{} · {}", dst_info.kind.label(), if fast { format!("{parallel} at a time") } else { "one at a time".into() })
    } else {
        format!(
            "{src_label} → {} · {}",
            dst_info.kind.label(),
            if fast { format!("{parallel} at a time") } else { "one at a time".into() }
        )
    };
    // Unbuffered I/O only pays off on local disks; over the network the redirector caches anyway.
    let unbuffered_from = if kinds.contains(&Kind::Network) { u64::MAX } else { UNBUFFERED_FROM };
    Strategy { parallel, disks, label, unbuffered_from }
}
