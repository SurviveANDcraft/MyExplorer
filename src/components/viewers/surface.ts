import { createEffect, onCleanup } from 'solid-js';
import { searchDropOpen } from '../../state/searches';
import { menu, paletteOpen, quickLook, quickLookClosing, settingsOpen } from '../../state/ui';

export interface SurfaceRect { x: number; y: number; w: number; h: number; visible: boolean }

/**
 * Keep a native child window (drawn above the webview) glued to `el`'s box.
 * Native windows can't be covered by DOM, so they hide whenever a DOM layer must show on top:
 * menus, the palette, settings — and, for the preview pane, Quick Look.
 */
export function trackSurface(el: () => HTMLElement | undefined, mode: 'pane' | 'look', place: (r: SurfaceRect) => void, enabled: () => boolean = () => true) {
  let last = '';
  let raf = 0;
  const covered = () => !!menu() || paletteOpen() || settingsOpen() || searchDropOpen()
    // Quick Look's fade-out can't carry a native window: the look surface hides at once, the pane's waits.
    || quickLookClosing() || (mode === 'pane' && quickLook());
  const update = () => {
    const node = el();
    if (!node) return;
    const dpr = window.devicePixelRatio || 1;
    const b = node.getBoundingClientRect();
    const r: SurfaceRect = {
      x: Math.round(b.left * dpr), y: Math.round(b.top * dpr),
      w: Math.round(b.width * dpr), h: Math.round(b.height * dpr),
      visible: enabled() && !covered() && node.isConnected && b.width > 4 && b.height > 4 && document.visibilityState === 'visible',
    };
    const key = `${r.x},${r.y},${r.w},${r.h},${r.visible}`;
    if (key === last) return;
    last = key;
    place(r);
  };
  /** Follow the box every frame for a moment (open/close animations, pane slide-ins). */
  const follow = (ms = 450) => {
    cancelAnimationFrame(raf);
    const end = performance.now() + ms;
    const tick = () => { update(); if (performance.now() < end) raf = requestAnimationFrame(tick); };
    tick();
  };
  createEffect(() => { covered(); enabled(); queueMicrotask(update); });
  const ro = new ResizeObserver(() => update());
  createEffect(() => { const n = el(); if (n) { ro.observe(n); follow(); } });
  const onResize = () => follow(200);
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', update);
  // Layout shifts elsewhere (pane resizer, sidebar toggles) move the box without resizing it.
  let queued = 0;
  const mo = new MutationObserver(() => { if (!queued) queued = requestAnimationFrame(() => { queued = 0; update(); }); });
  mo.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['style', 'class'] });
  onCleanup(() => {
    cancelAnimationFrame(raf);
    cancelAnimationFrame(queued);
    ro.disconnect();
    mo.disconnect();
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', update);
  });
  return { update, follow };
}
