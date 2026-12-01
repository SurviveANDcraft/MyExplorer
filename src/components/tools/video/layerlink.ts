// The page side of the editing layer (layer/Layer.tsx): keeps the transparent layer window over
// the stage, mirrors the document into it and applies what the layer reports (each gesture is one
// undo step).
import { createEffect, onCleanup, onMount, untrack } from 'solid-js';
import { emitTo, listen } from '@tauri-apps/api/event';
import { IS_TAURI, invoke } from '../../../ipc/invoke';
import type { Editor } from './editor';
import { aspectRatio, Rect } from './model';
import { OVL_LABEL, OvlMsg, OvlState } from './ovlproto';
import { fitText } from './render';

export type DropFn = (type: 'enter' | 'over' | 'drop' | 'leave', paths: string[]) => void;

export function useLayer(ed: Editor, geom: () => { box: { x: number; y: number; w: number; h: number; dpr: number }; fit: Rect }, opts: () => { covered: boolean; onDrop: DropFn }) {
  if (!IS_TAURI) return;
  let ack = 0, rev = 0, raf = 0, ready = false;

  // ── Placement ──────────────────────────────────────────────────────────────
  let lastPlace = '';
  createEffect(() => {
    const id = ed.player.id();
    const b = geom().box;
    const show = id != null && ed.ready() && !ed.player.error() && b.w > 4 && b.h > 4 && !opts().covered;
    const key = JSON.stringify([id, b.x, b.y, b.w, b.h, show]);
    if (key === lastPlace || id == null) return;
    lastPlace = key;
    invoke('vedit_ovl', { id, x: b.x, y: b.y, w: b.w, h: b.h, show }).catch(() => {});
  });
  onCleanup(() => {
    const id = untrack(ed.player.id);
    if (id != null) invoke('vedit_ovl', { id, x: 0, y: 0, w: 0, h: 0, show: false }).catch(() => {});
  });

  // ── State → layer ──────────────────────────────────────────────────────────
  const accent = () => (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#2f6fea').trim();
  const state = (): OvlState => {
    const s = ed.sel();
    const tpl: OvlState['tpl'] = {};
    const pl = ed.placing();
    if (pl) tpl[pl] = untrack(() => ed.newAnn(pl, { x: 0, y: 0, w: 0, h: 0 }));
    return {
      rev: ++rev, ack, player: ed.player.id(),
      W: ed.W(), H: ed.H(), view: ed.view(), fit: geom().fit,
      tool: ed.tool(), placing: pl, sel: s?.kind === 'ann' ? s.id : null,
      editing: ed.editingText(), caret: ed.caret(),
      anns: ed.doc().anns, crop: ed.doc().crop, aspect: ed.doc().aspect,
      ratio: ed.doc().aspect === 'free' || ed.doc().aspect === 'original' ? null : aspectRatio(ed.doc().aspect, ed.W(), ed.H()),
      tpl, accent: accent(), bare: false,
      clips: ed.clips().map((c) => [c.a, c.b] as [number, number]), fps: ed.fps(),
    };
  };
  const send = () => {
    raf = 0;
    if (!ready) return;
    emitTo(OVL_LABEL, 'vxo:state', state()).catch(() => {});
  };
  const queue = () => { if (!raf) raf = requestAnimationFrame(send); };
  createEffect(() => {
    // Everything the layer shows.
    ed.doc(); ed.sel(); ed.placing(); ed.tool(); ed.editingText(); ed.caret(); ed.view(); geom(); ed.player.id(); ed.defaults(); ed.fps();
    queue();
  });
  onCleanup(() => cancelAnimationFrame(raf));
  // The paused playhead (while playing, the layer runs its own clock from the player's reports).
  let lastPos = -1;
  createEffect(() => {
    const t = ed.pos();
    if (ed.playing() || !ready || Math.abs(t - lastPos) < 1e-6) return;
    lastPos = t;
    emitTo(OVL_LABEL, 'vxo:pos', { pos: t }).catch(() => {});
  });
  onMount(() => {
    const mo = new MutationObserver(queue);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    onCleanup(() => mo.disconnect());
  });

  // ── Layer → page ───────────────────────────────────────────────────────────
  let inGesture = false;
  const endGesture = () => {
    if (!inGesture) return;
    inGesture = false;
    ed.hist.end();
    ed.setLayerDrag(false);
  };
  const handle = (m: OvlMsg) => {
    switch (m.t) {
      case 'ready':
        ready = true;
        ed.setLayerOk(true);
        lastPos = -1;
        queue();
        emitTo(OVL_LABEL, 'vxo:pos', { pos: ed.pos() }).catch(() => {});
        break;
      case 'begin':
        if (!inGesture) { inGesture = true; ed.hist.begin(); ed.setLayerDrag(true); }
        break;
      case 'end':
        endGesture();
        break;
      case 'live': {
        const a = ed.annById(m.id);
        if (!a) break;
        // Text size changes re-measure the box on the page too (fonts are the same in both).
        ed.patchAnn(m.id, m.patch, inGesture);
        break;
      }
      case 'create': {
        const n = ed.newAnn(m.ann.kind, { x: 0, y: 0, w: 0, h: 0 });
        const a = { ...m.ann, start: n.start, end: n.end };
        if (m.edit) {
          a.text = '';
          ed.addAnn(a);
          ed.setPlacing(null);
          ed.setCaret([0, 0]);
          ed.setEditingText(a.id);
        } else {
          ed.live({ anns: [...ed.doc().anns, a] });
          ed.setSel({ kind: 'ann', id: a.id });
        }
        break;
      }
      case 'select':
        // Clicking a shape on the video from another tool goes straight to editing it.
        if (m.id != null && ed.tool() !== 'annotate') ed.setTool('annotate');
        ed.setSel(m.id == null ? null : { kind: 'ann', id: m.id });
        break;
      case 'edit':
        if (m.id < 0) { ed.setEditingText(null); break; }
        ed.setSel({ kind: 'ann', id: m.id });
        ed.setCaret([m.index ?? 0, m.index ?? 0]);
        ed.setEditingText(m.id);
        break;
      case 'caret':
        ed.setCaret([m.start, m.end]);
        break;
      case 'placed':
        ed.setPlacing(null);
        break;
      case 'crop':
        ed.live({ crop: m.crop, aspect: m.aspect });
        break;
      case 'drop':
        opts().onDrop(m.type, m.paths);
        break;
    }
    if (m.seq) ack = Math.max(ack, m.seq);
    if (m.t === 'end' || m.t === 'select' || m.t === 'create' || m.t === 'edit') queue();
  };
  onMount(() => {
    const off = listen<OvlMsg>('vxo:msg', (e) => handle(e.payload));
    // A reloaded page finds the layer already loaded: ask it to say hello again.
    emitTo(OVL_LABEL, 'vxo:hello', {}).catch(() => {});
    onCleanup(() => { off.then((f) => f()).catch(() => {}); endGesture(); });
  });
}

/** Text typed into the annotation being edited, re-measured. */
export function typeText(ed: Editor, id: number, text: string) {
  const a = ed.annById(id);
  if (!a) return;
  ed.patchAnn(id, fitText(a, { text }), true);
}
