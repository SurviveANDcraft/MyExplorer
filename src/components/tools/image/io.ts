// Loading pictures, the export worker, saving through the core, and the real-data recents list.
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { fileSrc, invoke, IS_TAURI, toAppError } from '../../../ipc/invoke';
import type { ImageSaved } from '../../../ipc/types';
import { baseName, extOf, isCloud, isDir, isHidden } from '../../../lib/fs';
import { IMAGE_EDIT_EXTS } from '../../../tools/registry';
import type { Doc } from './doc';
import type { Format, WorkerReq, WorkerRes } from './render.worker';

export type { Format };

/** Long side of the preview used while interacting (the full picture is drawn only when zoomed past it). */
const PREVIEW_MAX = 4096;

export interface Loaded {
  blob: Blob;
  full: ImageBitmap;
  preview: ImageBitmap;
  /** preview px per source px (≤ 1). */
  pk: number;
  w: number; h: number;
  hasAlpha: boolean;
}

export async function loadImage(path: string, signal?: AbortSignal): Promise<Loaded> {
  const url = fileSrc(path);
  if (!url) throw new Error('Pictures can only be opened in the app');
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(res.status === 404 ? 'The file is gone' : `Couldn't read the file (${res.status})`);
  const blob = await res.blob();
  let full: ImageBitmap;
  try { full = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch { throw new Error(`This ${extOf(path).toUpperCase() || 'file'} picture can't be decoded. It may be damaged or use an unsupported variant.`); }
  const w = full.width, h = full.height;
  const pk = Math.min(1, PREVIEW_MAX / Math.max(w, h));
  const preview = pk < 1
    ? await createImageBitmap(full, { resizeWidth: Math.max(1, Math.round(w * pk)), resizeHeight: Math.max(1, Math.round(h * pk)), resizeQuality: 'high' })
    : full;
  return { blob, full, preview, pk: preview.width / w, w, h, hasAlpha: alphaOf(preview, extOf(path)) };
}

/** Formats that can carry transparency are checked on a small copy; JPEG never has any. */
function alphaOf(img: ImageBitmap, ext: string) {
  if (ext === 'jpg' || ext === 'jpeg' || ext === 'jfif' || ext === 'pjpeg' || ext === 'pjp') return false;
  const s = 96;
  const c = new OffscreenCanvas(s, s);
  const x = c.getContext('2d', { willReadFrequently: true })!;
  x.drawImage(img, 0, 0, s, s);
  const d = x.getImageData(0, 0, s, s).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
  return false;
}

// ── Worker ───────────────────────────────────────────────────────────────────
let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, (r: WorkerRes) => void>();
function w(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<WorkerRes>) => { const cb = waiting.get(e.data.id); waiting.delete(e.data.id); cb?.(e.data); };
  worker.onerror = () => { for (const [id, cb] of waiting) cb({ id, ok: false, error: 'The image worker stopped' }); waiting.clear(); worker?.terminate(); worker = null; loadedKey = null; };
  return worker;
}
const post = (m: WorkerReq) => w().postMessage(m);
let loadedKey: string | null = null;
let loadedBlob: Blob | null = null;
export function workerLoad(key: string, blob: Blob) {
  loadedBlob = blob;
  if (loadedKey === key) return;
  loadedKey = key;
  post({ type: 'load', key, blob });
}
export function workerDrop(key: string) {
  if (loadedKey !== key) return;
  loadedKey = null; loadedBlob = null;
  post({ type: 'drop', key });
}
export function workerRender(key: string, doc: Doc, format: Format, quality: number, maxPixels?: number): Promise<Extract<WorkerRes, { ok: true }>> {
  if (loadedKey !== key && loadedBlob) workerLoad(key, loadedBlob);
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, (r) => (r.ok ? resolve(r) : reject(new Error(r.error))));
    post({ type: 'render', id, key, doc, format, quality, maxPixels });
  });
}

// ── Core ─────────────────────────────────────────────────────────────────────
export async function saveImage(original: string, ext: string, mode: 'copy' | 'replace', bytes: ArrayBuffer): Promise<ImageSaved> {
  if (!IS_TAURI) throw toAppError({ code: 'unsupported', message: 'Saving needs the app' });
  try {
    return await tauriInvoke<ImageSaved>('image_save', new Uint8Array(bytes), {
      headers: { 'x-path': encodeURIComponent(original), 'x-ext': encodeURIComponent(ext), 'x-mode': mode },
    });
  } catch (e) { throw toAppError(e); }
}

export async function copyPng(png: Promise<Blob>) {
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

export const canEdit = (name: string) => IMAGE_EDIT_EXTS.has(extOf(name));

// ── Recents (real usage only: files you opened, pictures that changed lately) ─
export interface RecentPic { path: string; modified: number; time: number }
const RECENT_DAYS = 30;
export async function recentPictures(limit = 12): Promise<RecentPic[]> {
  const since = Date.now() - RECENT_DAYS * 864e5;
  const [opened, changed] = await Promise.all([
    invoke('get_frecent', { kind: 'file', limit: 300 }).catch(() => []),
    invoke('recent_changes', { since, limit: 1500 }).catch(() => null),
  ]);
  const map = new Map<string, { path: string; time: number }>();
  const add = (path: string, time: number) => {
    if (!canEdit(baseName(path)) || !time) return;
    const k = path.toLowerCase();
    const cur = map.get(k);
    if (!cur || cur.time < time) map.set(k, { path, time });
  };
  for (const f of opened) if (!f.isDir && f.lastVisit >= since) add(f.path, f.lastVisit);
  for (const h of changed ?? []) if (!isCloud(h.flags) && !isHidden(h.flags) && !isDir(h.flags)) add(h.path, h.modified);
  const ranked = [...map.values()].sort((a, b) => b.time - a.time).slice(0, limit * 2);
  // Only files that still exist and are on disk (never thumbnail an online-only file).
  const infos = await Promise.allSettled(ranked.map((r) => invoke('stat', { paths: [r.path] })));
  const out: RecentPic[] = [];
  infos.forEach((res, i) => {
    if (res.status !== 'fulfilled' || out.length >= limit) return;
    const f = res.value[0];
    if (!f || isCloud(f.flags) || isDir(f.flags) || f.size === 0) return;
    out.push({ path: ranked[i].path, modified: f.modified, time: ranked[i].time });
  });
  return out;
}
