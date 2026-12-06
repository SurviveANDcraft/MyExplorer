use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    build_stretch();
    build_mx();
    fetch_mpv();
    fetch_ffmpeg();
    tauri_build::build()
}

/// Signalsmith Stretch (header-only C++, MIT, vendored in native/signalsmith) behind a small C
/// shim, for the preview's key change.
fn build_stretch() {
    println!("cargo:rerun-if-changed=native/stretch.cpp");
    println!("cargo:rerun-if-changed=native/signalsmith");
    cc::Build::new()
        .cpp(true)
        .file("native/stretch.cpp")
        .include("native")
        .include("native/signalsmith")
        .flag_if_supported("/std:c++17")
        .flag_if_supported("/EHsc")
        .opt_level(3)
        .warnings(false)
        .compile("mxstretch");
}

/// Builds the `mx` agent CLI (../mx, dependency-free) and stages it at bin/mx.exe, where
/// tauri.conf.json bundles it into the installer next to the app.
fn build_mx() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let src = manifest.join("..").join("mx");
    println!("cargo:rerun-if-changed=../mx/src");
    println!("cargo:rerun-if-changed=../mx/Cargo.toml");
    println!("cargo:rerun-if-changed=bin/mx.exe");
    // Own target dir under OUT_DIR: outside the synced project folder, and no lock contention
    // with the outer build.
    let target = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("mx-target");
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let mut cmd = Command::new(cargo);
    cmd.args(["build", "--release", "--offline", "--manifest-path"])
        .arg(src.join("Cargo.toml"))
        .arg("--target-dir")
        .arg(&target);
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy().into_owned();
        // Outer-build settings that must not leak into the nested build.
        if k == "CARGO_TARGET_DIR" || k == "CARGO_MAKEFLAGS" || k == "CARGO_BUILD_TARGET" || k.starts_with("CARGO_PROFILE_") {
            cmd.env_remove(&k);
        }
    }
    let status = cmd.status().expect("failed to run cargo for mx");
    assert!(status.success(), "building mx (../mx) failed");
    let built = target.join("release").join("mx.exe");
    let staged = manifest.join("bin").join("mx.exe");
    std::fs::create_dir_all(staged.parent().unwrap()).unwrap();
    if !same(&built, &staged) {
        std::fs::copy(&built, &staged).expect("failed to stage bin/mx.exe");
    }
}

/// Video previews need the pinned libmpv build at bin/libmpv-2.dll (bundled next to the exe).
fn fetch_mpv() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let dll = manifest.join("bin").join("libmpv-2.dll");
    println!("cargo:rerun-if-changed=bin/libmpv-2.dll");
    println!("cargo:rerun-if-changed=../scripts/fetch-mpv.mjs");
    if dll.is_file() {
        return;
    }
    let status = Command::new("node").arg(manifest.join("..").join("scripts").join("fetch-mpv.mjs")).status();
    assert!(
        matches!(status, Ok(s) if s.success()) && dll.is_file(),
        "libmpv-2.dll is missing: run `node scripts/fetch-mpv.mjs`"
    );
}

/// The video editor exports through the pinned LGPL FFmpeg at bin/ffmpeg.exe (bundled next to the exe).
fn fetch_ffmpeg() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let exe = manifest.join("bin").join("ffmpeg.exe");
    println!("cargo:rerun-if-changed=bin/ffmpeg.exe");
    println!("cargo:rerun-if-changed=../scripts/fetch-ffmpeg.mjs");
    if exe.is_file() {
        return;
    }
    let status = Command::new("node").arg(manifest.join("..").join("scripts").join("fetch-ffmpeg.mjs")).status();
    assert!(
        matches!(status, Ok(s) if s.success()) && exe.is_file(),
        "ffmpeg.exe is missing: run `node scripts/fetch-ffmpeg.mjs`"
    );
}

fn same(a: &Path, b: &Path) -> bool {
    match (std::fs::read(a), std::fs::read(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}
