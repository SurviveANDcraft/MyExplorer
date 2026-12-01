// The video area. libmpv renders into a native window *under* the page, covering this stage;
// the stage itself is transparent, so everything drawn here (crop box, annotations, handles)
// sits on top of the playing video, composited by Windows in the same frame.
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from 'solid-js';
import type { Editor } from './editor';
import { aspectRatio, Ann, Rect } from './model';
import { annBounds, ANN_FONT, drawAnn, measureText } from './render';
import { VxIcon } from './icons';

const MIN_CROP = 24;

/** Centered fit of vw×vh into a sw×sh box, in device pixels (mirrors mpv's letterboxing). */
function fit(sw: number, sh: number, vw: number, vh: number) {
  if (!vw || !vh || !sw || !sh) return { x: 0, y: 0, w: 0, h: 0 };
  const s = Math.min(sw / vw, sh / vh);
  const w = Math.round(vw * s), h = Math.round(vh * s);
  return { x: Math.floor((sw - w) / 2), y: Math.floor((sh - h) / 2), w, h };
}

export function Stage(p: { ed: Editor; covered: boolean }) {
  const ed = p.ed;
  let stage!: HTMLDivElement;
  const [box, setBox] = createSignal({ x: 0, y: 0, w: 0, h: 0, dpr: 1 });
  const [shown, setShown] = createSignal(false);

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
    const visible = !!ed.player.id() && b.w > 4 && b.h > 4 && !ed.player.error();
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
  // Uncover once the first frame has had time to reach the surface (no black flash).
  createEffect(on(ed.ready, (r) => { if (r) setTimeout(() => setShown(true), 140); }));

  // ── Picture rect (CSS px, relative to the stage) ───────────────────────────
  const pic = createMemo(() => {
    const b = box(), v = ed.view();
    const f = fit(b.w, b.h, v.w, v.h);
    return { x: f.x / b.dpr, y: f.y / b.dpr, w: f.w / b.dpr, h: f.h / b.dpr };
  });
  /** CSS px per picture px. */
  const k = () => (ed.view().w ? pic().w / ed.view().w : 1);

  return (
    <div class="vx-stage" ref={stage} classList={{ 'is-shown': shown() }}>
      <div class="vx-cover" classList={{ off: shown() && !ed.player.error() }}>
        <Show when={ed.player.error()} fallback={<span class="vx-spinner" />}>
          <div class="vx-stage-msg">
            <VxIcon name="alert" size={22} />
            <div class="vx-stage-msg-title">Can't open this video</div>
            <div class="vx-stage-msg-detail">{ed.player.error()}</div>
          </div>
        </Show>
      </div>
      <Show when={shown() && pic().w > 0}>
        <div class="vx-pic" classList={{ 'is-crop': ed.tool() === 'crop' }}
          style={{ transform: `translate(${pic().x}px, ${pic().y}px)`, width: `${pic().w}px`, height: `${pic().h}px` }}>
          <AnnLayer ed={ed} k={k()} pic={pic()} dpr={box().dpr} />
          <Switch>
            <Match when={ed.tool() === 'crop'}><CropLayer ed={ed} k={k()} /></Match>
            <Match when={ed.tool() === 'annotate' && !p.covered}><AnnTools ed={ed} k={k()} /></Match>
          </Switch>
        </div>
      </Show>
    </div>
  );
}

