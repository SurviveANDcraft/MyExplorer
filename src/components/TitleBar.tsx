import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import { dropTabOnView, duplicateTab, newTabHere } from '../commands/actions';
import { tip } from '../commands/registry';
import { IS_TAURI } from '../ipc/invoke';
import { Icon } from '../lib/icons';
import { motionScale } from '../state/settings';
import { iconForPath } from '../state/system';
import { flip, startTabDrag } from '../state/tabdrag';
import {
  activeId, closeSplit, closeTab, currentDir, hasClosedTabs, inSplit, reopenClosedTab, splitPartner, Tab, tabs, tabTitle,
} from '../state/tabs';
import { openMenu, toastError } from '../state/ui';

async function win() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

function TabItem(p: { tab: Tab; index: number }) {
  let el!: HTMLDivElement;
  const onDown = (e: PointerEvent) => {
    if (e.button === 1) { e.preventDefault(); closeTab(p.tab); return; }
    if (e.button !== 0 || (e.target as HTMLElement).closest('.tab-close')) return;
    startTabDrag(e, p.tab, el, el.parentElement);
  };
  const paired = () => inSplit(p.tab.id);
  const onMenu = (e: MouseEvent) => {
    e.preventDefault();
    openMenu({
      x: e.clientX, y: e.clientY, items: [
        { label: 'New tab', icon: 'plus', cmd: 'tab.new' },
        { label: 'Duplicate tab', icon: 'copy', run: () => duplicateTab(p.tab) },
        { label: 'Reopen closed tab', icon: 'undo', cmd: 'tab.reopen', run: reopenClosedTab, disabled: !hasClosedTabs() },
        { sep: true },
        paired()
          ? { label: 'Close split view', icon: 'split', run: closeSplit }
          : { label: 'Open in split view', icon: 'split', run: () => dropTabOnView(p.tab, 'right') },
        { sep: true },
        { label: 'Close tab', icon: 'close', run: () => closeTab(p.tab), shortcut: undefined },
        { label: 'Close other tabs', run: () => tabs().filter((t) => t !== p.tab).forEach(closeTab), disabled: tabs().length < 2 },
        { label: 'Close tabs to the right', run: () => tabs().slice(p.index + 1).forEach(closeTab), disabled: p.index === tabs().length - 1 },
      ],
    });
  };
  const dir = () => currentDir(p.tab);
  // Split pairs sit side by side in the strip and read as one joined tab.
  const joinR = () => paired() && tabs()[p.index + 1] === splitPartner(p.tab.id);
  const joinL = () => paired() && tabs()[p.index - 1] === splitPartner(p.tab.id);
  const pairActive = () => paired() && (activeId() === p.tab.id || activeId() === splitPartner(p.tab.id)?.id);
  return (
    <div ref={el} class="tab" classList={{ active: activeId() === p.tab.id, paired: paired(), 'join-r': joinR(), 'join-l': joinL(), 'pair-on': pairActive() }}
      data-tab-id={p.tab.id} data-drop={dir() ?? undefined}
      role="tab" aria-selected={activeId() === p.tab.id} title={dir() ?? tabTitle(p.tab)} onPointerDown={onDown} onContextMenu={onMenu}>
      <Icon name={p.tab.search() ? 'search' : dir() ? iconForPath(dir()!) : p.tab.loc().kind === 'storage' ? 'storage' : p.tab.loc().kind === 'recent' ? 'activity' : 'home'} />
      <span class="tab-title">{p.tab.search() ? `Search: ${p.tab.search()!.query || '…'}` : tabTitle(p.tab)}</span>
      <button class="tab-close" title={tip('tab.close', 'Close tab')} onClick={() => closeTab(p.tab)}><Icon name="close" size={12} /></button>
    </div>
  );
}

/** Tabs glide to their new places whenever the order changes (open, close, pair, reopen). */
function useTabFlip(strip: () => HTMLElement | undefined) {
  let last = new Map<string, number>();
  const measure = () => {
    const m = new Map<string, number>();
    strip()?.querySelectorAll<HTMLElement>(':scope > .tab').forEach((x) => m.set(x.dataset.tabId!, x.getBoundingClientRect().left));
    return m;
  };
  createEffect(on(() => tabs().map((t) => t.id).join(','), () => {
    const prev = last;
    queueMicrotask(() => {
      const now = measure();
      last = now;
      if (flip.skip) { flip.skip = false; return; }
      const k = motionScale();
      if (!k) return;
      strip()?.querySelectorAll<HTMLElement>(':scope > .tab').forEach((x) => {
        const id = x.dataset.tabId!;
        const before = prev.get(id);
        const after = now.get(id)!;
        if (before === undefined) {
          if (prev.size) x.animate([{ opacity: 0, transform: 'scale(0.92)' }, { opacity: 1, transform: 'none' }], { duration: 180 * k, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
        } else if (Math.abs(before - after) > 1) {
          x.animate([{ transform: `translateX(${before - after}px)` }, { transform: 'none' }], { duration: 200 * k, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
        }
      });
    });
  }));
  // Widths change with the window: keep the baseline fresh without animating.
  const onResize = () => { last = measure(); };
  window.addEventListener('resize', onResize);
  onCleanup(() => window.removeEventListener('resize', onResize));
}

export function TitleBar() {
  let strip: HTMLDivElement | undefined;
  useTabFlip(() => strip);
  const [maximized, setMaximized] = createSignal(false);
  let unlisten = () => {};
  onCleanup(() => unlisten());
  onMount(async () => {
    if (!IS_TAURI) return;
    try {
      const w = await win();
      setMaximized(await w.isMaximized());
      unlisten = await w.onResized(async () => setMaximized(await w.isMaximized()));
    } catch { /* window API unavailable: keep default icon */ }
  });
  const act = (f: (w: Awaited<ReturnType<typeof win>>) => Promise<void>) => async () => {
    if (IS_TAURI) try { await f(await win()); } catch (e) { toastError(e, 'Window action failed'); }
  };
  return (
    <header class="titlebar" data-tauri-drag-region>
      <div ref={strip} class="tabs" role="tablist" data-tauri-drag-region>

        <For each={tabs()}>{(t, i) => <TabItem tab={t} index={i()} />}</For>
        <button class="tab-new" title={tip('tab.new')} onClick={newTabHere}><Icon name="plus" /></button>
      </div>
      <div class="drag-fill" data-tauri-drag-region />
      <Show when={IS_TAURI}>
        <div class="winctl">
          <button title="Minimize" onClick={act((w) => w.minimize())}>
            <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5.5h10" stroke="currentColor" /></svg>
          </button>
          <button title={maximized() ? 'Restore down' : 'Maximize'} onClick={act((w) => w.toggleMaximize())}>
            <Show when={maximized()} fallback={<svg width="10" height="10" viewBox="0 0 10 10"><rect x=".5" y=".5" width="9" height="9" rx="1" fill="none" stroke="currentColor" /></svg>}>
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"><rect x=".5" y="2.5" width="7" height="7" rx="1" /><path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" /></svg>
            </Show>
          </button>
          <button class="winctl-close" title="Close" onClick={act((w) => w.close())}>
            <svg width="10" height="10" viewBox="0 0 10 10"><path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" /></svg>
          </button>
        </div>
      </Show>
    </header>
  );
}
