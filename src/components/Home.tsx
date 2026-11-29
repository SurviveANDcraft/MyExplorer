import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { goRecent, goStorage, openPath, revealPath } from '../commands/actions';
import { invoke, listen } from '../ipc/invoke';
import { baseName, fmtDate, fmtSize, parentOf, samePath } from '../lib/fs';
import { Icon } from '../lib/icons';
import { animate } from '../lib/motion';
import { trackDrag } from '../state/drag';
import { settings } from '../state/settings';
import {
  displayName, driveLabel, drives, frecentDirs, iconForPath, known, knownEntries, recentDownloads, recentFiles, refreshDownloads, refreshFrecent,
} from '../state/system';
import { MenuItem, openMenu, toastError } from '../state/ui';
import { FileIcon } from './FileIcon';

interface RecentItem { path: string; time: number; opened: boolean; downloaded: boolean }
type RecentFilter = 'all' | 'opened' | 'downloaded';

/** Files you opened and files that just downloaded, in one timeline. */
function recentItems(): RecentItem[] {
  const map = new Map<string, RecentItem>();
  for (const f of recentFiles()) map.set(f.path.toLowerCase(), { path: f.path, time: f.lastVisit, opened: true, downloaded: false });
  for (const d of recentDownloads()) {
    const k = d.path.toLowerCase();
    const cur = map.get(k);
    if (cur) { cur.downloaded = true; cur.time = Math.max(cur.time, d.time); }
    else map.set(k, { path: d.path, time: d.time, opened: false, downloaded: true });
  }
  return [...map.values()].sort((a, b) => b.time - a.time);
}

export function fileMenu(path: string): MenuItem[] {
  return [
    { label: 'Open', icon: 'external', run: () => openPath(path, false) },
    { label: 'Open file location', icon: 'folder', run: () => revealPath(path) },
    { label: 'Copy as path', icon: 'link', run: () => navigator.clipboard.writeText(`"${path}"`).catch((e) => toastError(e)) },
    { sep: true },
    { label: 'Properties', icon: 'info', run: () => invoke('show_properties', { paths: [path] }).catch((e) => toastError(e)) },
  ];
}

function RecentFiles() {
  const [filter, setFilter] = createSignal<RecentFilter>('all');
  const all = createMemo(recentItems);
  const hasBoth = () => all().some((x) => x.downloaded) && all().some((x) => x.opened);
  const list = createMemo(() => {
    const f = hasBoth() ? filter() : 'all';
    return all().filter((x) => f === 'all' || (f === 'opened' ? x.opened : x.downloaded)).slice(0, 16);
  });
  // Live: a download finishing while Home is open shows up right away.
  onMount(() => {
    const dir = known()?.downloads;
    if (!dir) return;
    invoke('watch_dir', { path: dir }).catch(() => {});
    let un = () => {};
    listen('fs:changed', ({ path }) => { if (samePath(path, dir)) refreshDownloads(400); }).then((u) => (un = u), () => {});
    onCleanup(() => { un(); invoke('unwatch_dir', { path: dir }).catch(() => {}); });
  });
  const seg = (v: RecentFilter, label: string) => <button classList={{ on: filter() === v }} onClick={() => setFilter(v)}>{label}</button>;
  return (
    <section>
      <div class="h-head">
        <h2>Recent files</h2>
        <Show when={hasBoth()}><div class="seg seg-sm">{seg('all', 'All')}{seg('opened', 'Opened')}{seg('downloaded', 'Downloaded')}</div></Show>
        <button class="btn btn-sm btn-text btn-accent" onClick={() => goRecent()}><Icon name="activity" size={14} />All recent changes</button>
      </div>
      <Show when={list().length} fallback={<div class="h-empty">Files you open or download will show up here.</div>}>
        <div class="h-recent" role="list">
          <For each={list()}>{(f) => (
            <button class="h-rec" role="listitem" title={f.path} onClick={() => openPath(f.path, false)}
              onPointerDown={(e) => { if (e.button === 0) trackDrag(e, () => ({ paths: [f.path], name: baseName(f.path), flags: 0 })); }}
              onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY, items: fileMenu(f.path) }); }}>
              <FileIcon name={baseName(f.path)} flags={0} path={f.path} size={20} extOnly />
              <span class="h-rec-name">
                <span class="h-rec-nm">{baseName(f.path)}</span>
                <Show when={f.downloaded && !f.opened}><span class="h-tag" title="Downloaded"><Icon name="download" size={12} />Downloaded</span></Show>
              </span>
              <span class="h-rec-dir">{parentOf(f.path)}</span>
              <span class="h-rec-time num">{fmtDate(f.time)}</span>
            </button>
          )}</For>
        </div>
      </Show>
    </section>
  );
}

