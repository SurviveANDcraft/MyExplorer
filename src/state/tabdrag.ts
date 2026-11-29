// Dragging tabs: slide to reorder inside the strip (the others glide out of the way), or pull
// a tab down into the view to open it side by side. Pane headers lift the same way.
import { createSignal } from 'solid-js';
import { motionScale } from './settings';
import { activate, activeId, inSplit, moveTab, splitShowing, Tab, tabs } from './tabs';

export type Side = 'left' | 'right';
export interface Lift { tab: Tab; x: number; y: number; side: Side | null }
/** Set while a tab is pulled out of the strip (drives the floating card and the drop zones). */
export const [lift, setLift] = createSignal<Lift | null>(null);

/** Set by the view: what to do when a lifted tab is dropped on a side. */
export const tabDropHandler: { drop: (t: Tab, side: Side) => void } = { drop: () => {} };

/** Tab strip FLIP animations skip the next layout change (a drag already placed the tabs). */
export const flip = { skip: false };

const LIFT_PX = 26;
const GAP = 2;
const ms = (n: number) => n * motionScale();

function sideAt(x: number, y: number): Side | null {
  const host = document.querySelector<HTMLElement>('.panes');
  if (!host) return null;
  const r = host.getBoundingClientRect();
  if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
  return x < r.left + r.width / 2 ? 'left' : 'right';
}

/**
 * Start tracking a tab drag from pointerdown.
 * `el`/`strip`: the tab element and its strip (null when dragging from a pane header: lift only).
 */
export function startTabDrag(e: PointerEvent, tab: Tab, el: HTMLElement | null, strip: HTMLElement | null) {
  const sx = e.clientX, sy = e.clientY;
  const items = strip ? [...strip.querySelectorAll<HTMLElement>(':scope > .tab')] : [];
  const i0 = el ? items.indexOf(el) : -1;
  const rects = items.map((x) => x.getBoundingClientRect());
  const stripRect = strip?.getBoundingClientRect() ?? null;
  const w = i0 >= 0 ? rects[i0].width + GAP : 0;
  let mode: 'idle' | 'reorder' | 'lift' = 'idle';
  let target = i0;
  let dx = 0;

  const setShift = (on: boolean) => {
    items.forEach((it, j) => {
      if (j === i0) return;
      let s = 0;
      if (on && j > i0 && j <= target) s = -w;
      else if (on && j < i0 && j >= target) s = w;
      it.style.transform = s ? `translateX(${s}px)` : '';
    });
  };
  const enterReorder = () => {
    mode = 'reorder';
    activate(tab.id);
    setLift(null);
    document.documentElement.classList.remove('tab-lifting');
    strip?.classList.add('reordering');
    el?.classList.add('tab-dragging');
    el?.classList.remove('tab-lifted');
  };
  const enterLift = (x: number, y: number) => {
    mode = 'lift';
    target = i0;
    setShift(false);
    if (el) { el.style.transform = ''; el.classList.remove('tab-dragging'); el.classList.add('tab-lifted'); }
    document.documentElement.classList.add('tab-lifting');
    // Show what was on screen before the press: that's what the tab gets dropped next to.
    if (pressActivated && tabs().some((t) => t.id === before)) activate(before);
    setLift({ tab, x, y, side: sideAt(x, y) });
  };

  const move = (ev: PointerEvent) => {
    const mx = ev.clientX - sx, my = ev.clientY - sy;
    if (mode === 'idle') {
      if (Math.hypot(mx, my) < 5) return;
      try { (el ?? (e.target as HTMLElement)).setPointerCapture(e.pointerId); } catch { /* gone */ }
      if (strip && el && Math.abs(my) < LIFT_PX) enterReorder(); else enterLift(ev.clientX, ev.clientY);
    }
    const below = !stripRect || ev.clientY > stripRect.bottom + LIFT_PX;
    if (mode === 'reorder' && below) enterLift(ev.clientX, ev.clientY);
    else if (mode === 'lift' && strip && el && stripRect && ev.clientY < stripRect.bottom + 6) enterReorder();

    if (mode === 'reorder' && el) {
      const first = rects[0], last = rects[rects.length - 1];
      const r0 = rects[i0];
      dx = Math.max(first.left - r0.left, Math.min(last.right - r0.right, mx));
      el.style.transform = `translateX(${dx}px)`;
      const center = r0.left + dx + r0.width / 2;
      let t = 0;
      rects.forEach((r, j) => { if (j !== i0 && r.left + r.width / 2 < center) t++; });
      if (t !== target) { target = t; setShift(true); }
    } else if (mode === 'lift') {
      setLift({ tab, x: ev.clientX, y: ev.clientY, side: sideAt(ev.clientX, ev.clientY) });
    }
  };

  const finishReorder = (commit: boolean) => {
    if (!el || !strip) return;
    const released = el.getBoundingClientRect().left;
    const to = commit ? target : i0;
    strip.classList.add('settling');
    items.forEach((it) => (it.style.transform = ''));
    if (to !== i0) {
      flip.skip = true;
      // Order in the strip may include tabs not in `items` (none today), so map by id.
      const from = tabs().indexOf(tab);
      const dest = tabs().indexOf(tabs().find((x) => x.id === Number(items[to]?.dataset.tabId)) ?? tab);
      if (from >= 0 && dest >= 0) moveTab(from, dest);
    }
    const now = el.getBoundingClientRect().left;
    void strip.offsetWidth;
    strip.classList.remove('settling', 'reordering');
    el.classList.remove('tab-dragging');
    const d = released - now;
    if (d && motionScale()) el.animate([{ transform: `translateX(${d}px)` }, { transform: 'none' }], { duration: ms(170), easing: 'cubic-bezier(0.2, 0, 0, 1)' });
  };

  const up = (ev: PointerEvent) => {
    cleanup();
    if (mode === 'idle') activate(tab.id);
    else if (mode === 'reorder') finishReorder(true);
    else if (mode === 'lift') {
      const side = sideAt(ev.clientX, ev.clientY);
      endLift();
      if (side) tabDropHandler.drop(tab, side);
    }
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    cleanup();
    if (mode === 'reorder') finishReorder(false);
    else if (mode === 'lift') endLift();
  };
  const endLift = () => {
    setLift(null);
    document.documentElement.classList.remove('tab-lifting');
    el?.classList.remove('tab-lifted');
  };
  function cleanup() {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('keydown', key, true);
  }
  // Switch right away (snappy), except while a split is showing that this tab isn't part of:
  // then the split stays on screen so the tab can be dropped onto one of its sides.
  const before = activeId();
  const pressActivated = !!el && !(splitShowing() && !inSplit(tab.id)) && before !== tab.id;
  if (pressActivated) activate(tab.id);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('keydown', key, true);
}
