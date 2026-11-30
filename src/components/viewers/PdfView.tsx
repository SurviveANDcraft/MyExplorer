import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import { invoke } from '../../ipc/invoke';
import { Icon } from '../../lib/icons';

const pageUrl = (path: string, page: number, w: number, m: number) =>
  `http://pdf.localhost/?path=${encodeURIComponent(path)}&page=${page}&w=${w}&m=${m}`;
/** Same snapping as the backend, so a re-request only happens when the bitmap would really change. */
const snap = (w: number) => Math.min(8192, Math.max(64, Math.ceil(w / 64) * 64));

const GAP = 12;
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** One page: a white sheet at its exact aspect; the bitmap swaps in only once decoded (no flashes on zoom). */
function Page(p: { src: string | null; w: number; h: number }) {
  const [shown, setShown] = createSignal<string | null>(null);
  createEffect(on(() => p.src, (src) => {
    if (!src || src === shown()) return;
    let live = true;
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    img.decode().then(() => live && setShown(src), () => live && !shown() && setShown(src));
    onCleanup(() => (live = false));
  }));
  return (
    <div class="pdf-page" classList={{ 'is-loading': !shown() }} style={{ width: `${p.w}px`, height: `${p.h}px` }}>
      <Show when={shown()}>{(s) => <img src={s()} alt="" draggable={false} />}</Show>
    </div>
  );
}

