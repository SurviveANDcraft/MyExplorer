// Fetches the pinned LGPL FFmpeg build (video editor export) into src-tauri/bin/ffmpeg.exe.
// Same release and FFmpeg revision as the bundled libmpv (see fetch-mpv.mjs).
// Run automatically by src-tauri/build.rs when the exe is missing; verified by SHA-256.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = '2026-11-14-649001d4e2';
const ASSET = 'ffmpeg-lgpl-x86_64-git-604ef3784.7z';
const SHA256 = 'df7a42cbe419d6d60b175ca7e4a3e54fd91b09df684b11ec912ad2ee0ebe8d5b';
const URL = `https://github.com/zhongfly/mpv-winbuild/releases/download/${TAG}/${ASSET}`;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'src-tauri', 'bin', 'ffmpeg.exe');
if (existsSync(dest) && !process.argv.includes('--force')) process.exit(0);

console.log(`fetching ffmpeg (${TAG})…`);
const res = await fetch(URL);
if (!res.ok) throw new Error(`download failed: ${res.status} ${URL}`);
const buf = Buffer.from(await res.arrayBuffer());
const sum = createHash('sha256').update(buf).digest('hex');
if (sum !== SHA256) throw new Error(`checksum mismatch for ${ASSET}: ${sum}`);

const work = mkdtempSync(join(tmpdir(), 'mx-ffmpeg-'));
try {
  const archive = join(work, ASSET);
  writeFileSync(archive, buf);
  const out = join(work, 'x');
  mkdirSync(out);
  // Windows' bundled bsdtar reads 7z.
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', out], { stdio: 'inherit' });
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(out, 'ffmpeg.exe'), dest);
  console.log(`ffmpeg -> ${dest} (${(readFileSync(dest).length / 1048576).toFixed(0)} MB)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
