// Fetches the pinned LGPL libmpv build (video previews) into src-tauri/bin/libmpv-2.dll.
// Run automatically by src-tauri/build.rs when the DLL is missing; verified by SHA-256.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = '2026-11-14-649001d4e2';
const ASSET = 'mpv-dev-lgpl-x86_64-20261114-git-649001d4e2.7z';
const SHA256 = '57a63259d51712ff517bbdb56cf7d78567d4d18d113ca58f1ac008901eef98d8';
const URL = `https://github.com/zhongfly/mpv-winbuild/releases/download/${TAG}/${ASSET}`;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'src-tauri', 'bin', 'libmpv-2.dll');
if (existsSync(dest) && !process.argv.includes('--force')) process.exit(0);

console.log(`fetching libmpv (${TAG})…`);
const res = await fetch(URL);
if (!res.ok) throw new Error(`download failed: ${res.status} ${URL}`);
const buf = Buffer.from(await res.arrayBuffer());
const sum = createHash('sha256').update(buf).digest('hex');
if (sum !== SHA256) throw new Error(`checksum mismatch for ${ASSET}: ${sum}`);

const work = mkdtempSync(join(tmpdir(), 'mx-mpv-'));
try {
  const archive = join(work, ASSET);
  writeFileSync(archive, buf);
  const out = join(work, 'x');
  mkdirSync(out);
  // Windows' bundled bsdtar reads 7z.
  execFileSync(join(process.env.SystemRoot ?? 'C:\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', out], { stdio: 'inherit' });
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(out, 'libmpv-2.dll'), dest);
  console.log(`libmpv -> ${dest} (${(readFileSync(dest).length / 1048576).toFixed(0)} MB)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