function FolderTile(p: { path: string; label?: string; sub?: string }) {
  const menu = (e: MouseEvent) => {
    e.preventDefault();
    const items: MenuItem[] = [
      { label: 'Open', icon: 'external', run: () => openPath(p.path, true) },
      { label: 'Open in new tab', icon: 'tab', run: () => openPath(p.path, true, { newTab: true }) },
    ];
    openMenu({ x: e.clientX, y: e.clientY, items });
  };
  return (
    <button class="h-tile" data-drop={p.path} title={p.path} onClick={() => openPath(p.path, true)} onContextMenu={menu}
      onAuxClick={(e) => { if (e.button === 1) openPath(p.path, true, { newTab: true }); }}>
      <span class="h-tile-icon"><Icon name={iconForPath(p.path)} size={20} /></span>
      <span class="h-tile-text">
        <span class="h-tile-name">{p.label ?? displayName(p.path)}</span>
        <span class="h-tile-sub">{p.sub ?? parentOf(p.path) ?? ''}</span>
      </span>
    </button>
  );
}

export function Home() {
  let el!: HTMLDivElement;
  onMount(() => {
    refreshFrecent();
    animate(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }], 'nav');
  });
  const frequent = () => frecentDirs().filter((f) => !settings.pinned.some((p) => samePath(p, f.path))).slice(0, 8);
  return (
    <div class="home" ref={el}>
      <div class="home-inner">
        <h1 class="home-title">Home</h1>
        <Show when={settings.pinned.length || knownEntries().length}>
          <section>
            <h2>{settings.pinned.length ? 'Pinned' : 'Quick access'}</h2>
            <div class="h-grid">
              <For each={settings.pinned.length ? settings.pinned : knownEntries().map((k) => k.path)}>{(p) => <FolderTile path={p} />}</For>
            </div>
          </section>
        </Show>
        <Show when={frequent().length}>
          <section>
            <h2>Frequent folders</h2>
            <div class="h-grid">
              <For each={frequent()}>{(f) => <FolderTile path={f.path} />}</For>
            </div>
          </section>
        </Show>
        <RecentFiles />

        <section>
          <div class="h-head"><h2>Drives</h2><button class="btn btn-sm btn-text btn-accent" onClick={() => goStorage()}><Icon name="storage" size={14} />Analyze storage &amp; clean up</button></div>
          <div class="h-grid">
            <For each={drives()}>{(d) => {
              const used = d.total ? 1 - d.free / d.total : 0;
              return (
                <button class="h-tile h-drive" data-drop={d.path} onClick={() => openPath(d.path, true)}>
                  <span class="h-tile-icon"><Icon name="drive" size={20} /></span>
                  <span class="h-tile-text">
                    <span class="h-tile-name">{driveLabel(d)}</span>
                    <span class="h-bar"><span classList={{ warn: used > 0.9 }} style={{ transform: `scaleX(${used})` }} /></span>
                    <span class="h-tile-sub num">{fmtSize(d.free)} free of {fmtSize(d.total)}</span>
                  </span>
                </button>
              );
            }}</For>
          </div>
        </section>
      </div>
    </div>
  );
}