export function PdfView(p: { path: string; modified: number; mode: 'pane' | 'look'; onFail: () => void; label?: string }) {
  const [info] = createResource(() => p.path, (path) => invoke('pdf_info', { path }).catch(() => (p.onFail(), null)));
  let scroller!: HTMLDivElement;
  const [box, setBox] = createSignal({ w: 0, h: 0 });
  const [zoom, setZoom] = createSignal(1);
  const [resZoom, setResZoom] = createSignal(1); // zoom the bitmaps are rendered for (debounced)
  const [current, setCurrent] = createSignal(1);
  const [visible, setVisible] = createSignal<Set<number>>(new Set([0, 1]));
  const pad = () => (p.mode === 'look' ? 24 : 10);

  onMount(() => {
    const ro = new ResizeObserver(() => setBox({ w: scroller.clientWidth, h: scroller.clientHeight }));
    ro.observe(scroller);
    onCleanup(() => ro.disconnect());
  });

  /** Fit-width size of page 1 at 100%; every page scales by its own width relative to it. */
  const fitW = createMemo(() => {
    const pages = info()?.pages;
    const { w, h } = box();
    if (!pages?.length || !w) return 0;
    const avail = Math.max(120, w - pad() * 2);
    if (p.mode === 'pane') return avail;
    // Quick Look: whole first page in view when it fits (slides, single pages), else comfortable reading width.
    const [pw, ph] = pages[0];
    const byHeight = ((h - pad() * 2) * pw) / ph;
    // Landscape pages (slides): one whole page at a time.
    if (pw > ph) return Math.min(avail, byHeight);
    return Math.min(avail, Math.max(byHeight, Math.min(avail, 820)));
  });
  const layout = createMemo(() => {
    const pages = info()?.pages ?? [];
    const base = pages[0]?.[0] || 1;
    const scale = (fitW() / base) * zoom();
    let y = pad();
    return pages.map(([w, h]) => {
      const r = { w: Math.round(w * scale), h: Math.round(h * scale), y };
      y += r.h + GAP;
      return r;
    });
  });
  const dpr = () => window.devicePixelRatio || 1;

  // Lazy rendering: only pages within a screen of the viewport get bitmaps.
  createEffect(on(layout, () => {
    const io = new IntersectionObserver((entries) => {
      setVisible((prev) => {
        const next = new Set(prev);
        for (const e of entries) {
          const i = Number((e.target as HTMLElement).dataset.i);
          if (e.isIntersecting) next.add(i); else next.delete(i);
        }
        return next;
      });
    }, { root: scroller, rootMargin: '100% 0px' });
    queueMicrotask(() => scroller.querySelectorAll('.pdf-page').forEach((el, i) => { (el as HTMLElement).dataset.i = String(i); io.observe(el); }));
    onCleanup(() => io.disconnect());
  }));

  let resTimer = 0;
  createEffect(on(zoom, (z) => { clearTimeout(resTimer); resTimer = window.setTimeout(() => setResZoom(z), 160); }, { defer: true }));
  onCleanup(() => clearTimeout(resTimer));

  const srcFor = (i: number, cssW: number) => {
    if (!visible().has(i)) return null;
    const w = snap(cssW * (resZoom() / zoom()) * dpr());
    return pageUrl(p.path, i, w, p.modified);
  };

  const onScroll = () => {
    const mid = scroller.scrollTop + scroller.clientHeight * 0.4;
    const l = layout();
    let lo = 0, hi = l.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (l[m].y <= mid) lo = m; else hi = m - 1; }
    setCurrent(lo + 1);
  };

  /** Zoom around a point (viewport coords inside the scroller) so what's under it stays put. */
  const zoomTo = (z: number, ax = scroller.clientWidth / 2, ay = scroller.clientHeight / 2) => {
    z = Math.min(5, Math.max(0.25, z));
    const k = z / zoom();
    if (k === 1) return;
    const x = scroller.scrollLeft + ax, y = scroller.scrollTop + ay;
    setZoom(z);
    scroller.scrollLeft = x * k - ax;
    scroller.scrollTop = y * k - ay;
  };
  const step = (dir: 1 | -1) => {
    const z = zoom();
    const next = dir > 0 ? ZOOMS.find((s) => s > z + 0.001) : [...ZOOMS].reverse().find((s) => s < z - 0.001);
    zoomTo(next ?? z);
  };
  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = scroller.getBoundingClientRect();
    zoomTo(zoom() * Math.exp(-e.deltaY * 0.0022), e.clientX - r.left, e.clientY - r.top);
  };
  const onKey = (e: KeyboardEvent) => {
    if (!(e.ctrlKey || p.mode === 'look') || e.altKey) return;
    if (e.key === '+' || e.key === '=') { e.preventDefault(); step(1); }
    else if (e.key === '-') { e.preventDefault(); step(-1); }
    else if (e.key === '0') { e.preventDefault(); zoomTo(1); }
    else if (p.mode === 'look' && (e.key === 'PageDown' || e.key === 'PageUp')) {
      e.preventDefault();
      const l = layout(), i = current() - 1 + (e.key === 'PageDown' ? 1 : -1);
      if (l[i]) scroller.scrollTo({ top: l[i].y - pad(), behavior: 'smooth' });
    }
  };
  onMount(() => window.addEventListener('keydown', onKey));
  onCleanup(() => window.removeEventListener('keydown', onKey));

  const total = () => info()?.pages.length ?? 0;
  const contentW = () => Math.max(...layout().map((l) => l.w), 0) + pad() * 2;

  return (
    <div class="pdf-wrap">
      <div class="pdf-scroll" ref={scroller} onScroll={onScroll} onWheel={onWheel}>
        <div class="pdf-pages" style={{ padding: `${pad()}px`, gap: `${GAP}px`, 'min-width': `max(100%, ${contentW()}px)` }}>
          <For each={layout()}>{(l, i) => <Page w={l.w} h={l.h} src={srcFor(i(), l.w)} />}</For>
        </div>
      </div>
      <div class="pv-code-foot pdf-foot">
        <span class="pv-code-lang">{p.label ?? 'PDF'}</span>
        <Show when={total()}><span class="num">Page {current()} of {total()}</span></Show>
        <span class="pdf-zoom">
          <button class="btn btn-icon btn-sm" aria-label="Zoom out" onClick={() => step(-1)}><Icon name="minus" size={12} /></button>
          <button class="pdf-zoom-val num" title="Fit width" onClick={() => zoomTo(1)}>{Math.round(zoom() * 100)}%</button>
          <button class="btn btn-icon btn-sm" aria-label="Zoom in" onClick={() => step(1)}><Icon name="plus" size={12} /></button>
        </span>
      </div>
    </div>
  );
}
