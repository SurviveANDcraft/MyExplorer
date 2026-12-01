// Waveform seek bar: one calm, mirrored shape (stereo combined), the played part in the accent
// colour, a playhead, hover time, click and drag to seek. The shape is rendered once per size /
// theme into two offscreen canvases; each frame only composites them, so playback costs nothing.
import { Accessor, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from 'solid-js';
import type { AudioPeaks } from '../../ipc/types';
import { darkMode, settings } from '../../state/settings';
import { fmtTime } from './media';

const BAR = 2, GAP = 1; // CSS px per column

export function Waveform(p: {
  peaks: AudioPeaks;
  dur: Accessor<number>;
  pos: Accessor<number>;
  playing: Accessor<boolean>;
  /** Seeking: 'start' on press, 'move' while dragging, 'end' on release (with the final time). */
  onSeek: (t: number, phase: 'start' | 'move' | 'end') => void;
}) {
  let wrap!: HTMLDivElement, canvas!: HTMLCanvasElement;
  const [size, setSize] = createSignal({ w: 0, h: 0, dpr: 1 });
  const [hover, setHover] = createSignal<number | null>(null);
  const [drag, setDrag] = createSignal<number | null>(null);
  // A memo: the player reports state several times a second, the duration itself rarely changes.
  const D = createMemo(() => p.dur() || p.peaks.duration);
  const long = () => D() >= 3600;

  onMount(() => {
    const ro = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect();
      setSize({ w: Math.round(r.width), h: Math.round(r.height), dpr: window.devicePixelRatio || 1 });
    });
    ro.observe(wrap);
    onCleanup(() => ro.disconnect());
  });

  /** Column heights (0..1), one per BAR+GAP step. */
  const columns = () => {
    const { w } = size();
    const n = Math.max(1, Math.floor((w + GAP) / (BAR + GAP)));
    const ch = p.peaks.peaks;
    const len = ch[0].length;
    const dur = D();
    const out = new Float32Array(n);
    let top = 0;
    for (let i = 0; i < n; i++) {
      // Buckets under this column, by time (the player's duration is the reference).
      let a = Math.floor(((i / n) * dur) * p.peaks.perSecond);
      let b = Math.ceil((((i + 1) / n) * dur) * p.peaks.perSecond);
      a = Math.min(Math.max(0, a), len - 1); b = Math.min(Math.max(a + 1, b), len);
      let m = 0;
      for (const c of ch) for (let k = a; k < b; k++) if (c[k] > m) m = c[k];
      out[i] = m;
      if (m > top) top = m;
    }
    // Quiet recordings still fill the strip; near-silence stays flat.
    const norm = Math.max(top, 0.04);
    for (let i = 0; i < n; i++) out[i] = Math.pow(out[i] / norm, 0.8);
    return out;
  };

  let played: HTMLCanvasElement | null = null, rest: HTMLCanvasElement | null = null;
  let playhead = '#fff';
  const render = () => {
    const { w, h, dpr } = size();
    if (!w || !h) { played = rest = null; return; }
    const cols = columns();
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const css = getComputedStyle(wrap);
    const accent = css.getPropertyValue('--accent').trim() || '#2f6fea';
    const muted = css.color;
    playhead = css.getPropertyValue('--text').trim() || (darkMode() ? '#fff' : '#000');
    const shape = (fill: string) => {
      const c = document.createElement('canvas');
      c.width = canvas.width; c.height = canvas.height;
      const g = c.getContext('2d')!;
      g.scale(dpr, dpr);
      g.fillStyle = fill;
      const mid = h / 2, half = mid - 1;
      for (let i = 0; i < cols.length; i++) {
        const bh = Math.max(1 / dpr, cols[i] * half);
        g.fillRect(i * (BAR + GAP), mid - bh, BAR, bh * 2);
      }
      return c;
    };
    played = shape(accent);
    rest = shape(muted);
    draw();
  };
  // Re-render the shape on size, data or theme changes only.
  createEffect(on([size, createMemo(() => p.peaks), D, darkMode, () => settings.accent], () => requestAnimationFrame(render)));

  // Smooth playhead between position reports (mpv / <audio> report a few times a second).
  let basePos = 0, baseAt = 0;
  createEffect(on(p.pos, (t) => { basePos = t; baseAt = performance.now(); schedule(); }));
  const shownPos = () => {
    const d = drag();
    if (d != null) return d;
    return p.playing() ? Math.min(D(), basePos + (performance.now() - baseAt) / 1000) : basePos;
  };

  let raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(frame); };
  const frame = () => { raf = 0; draw(); if (p.playing() && drag() == null) schedule(); };
  createEffect(on([p.playing, hover, drag], schedule));
  onCleanup(() => cancelAnimationFrame(raf));

  function draw() {
    const g = canvas.getContext('2d');
    if (!g || !played || !rest) return;
    const { w, dpr } = size();
    const W = canvas.width, H = canvas.height;
    const x = D() ? Math.min(1, Math.max(0, shownPos() / D())) * w : 0;
    const px = Math.round(x * dpr);
    g.clearRect(0, 0, W, H);
    g.drawImage(rest, 0, 0);
    if (px > 0) g.drawImage(played, 0, 0, px, H, 0, 0, px, H);
    const hv = hover();
    if (hv != null && drag() == null) {
      g.globalAlpha = 0.35;
      g.fillStyle = playhead;
      g.fillRect(Math.round(hv * dpr), 0, Math.max(1, Math.round(dpr)), H);
      g.globalAlpha = 1;
    }
    g.fillStyle = playhead;
    const lw = Math.max(1, Math.round(1.5 * dpr));
    g.fillRect(Math.min(W - lw, Math.max(0, px - (lw >> 1))), 0, lw, H);
  }

  const timeAt = (clientX: number) => {
    const r = wrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * D();
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !D()) return;
    e.preventDefault();
    wrap.setPointerCapture(e.pointerId);
    const t = timeAt(e.clientX);
    setDrag(t);
    p.onSeek(t, 'start');
  };
  const onMove = (e: PointerEvent) => {
    const r = wrap.getBoundingClientRect();
    setHover(Math.max(0, Math.min(r.width, e.clientX - r.left)));
    if (drag() == null) return;
    const t = timeAt(e.clientX);
    setDrag(t);
    p.onSeek(t, 'move');
  };
  const onUp = (e: PointerEvent) => {
    if (drag() == null) return;
    const t = timeAt(e.clientX);
    p.onSeek(t, 'end');
    basePos = t; baseAt = performance.now();
    setDrag(null);
  };
  const tipT = () => { const d = drag(); if (d != null) return d; const hv = hover(); return hv != null && size().w ? (hv / size().w) * D() : null; };
  const tipX = () => { const d = drag(); return d != null && D() ? (d / D()) * size().w : hover() ?? 0; };

  return (
    <div class="wf" ref={wrap} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      onPointerLeave={() => setHover(null)} role="slider" aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(D())} aria-valuenow={Math.round(p.pos())}>
      <canvas ref={canvas} class="wf-canvas" />
      <Show when={tipT() != null}>
        <span class="wf-tip num" style={{ left: `${Math.max(18, Math.min(size().w - 18, tipX()))}px` }}>{fmtTime(tipT()!, long())}</span>
      </Show>
    </div>
  );
}
