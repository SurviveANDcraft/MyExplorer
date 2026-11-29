// Recent changes: every file created or edited on this PC in the last week, newest first,
// grouped by time. Bursts (an export, an unzip) fold into one row per folder.
import { createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from 'solid-js';
import { openPath, revealPath } from '../commands/actions';
import { invoke, listen } from '../ipc/invoke';
import type { SearchHit } from '../ipc/types';
import { baseName, fmtSize, kindOf, Kind, parentOf } from '../lib/fs';
import { Icon, IconName } from '../lib/icons';
import { animate } from '../lib/motion';
import { trackDrag } from '../state/drag';
import { displayName, known } from '../state/system';
import { newTab } from '../state/tabs';
import { openMenu } from '../state/ui';
import { FileIcon } from './FileIcon';
import { fileMenu } from './Home';

const DAYS = 7;
const LIMIT = 2000;
/** Files from one folder in one time group beyond this fold into a "more" row. */
const FOLD = 3;
const PAGE = 250;

type Filter = 'all' | 'docs' | 'image' | 'video' | 'audio' | 'code' | 'archive';
const FILTERS: [Filter, string, IconName][] = [
  ['all', 'All', 'activity'], ['docs', 'Documents', 'documents'], ['image', 'Images', 'image'], ['video', 'Videos', 'video'],
  ['audio', 'Music', 'music'], ['code', 'Code', 'fileText'], ['archive', 'Archives', 'archive'],
];
const DOCS = new Set<Kind>(['pdf', 'text', 'doc', 'sheet', 'slides']);
const matches = (f: Filter, k: Kind) => f === 'all' || (f === 'docs' ? DOCS.has(k) : f === k);

const hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

interface Group { key: string; label: string; rows: Row[] }
type Row = { kind: 'file'; hit: SearchHit } | { kind: 'more'; dir: string; hits: SearchHit[]; id: string };

function groupLabel(ms: number, now: number): [string, string] {
  const d = new Date(ms);
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const t0 = today.getTime();
  if (now - ms < 3600_000 && ms <= now) return ['hour', 'Last hour'];
  if (ms >= t0) { const h = new Date(ms); h.setMinutes(0, 0, 0); return [`h${h.getTime()}`, `Today, ${hourFmt.format(h)}`]; }
  if (ms >= t0 - 864e5) return ['y', 'Yesterday'];
  const day = new Date(ms); day.setHours(0, 0, 0, 0);
  return [`d${day.getTime()}`, dayFmt.format(d)];
}

/** Friendlier folder text: "Documents › Reports" instead of the full path under the user folder. */
function folderText(dir: string) {
  const home = known()?.home;
  if (home && dir.toLowerCase().startsWith(home.toLowerCase() + '\\')) return dir.slice(home.length + 1).split('\\').join(' › ');
  return dir;
}

export function Recent() {
  let el!: HTMLDivElement;
  const [hits, setHits] = createSignal<SearchHit[] | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [filter, setFilter] = createSignal<Filter>('all');
  const [open, setOpen] = createSignal<Set<string>>(new Set());
  const [limit, setLimit] = createSignal(PAGE);
  const [now, setNow] = createSignal(Date.now());

  let busy = false, again = false, last = 0, timer = 0;
  async function load() {
    if (busy) { again = true; return; }
    busy = true;
    last = Date.now();
    try {
      const r = await invoke('recent_changes', { since: Date.now() - DAYS * 864e5, limit: LIMIT });
      setNow(Date.now());
      setHits(r);
    } catch { setHits((h) => h ?? []); }
    finally {
      busy = false;
      setLoaded(true);
      if (again) { again = false; schedule(); }
    }
  }
  /** Live, but at most every few seconds: the index changes all the time. */
  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(load, Math.max(400, 3000 - (Date.now() - last)));
  }
  onMount(() => {
    load();
    animate(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }], 'nav');
    let un = () => {}, unStatus = () => {};
    listen('disk:changed', schedule).then((u) => (un = u), () => {});
    listen('index:status', () => { if (hits() === null) schedule(); }).then((u) => (unStatus = u), () => {});
    // Relative group labels ("Last hour") move on even when nothing changes.
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    onCleanup(() => { un(); unStatus(); clearTimeout(timer); clearInterval(tick); });
  });

  const counts = createMemo(() => {
    const c = new Map<Filter, number>();
    for (const h of hits() ?? []) {
      const k = kindOf(h.name, h.flags);
      for (const [f] of FILTERS) if (matches(f, k)) c.set(f, (c.get(f) ?? 0) + 1);
    }
    return c;
  });

  const groups = createMemo((): Group[] => {
    const f = filter();
    const n = now();
    const out: Group[] = [];
    let cur: Group | null = null;
    let byDir = new Map<string, SearchHit[]>();
    const flush = () => {
      if (!cur) return;
      // Keep time order, but fold each folder's burst at the place of its newest file.
      const seen = new Set<string>();
      const rows: Row[] = [];
      for (const r of cur.rows) {
        if (r.kind !== 'file') continue;
        const dir = parentOf(r.hit.path) ?? '';
        const all = byDir.get(dir)!;
        if (all.length <= FOLD + 1) { rows.push(r); continue; }
        if (seen.has(dir)) continue;
        seen.add(dir);
        for (const h of all.slice(0, FOLD)) rows.push({ kind: 'file', hit: h });
        rows.push({ kind: 'more', dir, hits: all.slice(FOLD), id: `${cur.key}|${dir.toLowerCase()}` });
      }
      cur.rows = rows;
      out.push(cur);
    };
    for (const h of hits() ?? []) {
      if (!matches(f, kindOf(h.name, h.flags))) continue;
      const [key, label] = groupLabel(h.modified, n);
      if (!cur || cur.key !== key) { flush(); cur = { key, label, rows: [] }; byDir = new Map(); }
      cur.rows.push({ kind: 'file', hit: h });
      const dir = parentOf(h.path) ?? '';
      const l = byDir.get(dir);
      if (l) l.push(h); else byDir.set(dir, [h]);
    }
    flush();
    return out;
  });

  /** Groups cut to the render budget (expanded folds count too). */
  const visible = createMemo(() => {
    let budget = limit();
    const o = open();
    const res: { g: Group; rows: Row[] }[] = [];
    let more = false;
    for (const g of groups()) {
      if (budget <= 0) { more = true; break; }
      const rows: Row[] = [];
      for (const r of g.rows) {
        if (budget <= 0) { more = true; break; }
        if (r.kind === 'more' && o.has(r.id)) { for (const h of r.hits) rows.push({ kind: 'file', hit: h }); budget -= r.hits.length; }
        else { rows.push(r); budget--; }
      }
      res.push({ g, rows });
    }
    return { groups: res, more };
  });
  const total = () => counts().get(filter()) ?? 0;

  const expand = (id: string) => setOpen((s) => new Set(s).add(id));

  function FileRow(p: { hit: SearchHit }) {
    const h = p.hit;
    const dir = parentOf(h.path) ?? '';
    return (
      <button class="rc-row" title={h.path} onClick={() => openPath(h.path, false)}
        onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); newTab({ kind: 'dir', path: dir }, { activate: false }); } }}
        onPointerDown={(e) => { if (e.button === 0) trackDrag(e, () => ({ paths: [h.path], name: h.name, flags: h.flags })); }}
        onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY, items: fileMenu(h.path) }); }}>
        <FileIcon name={h.name} flags={h.flags} path={h.path} size={20} extOnly />
        <span class="rc-name">{h.name}</span>
        <span class="rc-dir" onClick={(e) => { e.stopPropagation(); revealPath(h.path); }} title={`Show in ${displayName(dir)}`}>{folderText(dir)}</span>
        <span class="rc-size num">{fmtSize(h.size)}</span>
        <span class="rc-time num">{timeFmt.format(new Date(h.modified))}</span>
      </button>
    );
  }

  return (
    <div class="home recent" ref={el}>
      <div class="home-inner">
        <div class="rc-head">
          <div>
            <h1 class="home-title">Recent changes</h1>
            <div class="rc-sub">Files created or edited on this PC in the last {DAYS} days. App data, caches and build output are left out.</div>
          </div>
        </div>
        <div class="rc-filters" role="tablist">
          <For each={FILTERS}>{([f, label, icon]) => (
            <Show when={f === 'all' || counts().get(f)}>
              <button class="rc-chip" classList={{ on: filter() === f }} role="tab" aria-selected={filter() === f} onClick={() => { setFilter(f); setLimit(PAGE); }}>
                <Icon name={icon} size={14} />{label}<span class="rc-count num">{counts().get(f) ?? 0}</span>
              </button>
            </Show>
          )}</For>
        </div>
        <Switch>
          <Match when={hits() === null && loaded()}>
            <div class="rc-empty"><span class="spinner" />Indexing your drives. Recent changes appear here as soon as it's done.</div>
          </Match>
          <Match when={!loaded()}><div class="rc-skel"><For each={[0, 1, 2, 3, 4, 5]}>{(k) => <div class="sk-row" style={{ 'animation-delay': `${k * 60}ms`, width: `${80 - (k % 3) * 14}%` }} />}</For></div></Match>
          <Match when={total() === 0}>
            <div class="rc-empty"><Icon name="activity" size={18} />No {filter() === 'all' ? 'files' : FILTERS.find((x) => x[0] === filter())![1].toLowerCase()} changed in the last {DAYS} days.</div>
          </Match>
          <Match when>
            <For each={visible().groups}>{(v) => (
              <section class="rc-group">
                <h2>{v.g.label}</h2>
                <div class="rc-list">
                  <For each={v.rows}>{(r) => (
                    <Show when={r.kind === 'more' ? r : null} fallback={<FileRow hit={(r as { hit: SearchHit }).hit} />}>{(m) => (
                      <button class="rc-row rc-more" onClick={() => expand(m().id)}>
                        <span class="rc-more-icon"><Icon name="folder" size={16} /></span>
                        <span class="rc-name">{m().hits.length} more in {baseName(m().dir) || m().dir}</span>
                        <span class="rc-dir" onClick={(e) => { e.stopPropagation(); openPath(m().dir, true); }} title={`Open ${m().dir}`}>{folderText(m().dir)}</span>
                        <span class="rc-size" />
                        <span class="rc-time"><Icon name="chevronDown" size={14} /></span>
                      </button>
                    )}</Show>
                  )}</For>
                </div>
              </section>
            )}</For>
            <Show when={visible().more}>
              <button class="btn btn-text btn-accent rc-showmore" onClick={() => setLimit((l) => l + PAGE * 2)}>Show more</button>
            </Show>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
