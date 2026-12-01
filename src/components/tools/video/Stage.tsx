// The video area. libmpv renders into a native window laid over this stage (WebView2 can't show
// native windows through the page). Above it sits the editing layer, a transparent window with
// its own page (layer/Layer.tsx) that draws the annotations and handles every pointer gesture
// directly; colour and redaction are drawn by mpv itself (fx.rs).
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from 'solid-js';
import type { Editor } from './editor';
import { VxIcon } from './icons';
import { useMpvOverlays, useOccluders } from './overlay';
import { DropFn, typeText, useLayer } from './layerlink';
import './inspector.css';

/** Centered fit of vw×vh into a sw×sh box, in device pixels (mirrors mpv's letterboxing). */
function fit(sw: number, sh: number, vw: number, vh: number) {
  if (!vw || !vh || !sw || !sh) return { x: 0, y: 0, w: 0, h: 0 };
  const s = Math.min(sw / vw, sh / vh);
  const w = Math.round(vw * s), h = Math.round(vh * s);
  return { x: Math.round((sw - w) / 2), y: Math.round((sh - h) / 2), w, h };
}

export function Stage(p: { ed: Editor; covered: boolean; dropping: boolean; onDrop: DropFn }) {
  const ed = p.ed;
  let stage!: HTMLDivElement;
  const [box, setBox] = createSignal({ x: 0, y: 0, w: 0, h: 0, dpr: 1 });

  // ── Native surface placement ───────────────────────────────────────────────
  const measure = () => {
    const r = stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const b = { x: Math.round(r.left * dpr), y: Math.round(r.top * dpr), w: Math.round(r.width * dpr), h: Math.round(r.height * dpr), dpr };
    const c = box();
    if (b.x !== c.x || b.y !== c.y || b.w !== c.w || b.h !== c.h || b.dpr !== c.dpr) setBox(b);
  };
  onMount(() => {
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(stage);
    window.addEventListener('resize', measure);
    let mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onDpr = () => { measure(); mq.removeEventListener('change', onDpr); mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`); mq.addEventListener('change', onDpr); };
    mq.addEventListener('change', onDpr);
    onCleanup(() => { ro.disconnect(); window.removeEventListener('resize', measure); mq.removeEventListener('change', onDpr); });
  });
  createEffect(() => {
    const b = box();
    const visible = ed.ready() && b.w > 4 && b.h > 4 && !ed.player.error();
    ed.player.place({ x: b.x, y: b.y, w: b.w, h: b.h, visible });
  });
  // mpv letterboxes in the stage colour, so the bars are indistinguishable from the page.
  const syncBg = () => {
    const c = getComputedStyle(stage).getPropertyValue('--vx-stage').trim();
    if (/^#[0-9a-f]{6}$/i.test(c)) ed.player.set('background-color', c);
  };
  createEffect(on(() => ed.player.id(), (id) => { if (id != null) syncBg(); }));
  onMount(() => {
    const mo = new MutationObserver(syncBg);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    onCleanup(() => mo.disconnect());
  });

  // ── Picture rect ───────────────────────────────────────────────────────────
  const fitDev = createMemo(() => { const b = box(), v = ed.view(); return fit(b.w, b.h, v.w, v.h); });

  useMpvOverlays(ed, () => ({ box: box(), fit: fitDev() }), () => ({ covered: p.covered, dropping: p.dropping, cropDrag: ed.cropDrag() }));
  useLayer(ed, () => ({ box: box(), fit: fitDev() }), () => ({ covered: p.covered, onDrop: p.onDrop }));
  useOccluders(ed, () => stage);

  return (
    <div class="vx-stage" ref={stage}>
      <div class="vx-cover">
        <Show when={ed.player.error()} fallback={<span class="vx-spinner" />}>
          <div class="vx-stage-msg">
            <VxIcon name="alert" size={22} />
            <div class="vx-stage-msg-title">Can't open this video</div>
            <div class="vx-stage-msg-detail">{ed.player.error()}</div>
          </div>
        </Show>
      </div>
      <Show when={ed.editingText()} keyed>
        {(id) => <TextProxy ed={ed} id={id} />}
      </Show>
    </div>
  );
}
/** Typing into a text on the video: keys go to this hidden field (the page keeps the keyboard), the
 *  layer draws the text, caret and selection. Enter or Esc finishes, Shift+Enter adds a line. */
function TextProxy(p: { ed: Editor; id: number }) {
  const ed = p.ed;
  let ta!: HTMLTextAreaElement;
  const id = p.id;
  const a = () => ed.annById(id);
  let began = false;
  const sync = () => ed.setCaret([ta.selectionStart, ta.selectionEnd]);
  onMount(() => {
    ta.value = a()?.text ?? '';
    const [s, e] = ed.caret();
    ta.focus();
    if (ta.value && s === 0 && e === 0 && !a()?.text) ta.select();
    else ta.setSelectionRange(Math.min(s, ta.value.length), Math.min(e, ta.value.length));
    sync();
    document.addEventListener('selectionchange', sync);
  });
  // The layer moved the caret (a click or drag inside the text).
  createEffect(on(ed.caret, ([s, e]) => { if (ta && (ta.selectionStart !== s || ta.selectionEnd !== e)) ta.setSelectionRange(s, e); }));
  const finish = () => {
    if (began) { ed.hist.end(); began = false; }
    const cur = a();
    if (cur && !cur.text.trim()) {
      ed.commit({ anns: ed.doc().anns.filter((x) => x.id !== id) });
      ed.setSel(null);
    }
    if (ed.editingText() === id) ed.setEditingText(null);
  };
  onCleanup(() => { document.removeEventListener('selectionchange', sync); finish(); });
  return (
    <textarea ref={ta} class="vx-text-proxy" aria-label="Text" spellcheck={false}
      onInput={() => { if (!began) { ed.hist.begin(); began = true; } typeText(ed, id, ta.value); sync(); }}
      onBlur={() => queueMicrotask(() => { if (document.activeElement !== ta) finish(); })}
      onKeyDown={(e) => {
        e.stopPropagation();
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Escape') { e.preventDefault(); finish(); }
        else queueMicrotask(sync);
      }} />
  );
}