// One editing session per tab: the loaded picture, the document with its undo history, and the
// view. Sessions outlive the component, so switching tabs or going Back and Forward keeps edits.
import { Accessor, batch, createSignal, Setter } from 'solid-js';
import { extOf, samePath } from '../../../lib/fs';
import { tabById } from '../../../state/tabs';
import { Doc, isEdited, newDoc, RedactMode, Shape } from './doc';
import { Format, Loaded, loadImage, workerDrop, workerLoad } from './io';

export type Tool = 'none' | 'crop' | 'resize' | 'redact' | 'annotate';
export interface View { z: number; cx: number; cy: number }
export type Ratio = 'free' | 'original' | '1:1' | '4:3' | '3:2' | '16:9' | '9:16';

const HISTORY = 300;
let keySeq = 0;

export class Session {
  readonly key = `img${++keySeq}`;
  readonly tabId: number;
  readonly path: string;
  img: Accessor<Loaded | null>; private setImg: Setter<Loaded | null>;
  error: Accessor<string | null>; private setError: Setter<string | null>;
  doc: Accessor<Doc>; private setDocSig: Setter<Doc>;
  /** Bumped on every history change (undo/redo availability). */
  hv: Accessor<number>; private setHv: Setter<number>;
  private past: Doc[] = [];
  private future: Doc[] = [];
  /** Last saved (or opened) document: anything else is unsaved work. */
  clean: Doc;
  tool: Accessor<Tool>; setTool: Setter<Tool>;
  shape: Accessor<Shape>; setShape: Setter<Shape>;
  color: Accessor<string>; setColor: Setter<string>;
  hlColor: Accessor<string>; setHlColor: Setter<string>;
  level: Accessor<number>; setLevel: Setter<number>;
  redactMode: Accessor<RedactMode>; setRedactMode: Setter<RedactMode>;
  ratio: Accessor<Ratio>; setRatio: Setter<Ratio>;
  portrait: Accessor<boolean>; setPortrait: Setter<boolean>;
  selected: Accessor<number | null>; setSelected: Setter<number | null>;
  format: Accessor<Format>; setFormat: Setter<Format>;
  quality: Accessor<number>; setQuality: Setter<number>;
  /** Device-pixel view; null until the stage has measured itself. */
  view: View | null = null;
  private abort = new AbortController();

  constructor(tabId: number, path: string) {
    this.tabId = tabId;
    this.path = path;
    [this.img, this.setImg] = createSignal<Loaded | null>(null);
    [this.error, this.setError] = createSignal<string | null>(null);
    this.clean = newDoc(1, 1);
    [this.doc, this.setDocSig] = createSignal<Doc>(this.clean);
    [this.hv, this.setHv] = createSignal(0);
    [this.tool, this.setTool] = createSignal<Tool>('none');
    [this.shape, this.setShape] = createSignal<Shape>('arrow');
    [this.color, this.setColor] = createSignal('#ff3b30');
    [this.hlColor, this.setHlColor] = createSignal('#ffd60a');
    [this.level, this.setLevel] = createSignal(1);
    [this.redactMode, this.setRedactMode] = createSignal<RedactMode>('pixelate');
    [this.ratio, this.setRatio] = createSignal<Ratio>('free');
    [this.portrait, this.setPortrait] = createSignal(false);
    [this.selected, this.setSelected] = createSignal<number | null>(null);
    const e = extOf(path);
    [this.format, this.setFormat] = createSignal<Format>(e === 'jpg' || e === 'jpeg' || e === 'jfif' || e === 'pjpeg' || e === 'pjp' ? 'jpg' : e === 'webp' ? 'webp' : 'png');
    [this.quality, this.setQuality] = createSignal(0.92);
    this.load();
  }

  private async load() {
    try {
      const img = await loadImage(this.path, this.abort.signal);
      if (this.abort.signal.aborted) { this.release(img); return; }
      const d = newDoc(img.w, img.h);
      this.clean = d;
      batch(() => { this.setDocSig(d); this.setImg(img); });
      workerLoad(this.key, img.blob);
    } catch (e) {
      if (this.abort.signal.aborted) return;
      this.setError(e instanceof Error ? e.message : String(e));
    }
  }

  // ── History ────────────────────────────────────────────────────────────────
  /** Live change (during a drag): shown, not yet an undo step. */
  preview(d: Doc) { this.setDocSig(d); }
  /** A finished action: `from` is the document before it began. */
  commit(next: Doc, from: Doc = this.doc()) {
    if (next === from) { this.setDocSig(next); return; }
    this.past.push(from);
    if (this.past.length > HISTORY) this.past.shift();
    this.future = [];
    batch(() => { this.setDocSig(next); this.setHv((v) => v + 1); });
  }
  canUndo = () => (this.hv(), this.past.length > 0);
  canRedo = () => (this.hv(), this.future.length > 0);
  undo() {
    const d = this.past.pop();
    if (!d) return false;
    this.future.push(this.doc());
    batch(() => { this.setDocSig(d); this.setHv((v) => v + 1); this.dropStaleSelection(d); });
    return true;
  }
  redo() {
    const d = this.future.pop();
    if (!d) return false;
    this.past.push(this.doc());
    batch(() => { this.setDocSig(d); this.setHv((v) => v + 1); this.dropStaleSelection(d); });
    return true;
  }
  /** Back to the picture as opened (one undo step). */
  reset() {
    const d = this.doc();
    const fresh = newDoc(d.sw, d.sh);
    if (!isEdited(d)) return;
    this.commit(fresh, d);
    this.setSelected(null);
  }
  private dropStaleSelection(d: Doc) {
    const s = this.selected();
    if (s != null && !d.marks.some((m) => m.id === s)) this.setSelected(null);
  }
  dirty = () => (this.hv(), this.doc() !== this.clean && isEdited(this.doc()));
  markSaved() { this.clean = this.doc(); this.setHv((v) => v + 1); }

  private release(img: Loaded | null) {
    if (!img) return;
    if (img.preview !== img.full) img.preview.close();
    img.full.close();
  }
  dispose() {
    this.abort.abort();
    this.release(this.img());
    this.setImg(null);
    workerDrop(this.key);
  }
}

// ── Registry: one session per tab, kept while the tab exists ─────────────────
const sessions = new Map<number, Session>();
const MAX = 3;

export function sessionFor(tabId: number, path: string): Session {
  for (const [id, s] of sessions) if (!tabById(id)) { s.dispose(); sessions.delete(id); }
  const cur = sessions.get(tabId);
  if (cur && samePath(cur.path, path) && !cur.error()) { sessions.delete(tabId); sessions.set(tabId, cur); return cur; }
  cur?.dispose();
  const s = new Session(tabId, path);
  sessions.set(tabId, s);
  while (sessions.size > MAX) {
    const [oldest, os] = sessions.entries().next().value as [number, Session];
    os.dispose();
    sessions.delete(oldest);
  }
  return s;
}
/** Forget a tab's session (after saving it opens fresh next time). */
export function endSession(tabId: number) {
  const s = sessions.get(tabId);
  if (!s) return;
  s.dispose();
  sessions.delete(tabId);
}
