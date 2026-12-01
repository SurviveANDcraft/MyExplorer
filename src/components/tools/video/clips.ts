// The timeline as clips: `doc.segs` is the list of clips in play order, each a source range.
// Timeline ("edited") time runs from 0 through the clips back to back, with no holes; source time
// is a position in the original file. Annotations are stored in source time, so they stay on the
// picture they were placed on: they move with their clip and hide where that footage is gone.
import type { Ann, Seg } from './model';

export interface Clip {
  /** Index in doc.segs. */
  i: number;
  /** Stable identity (survives edits, undo, reordering). */
  id: number;
  /** Source range [a, b). */
  a: number;
  b: number;
  /** Timeline start, and length. */
  o: number;
  len: number;
}

let seq = 1;
/** A fresh clip id, unique for this session. */
export const newClipId = () => ++seq;
/** Make sure every clip has an id (documents from before clips had them). */
export function withIds(segs: Seg[]): Seg[] {
  return segs.every((s) => s.id != null) ? segs : segs.map((s) => (s.id != null ? s : { ...s, id: newClipId() }));
}
export const clipId = (s: Seg, i: number) => s.id ?? -(i + 1);

export function layout(segs: Seg[]): Clip[] {
  let o = 0;
  return segs.map((s, i) => {
    const c = { i, id: clipId(s, i), a: s.a, b: s.b, o, len: s.b - s.a };
    o += c.len;
    return c;
  });
}
export const totalOf = (segs: Seg[]) => segs.reduce((t, s) => t + (s.b - s.a), 0);

/** The clip at timeline time t (the later one at a join; the last one at or past the end). */
export function clipAt(clips: Clip[], t: number): Clip | null {
  if (!clips.length) return null;
  for (const c of clips) if (t < c.o + c.len - 1e-6) return c;
  return clips[clips.length - 1];
}
/** Timeline time → (clip, source time). */
export function toSource(clips: Clip[], t: number): { c: Clip; s: number } | null {
  const c = clipAt(clips, t);
  if (!c) return null;
  return { c, s: c.a + Math.max(0, Math.min(c.len, t - c.o)) };
}

/** Where an annotation shows on the timeline: one piece per clip that has its footage
 *  (pieces of clips that continue the same footage are joined). */
export interface Piece { o0: number; o1: number; clip: Clip }
export function annPieces(a: Ann, clips: Clip[]): Piece[] {
  const out: Piece[] = [];
  for (const c of clips) {
    const x = Math.max(c.a, a.start), y = Math.min(c.b, a.end);
    if (y - x < 1e-6) continue;
    const o0 = c.o + (x - c.a), o1 = c.o + (y - c.a);
    const last = out[out.length - 1];
    if (last && Math.abs(last.o1 - o0) < 1e-6 && Math.abs(last.clip.b - c.a) < 1e-6) last.o1 = o1;
    else out.push({ o0, o1, clip: c });
  }
  return out;
}

/** Move the clip at `from` so it ends up at index `to`. */
export function moved<T>(list: T[], from: number, to: number): T[] {
  const out = list.slice();
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x);
  return out;
}