// ── Annotations (painted) ────────────────────────────────────────────────────
function AnnLayer(p: { ed: Editor; k: number; pic: { w: number; h: number }; dpr: number }) {
  const ed = p.ed;
  let canvas!: HTMLCanvasElement;
  /** Ids on screen now; recomputed every frame but only changes at annotation boundaries. */
  const visible = createMemo(() => {
    const t = ed.pos(), s = ed.sel(), editing = ed.editingText();
    return ed.doc().anns.filter((a) => a.kind !== 'blur' && a.id !== editing && (ed.visibleAt(a, t) || (s?.kind === 'ann' && s.id === a.id && ed.tool() === 'annotate'))).map((a) => a.id).join(',');
  });
  createEffect(() => {
    const ids = new Set(visible().split(',').filter(Boolean).map(Number));
    const w = Math.max(1, Math.round(p.pic.w * p.dpr)), h = Math.max(1, Math.round(p.pic.h * p.dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const v = ed.view(), kk = p.k * p.dpr, t = ed.pos();
    ctx.translate(-v.x * kk, -v.y * kk);
    for (const a of ed.doc().anns) {
      if (!ids.has(a.id)) continue;
      ctx.globalAlpha = ed.visibleAt(a, t) ? 1 : 0.45;
      drawAnn(ctx, a, kk);
    }
  });
  return <canvas class="vx-anns" ref={canvas} />;
}

// ── Crop ─────────────────────────────────────────────────────────────────────
type CropHandle = 'move' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

function CropLayer(p: { ed: Editor; k: number }) {
  const ed = p.ed;
  const [drag, setDrag] = createSignal(false);
  const r = (): Rect => ed.doc().crop ?? { x: 0, y: 0, w: ed.W(), h: ed.H() };
  const ratio = () => aspectRatio(ed.doc().aspect, ed.W(), ed.H());

  function constrain(n: Rect, h: CropHandle, o: Rect): Rect {
    const W = ed.W(), H = ed.H();
    const ar = ratio();
    let { x, y, w, h: hh } = n;
    if (h === 'move') {
      x = Math.max(0, Math.min(W - o.w, x)); y = Math.max(0, Math.min(H - o.h, y));
      return { x, y, w: o.w, h: o.h };
    }
    const minW = Math.min(MIN_CROP, W), minH = Math.min(MIN_CROP, H);
    // Anchor: the opposite edge/corner stays put.
    const right = o.x + o.w, bottom = o.y + o.h;
    if (ar && ed.doc().aspect !== 'free') {
      // Drive by the dominant axis, then keep the ratio and the anchor.
      const byW = h === 'e' || h === 'w' ? true : h === 'n' || h === 's' ? false : Math.abs(w - o.w) / o.w >= Math.abs(hh - o.h) / o.h;
      if (byW) hh = w / ar; else w = hh * ar;
      const maxW = Math.min(h.includes('w') ? right : W - (h.includes('e') ? o.x : 0), (h.includes('n') ? bottom : H - (h.includes('s') ? o.y : 0)) * ar);
      if (w > maxW) { w = maxW; hh = w / ar; }
      if (w < minW) { w = minW; hh = w / ar; }
      if (hh < minH) { hh = minH; w = hh * ar; }
      x = h.includes('w') ? right - w : h === 'n' || h === 's' ? o.x + (o.w - w) / 2 : o.x;
      y = h.includes('n') ? bottom - hh : h === 'e' || h === 'w' ? o.y + (o.h - hh) / 2 : o.y;
      x = Math.max(0, Math.min(W - w, x)); y = Math.max(0, Math.min(H - hh, y));
      return { x, y, w, h: hh };
    }
    if (h.includes('w')) { x = Math.max(0, Math.min(right - minW, x)); w = right - x; }
    if (h.includes('e')) { w = Math.max(minW, Math.min(W - o.x, w)); x = o.x; }
    if (h.includes('n')) { y = Math.max(0, Math.min(bottom - minH, y)); hh = bottom - y; }
    if (h.includes('s')) { hh = Math.max(minH, Math.min(H - o.y, hh)); y = o.y; }
    if (h === 'n' || h === 's') { x = o.x; w = o.w; }
    if (h === 'e' || h === 'w') { y = o.y; hh = o.h; }
    return { x, y, w, h: hh };
  }

  const start = (h: CropHandle) => (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const o = r();
    const sx = e.clientX, sy = e.clientY;
    ed.hist.begin();
    setDrag(true);
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / p.k, dy = (ev.clientY - sy) / p.k;
      let n: Rect = { ...o };
      if (h === 'move') n = { ...o, x: o.x + dx, y: o.y + dy };
      else {
        if (h.includes('w')) { n.x = o.x + dx; n.w = o.w - dx; }
        if (h.includes('e')) n.w = o.w + dx;
        if (h.includes('n')) { n.y = o.y + dy; n.h = o.h - dy; }
        if (h.includes('s')) n.h = o.h + dy;
      }
      const c = constrain(n, h, o);
      const full = c.x <= 0.5 && c.y <= 0.5 && Math.abs(c.w - ed.W()) < 1 && Math.abs(c.h - ed.H()) < 1;
      ed.live({ crop: full && ed.doc().aspect === 'original' ? null : c, aspect: ed.doc().aspect === 'original' && !full ? 'free' : ed.doc().aspect });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setDrag(false);
      ed.hist.end();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  /** Wheel over the frame zooms the crop around its centre (reframing). */
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const o = r(), W = ed.W(), H = ed.H();
    const f = Math.exp(e.deltaY * 0.0015);
    const ar = o.w / o.h;
    let w = Math.max(MIN_CROP, Math.min(W, o.w * f)), h = w / ar;
    if (h > H) { h = H; w = h * ar; }
    const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
    const n = { x: Math.max(0, Math.min(W - w, cx - w / 2)), y: Math.max(0, Math.min(H - h, cy - h / 2)), w, h };
    ed.hist.begin();
    ed.live({ crop: n, aspect: ed.doc().aspect === 'original' ? 'free' : ed.doc().aspect });
    clearTimeout(wheelEnd);
    wheelEnd = window.setTimeout(() => ed.hist.end(), 350);
  };
  let wheelEnd = 0;
  const free = () => ed.doc().aspect === 'free' || ed.doc().aspect === 'original';
  const px = (v: number) => `${v * p.k}px`;
  return (
    <div class="vx-crop-layer" classList={{ 'is-drag': drag() }} onWheel={onWheel}>
      <svg class="vx-crop-dim" width="100%" height="100%">
        <path fill-rule="evenodd" d={`M0 0H${ed.W() * p.k}V${ed.H() * p.k}H0Z M${r().x * p.k} ${r().y * p.k}h${r().w * p.k}v${r().h * p.k}h${-r().w * p.k}Z`} />
      </svg>
      <div class="vx-crop" style={{ left: px(r().x), top: px(r().y), width: px(r().w), height: px(r().h) }} onPointerDown={start('move')}>
        <div class="vx-crop-grid"><i /><i /><i /><i /></div>
        <For each={['nw', 'ne', 'sw', 'se'] as CropHandle[]}>{(h) => <div class={`vx-ch vx-ch-${h}`} onPointerDown={start(h)} />}</For>
        <Show when={free()}>
          <For each={['n', 's', 'e', 'w'] as CropHandle[]}>{(h) => <div class={`vx-ce vx-ce-${h}`} onPointerDown={start(h)} />}</For>
        </Show>
        <div class="vx-crop-size num">{Math.round(r().w)} × {Math.round(r().h)}</div>
      </div>
    </div>
  );
}

// ── Annotation editing ───────────────────────────────────────────────────────
function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function AnnTools(p: { ed: Editor; k: number }) {
  const ed = p.ed;
  let layer!: HTMLDivElement;
  const toPic = (e: { clientX: number; clientY: number }) => {
    const b = layer.getBoundingClientRect(), v = ed.view();
    return { x: (e.clientX - b.left) / p.k + v.x, y: (e.clientY - b.top) / p.k + v.y };
  };
  const shownNow = () => ed.doc().anns.filter((a) => ed.visibleAt(a, ed.pos()));
  function hit(x: number, y: number): Ann | null {
    const tol = 8 / p.k;
    const list = [...shownNow()].reverse();
    for (const a of list) {
      if (a.kind === 'arrow') { if (distToSeg(x, y, a.x, a.y, a.x + a.w, a.y + a.h) <= Math.max(tol, a.size)) return a; continue; }
      const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
      if (x >= x0 - tol && x <= x0 + Math.abs(a.w) + tol && y >= y0 - tol && y <= y0 + Math.abs(a.h) + tol) return a;
    }
    return null;
  }

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    const pt = toPic(e);
    const kind = ed.placing();
    if (ed.editingText() != null) { ed.setEditingText(null); }
    if (!kind) {
      const a = hit(pt.x, pt.y);
      if (!a) { ed.setSel(null); return; }
      ed.setSel({ kind: 'ann', id: a.id });
      if (e.detail === 2 && a.kind === 'text') { ed.setEditingText(a.id); return; }
      dragAnn(e, el, a, 'move');
      return;
    }
    e.preventDefault();
    if (kind === 'text') {
      const a = ed.newAnn('text', { x: pt.x, y: pt.y, w: 0, h: 0 });
      a.y -= a.h / 2;
      ed.addAnn(a);
      ed.setPlacing(null);
      ed.setEditingText(a.id);
      return;
    }
    el.setPointerCapture(e.pointerId);
    const a = ed.newAnn(kind, { x: pt.x, y: pt.y, w: 0, h: 0 });
    ed.hist.begin();
    ed.live({ anns: [...ed.doc().anns, a] });
    ed.setSel({ kind: 'ann', id: a.id });
    const move = (ev: PointerEvent) => {
      const q = toPic(ev);
      let w = q.x - pt.x, h = q.y - pt.y;
      if (ev.shiftKey && kind === 'arrow') { const ang = Math.round(Math.atan2(h, w) / (Math.PI / 4)) * (Math.PI / 4); const l = Math.hypot(w, h); w = Math.cos(ang) * l; h = Math.sin(ang) * l; }
      if (ev.shiftKey && kind !== 'arrow') { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
      ed.patchAnn(a.id, kind === 'arrow' ? { w, h } : { x: Math.min(pt.x, pt.x + w), y: Math.min(pt.y, pt.y + h), w: Math.abs(w), h: Math.abs(h) }, true);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      const cur = ed.annById(a.id);
      // A click without a drag still makes something useful.
      if (cur && Math.hypot(cur.w, cur.h) * p.k < 6) {
        const s = Math.min(ed.W(), ed.H());
        ed.patchAnn(a.id, kind === 'arrow' ? { x: pt.x - s * 0.12, y: pt.y + s * 0.08, w: s * 0.12, h: -s * 0.08 } : { x: pt.x - s * 0.1, y: pt.y - s * 0.07, w: s * 0.2, h: s * 0.14 }, true);
      }
      ed.hist.end();
      ed.setPlacing(null);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  type Grip = 'move' | 'p1' | 'p2' | 'nw' | 'ne' | 'sw' | 'se';
  function dragAnn(e: PointerEvent, el: HTMLElement, a0: Ann, grip: Grip) {
    e.preventDefault();
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    const s = toPic(e);
    ed.hist.begin();
    const move = (ev: PointerEvent) => {
      const q = toPic(ev);
      const dx = q.x - s.x, dy = q.y - s.y;
      let patch: Partial<Ann> = {};
      if (grip === 'move') patch = { x: a0.x + dx, y: a0.y + dy };
      else if (grip === 'p1') patch = { x: a0.x + dx, y: a0.y + dy, w: a0.w - dx, h: a0.h - dy };
      else if (grip === 'p2') patch = { w: a0.w + dx, h: a0.h + dy };
      else if (a0.kind === 'text') {
        // Corner drag scales the text.
        const sign = grip === 'se' || grip === 'ne' ? 1 : -1;
        const f = Math.max(0.2, (a0.w + sign * dx) / a0.w);
        const size = Math.max(8, Math.round(a0.size * f));
        const m = measureText(a0.text, size);
        patch = { size, w: m.w, h: m.h, x: grip.includes('w') ? a0.x + a0.w - m.w : a0.x, y: grip.includes('n') ? a0.y + a0.h - m.h : a0.y };
      } else {
        let x0 = a0.x, y0 = a0.y, x1 = a0.x + a0.w, y1 = a0.y + a0.h;
        if (grip.includes('w')) x0 += dx; else x1 += dx;
        if (grip.includes('n')) y0 += dy; else y1 += dy;
        patch = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
      }
      ed.patchAnn(a0.id, patch, true);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      ed.hist.end();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  const v = () => ed.view();
  const X = (x: number) => (x - v().x) * p.k, Y = (y: number) => (y - v().y) * p.k;
  const selA = () => ed.selAnn();
  return (
    <div class="vx-ann-layer" ref={layer} classList={{ 'is-placing': !!ed.placing() }} onPointerDown={onDown}>
      {/* Blur boxes are painted by the video engine; show where they are. */}
      <For each={ed.doc().anns.filter((a) => a.kind === 'blur' && (ed.visibleAt(a, ed.pos()) || selA()?.id === a.id))}>
        {(a) => <div class="vx-blur-mark" style={{ left: `${X(a.x)}px`, top: `${Y(a.y)}px`, width: `${a.w * p.k}px`, height: `${a.h * p.k}px` }} />}
      </For>
      <Show when={selA()} keyed>
        {(a) => {
          const cur = () => ed.annById(a.id) ?? a;
          const b = () => annBounds({ ...cur(), size: 0 });
          return (
            <Show when={ed.editingText() !== a.id}>
              <Show when={cur().kind === 'arrow'} fallback={
                <div class="vx-sel" style={{ left: `${X(b().x)}px`, top: `${Y(b().y)}px`, width: `${b().w * p.k}px`, height: `${b().h * p.k}px` }}
                  onPointerDown={(e) => { if (e.detail === 2 && cur().kind === 'text') { ed.setEditingText(cur().id); return; } dragAnn(e, e.currentTarget, cur(), 'move'); }}>
                  <For each={['nw', 'ne', 'sw', 'se'] as const}>{(g) => <div class={`vx-grip vx-grip-${g}`} onPointerDown={(e) => dragAnn(e, e.currentTarget, cur(), g)} />}</For>
                </div>
              }>
                <div class="vx-grip vx-grip-pt" style={{ left: `${X(cur().x)}px`, top: `${Y(cur().y)}px` }} onPointerDown={(e) => dragAnn(e, e.currentTarget, cur(), 'p1')} />
                <div class="vx-grip vx-grip-pt" style={{ left: `${X(cur().x + cur().w)}px`, top: `${Y(cur().y + cur().h)}px` }} onPointerDown={(e) => dragAnn(e, e.currentTarget, cur(), 'p2')} />
              </Show>
            </Show>
          );
        }}
      </Show>
      <Show when={ed.editingText() != null && ed.annById(ed.editingText()!)} keyed>
        {(a) => <TextEditor ed={ed} a={a} k={p.k} x={X(a.x)} y={Y(a.y)} />}
      </Show>
    </div>
  );
}

function TextEditor(p: { ed: Editor; a: Ann; k: number; x: number; y: number }) {
  const ed = p.ed;
  let ta!: HTMLTextAreaElement;
  const id = p.a.id;
  const before = p.a.text;
  const cur = () => ed.annById(id);
  onMount(() => { ta.focus(); ta.select(); ed.hist.begin(); });
  const done = () => {
    const a = cur();
    if (a && !a.text.trim()) ed.live({ anns: ed.doc().anns.filter((x) => x.id !== id) });
    ed.hist.end();
    if (ed.editingText() === id) ed.setEditingText(null);
  };
  onCleanup(done);
  const onInput = () => {
    const text = ta.value;
    const m = measureText(text, cur()?.size ?? p.a.size);
    ed.patchAnn(id, { text, w: m.w, h: m.h }, true);
  };
  const size = () => (cur()?.size ?? p.a.size) * p.k;
  return (
    <textarea ref={ta} class="vx-text-edit" spellcheck={false} value={before}
      style={{
        left: `${p.x}px`, top: `${p.y}px`, width: `${(cur()?.w ?? p.a.w) * p.k + size()}px`, height: `${(cur()?.h ?? p.a.h) * p.k}px`,
        'font-size': `${size()}px`, 'font-family': ANN_FONT, color: cur()?.color ?? p.a.color, padding: `${size() * 0.12 / 1.0}px ${size() * 0.25}px`,
      }}
      onInput={onInput}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); ed.setEditingText(null); }
      }}
      onBlur={() => ed.setEditingText(null)} />
  );
}
