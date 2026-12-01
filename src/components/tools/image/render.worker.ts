/// <reference lib="webworker" />
// Full-resolution rendering and encoding, off the UI thread: save, copy, and file-size estimates.
import type { Doc } from './doc';
import { outSize } from './doc';
import { applyRedactions, renderOut } from './render';

export type Format = 'png' | 'jpg' | 'webp';
export type WorkerReq =
  | { type: 'load'; key: string; blob: Blob }
  | { type: 'drop'; key: string }
  | { type: 'render'; id: number; key: string; doc: Doc; format: Format; quality: number; /** Estimate: render at most this many pixels and scale the size up. */ maxPixels?: number };
export type WorkerRes =
  | { id: number; ok: true; bytes: ArrayBuffer; w: number; h: number; /** bytes measured on a smaller render (estimates). */ scaled: boolean; size: number }
  | { id: number; ok: false; error: string };

const MIME: Record<Format, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const MAX_AREA = 268_000_000;
const MAX_SIDE = 32_767;

let current: { key: string; bitmap: Promise<ImageBitmap> } | null = null;

function source(key: string): Promise<ImageBitmap> {
  if (current?.key === key) return current.bitmap;
  throw new Error('The picture is no longer loaded');
}

self.onmessage = async (e: MessageEvent<WorkerReq>) => {
  const msg = e.data;
  if (msg.type === 'load') {
    if (current?.key === msg.key) return;
    current?.bitmap.then((b) => b.close(), () => {});
    current = { key: msg.key, bitmap: createImageBitmap(msg.blob, { imageOrientation: 'from-image' }) };
    current.bitmap.catch(() => {});
    return;
  }
  if (msg.type === 'drop') {
    if (current?.key === msg.key) { current.bitmap.then((b) => b.close(), () => {}); current = null; }
    return;
  }
  try {
    const bmp = await source(msg.key);
    let doc = msg.doc;
    const full = outSize(doc);
    let scaled = false;
    if (msg.maxPixels && full.w * full.h > msg.maxPixels) {
      const k = Math.sqrt(msg.maxPixels / (full.w * full.h));
      const s = doc.scale ?? { x: 1, y: 1 };
      doc = { ...doc, scale: { x: s.x * k, y: s.y * k } };
      scaled = true;
    }
    const o = outSize(doc);
    if (o.w > MAX_SIDE || o.h > MAX_SIDE || o.w * o.h > MAX_AREA) throw new Error(`${o.w} × ${o.h} is too large to save`);
    const canvas = new OffscreenCanvas(o.w, o.h);
    const ctx = canvas.getContext('2d', { alpha: msg.format !== 'jpg' })!;
    renderOut(ctx, doc, applyRedactions(doc, bmp), msg.format === 'jpg' ? '#ffffff' : null);
    const blob = await canvas.convertToBlob({ type: MIME[msg.format], quality: msg.format === 'png' ? undefined : msg.quality });
    if (blob.type !== MIME[msg.format]) throw new Error(`This system can't write ${msg.format.toUpperCase()} files`);
    const bytes = await blob.arrayBuffer();
    const size = scaled ? Math.round(bytes.byteLength * ((full.w * full.h) / (o.w * o.h))) : bytes.byteLength;
    const res: WorkerRes = { id: msg.id, ok: true, bytes, w: full.w, h: full.h, scaled, size };
    (self as unknown as Worker).postMessage(res, [bytes]);
  } catch (err) {
    const res: WorkerRes = { id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    (self as unknown as Worker).postMessage(res);
  }
};
