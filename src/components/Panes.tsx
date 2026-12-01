// The view area: one tab, or two side by side (split view). Each side is a full explorer;
// the toolbar, search box and status bar follow the focused side.
import { createEffect, For, JSX, on, onMount, Show } from 'solid-js';
import { dropTabOnView } from '../commands/actions';
import { tip } from '../commands/registry';
import { Icon } from '../lib/icons';
import { animate } from '../lib/motion';
import { setSettings, settings } from '../state/settings';
import { iconForPath } from '../state/system';
import { lift, startTabDrag, tabDropHandler } from '../state/tabdrag';
import { activate, activeId, closeSplit, currentDir, pageIcon, panes, splitShowing, Tab, tabTitle } from '../state/tabs';
import { viewOf } from '../state/ui';
import { FileView } from './FileView';
import { GrepView } from './GrepView';
import { Home } from './Home';
import { Recent } from './Recent';
import { SearchStrip } from './SearchStrip';
import { Storage } from './Storage';
import { ToolPage } from './tools/ToolPage';

tabDropHandler.drop = dropTabOnView;

/** Whatever a tab shows: a page (Home, Storage, Recent) or a folder / search. */
export function TabView(p: { tab: Tab }) {
  const t = p.tab;
  const page = () => (t.search() ? null : t.loc().kind);
  return (
    <Show when={page() !== 'home'} fallback={<Home />}>
      <Show when={page() !== 'storage'} fallback={<Storage />}>
        <Show when={page() !== 'recent'} fallback={<Recent />}>
          <Show when={page() !== 'tool'} fallback={<ToolPage tab={t} />}>
            <Show when={t.search()?.content} fallback={<FileView tab={t} />}>
              <div class="grep-wrap"><SearchStrip tab={t} /><GrepView tab={t} /></div>
            </Show>
          </Show>
        </Show>
      </Show>
    </Show>
  );
}

const tabIcon = (t: Tab) => (t.search() ? 'search' : currentDir(t) ? iconForPath(currentDir(t)!) : pageIcon(t.loc()));

function PaneHeader(p: { tab: Tab; side: 'left' | 'right' }) {
  const focused = () => activeId() === p.tab.id;
  const dir = () => currentDir(p.tab);
  return (
    <div class="pane-head" classList={{ focused: focused() }} onPointerDown={(e) => { if (e.button === 0 && !(e.target as HTMLElement).closest('button')) startTabDrag(e, p.tab, null, null); }}
      data-tip={dir() ?? undefined}>
      <Icon name={tabIcon(p.tab)} size={14} />
      <span class="pane-title">{p.tab.search() ? `Search: ${p.tab.search()!.query || '…'}` : tabTitle(p.tab)}</span>
      <Show when={dir()}><span class="pane-path">{dir()}</span></Show>
      <span class="flex" />
      <button class="btn btn-icon btn-sm" data-tip={tip('view.split', 'Close split view')} aria-label="Close split view"
        onClick={() => { activate(p.tab.id); closeSplit(); }}><Icon name="close" size={12} /></button>
    </div>
  );
}

function Splitter(p: { host: () => HTMLDivElement }) {
  const start = (e: PointerEvent) => {
    e.preventDefault();
    const r = p.host().getBoundingClientRect();
    const minFrac = Math.min(0.45, 260 / r.width);
    const move = (ev: PointerEvent) => setSettings('splitRatio', Math.max(minFrac, Math.min(1 - minFrac, (ev.clientX - r.left) / r.width)));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.documentElement.classList.remove('col-resizing'); };
    document.documentElement.classList.add('col-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return <div class="pane-splitter" onPointerDown={start} onDblClick={() => setSettings('splitRatio', 0.5)} role="separator" aria-orientation="vertical" />;
}

/** Drop zones while a tab is pulled out of the strip: a soft panel glides to the half you'd drop on. */
function DropZones() {
  const label = () => {
    const l = lift();
    if (!l?.side) return '';
    return l.side === 'left' ? 'Open on the left' : 'Open on the right';
  };
  return (
    <Show when={lift()}>
      <div class="dropzones">
        <div class="dz-panel" classList={{ on: !!lift()?.side, right: lift()?.side === 'right' }}>
          <div class="dz-pill"><Icon name="split" size={14} />{label()}</div>
        </div>
      </div>
    </Show>
  );
}

/** Floating card that follows the pointer while a tab is lifted. */
export function TabLiftGhost() {
  return (
    <Show when={lift()}>{(l) => (
      <div class="tab-ghost" style={{ transform: `translate(${l().x - 40}px, ${l().y - 16}px)` }}>
        <Icon name={tabIcon(l().tab)} size={14} />
        <span>{tabTitle(l().tab)}</span>
      </div>
    )}</Show>
  );
}

function Pane(p: { tab: Tab; index: () => number; host: () => HTMLDivElement }): JSX.Element {
  let el!: HTMLDivElement;
  const side = () => (p.index() === 0 ? 'left' : 'right') as 'left' | 'right';
  const grow = () => (!splitShowing() ? 1 : side() === 'left' ? settings.splitRatio : 1 - settings.splitRatio);
  onMount(() => {
    // Capture phase: the pane is focused before anything inside acts on "the active tab".
    el.addEventListener('pointerdown', () => { if (activeId() !== p.tab.id) activate(p.tab.id); }, true);
    // A side that appears slides in from its edge.
    if (splitShowing()) {
      const dx = side() === 'right' ? 18 : -18;
      animate(el, [{ opacity: 0, transform: `translateX(${dx}px)` }, { opacity: 1, transform: 'none' }], 'pane');
    }
  });
  // The side that stays settles into its new width.
  createEffect(on(splitShowing, (s, prev) => {
    if (prev === undefined || s === prev) return;
    animate(el, [{ opacity: 0.6, transform: `translateX(${s && side() === 'right' ? 10 : s ? -10 : 0}px) scale(${s ? 1 : 0.995})` }, { opacity: 1, transform: 'none' }], 'pane');
  }, { defer: true }));
  return (
    <div ref={el} class="pane" classList={{ focused: splitShowing() && activeId() === p.tab.id }} style={{ 'flex-grow': grow() }}
      data-pane={p.tab.id}
      onFocusIn={() => { if (activeId() !== p.tab.id) activate(p.tab.id); }}>
      <Show when={splitShowing()}><PaneHeader tab={p.tab} side={side()} /></Show>
      <div class="pane-body"><TabView tab={p.tab} /></div>
    </div>
  );
}

export function Panes() {
  let host!: HTMLDivElement;
  // Keyboard focus follows the focused side when switching with the mouse on a tab.
  createEffect(on(activeId, (id) => { if (splitShowing()) queueMicrotask(() => { if (!document.activeElement?.closest('.pane')) viewOf(id).focus(); }); }, { defer: true }));
  return (
    <div ref={host} class="panes" classList={{ split: splitShowing() }}>
      <For each={panes()}>{(t, i) => (
        <>
          <Show when={i() === 1}><Splitter host={() => host} /></Show>
          <Pane tab={t} index={i} host={() => host} />
        </>
      )}</For>
      <DropZones />
    </div>
  );
}
