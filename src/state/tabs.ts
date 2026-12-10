import { Accessor, batch, createSignal, Setter } from 'solid-js';
import { invoke, IS_TAURI } from '../ipc/invoke';
import type { AppError, DirListing, SearchHit, Sort } from '../ipc/types';
import { baseName, extOf, isDir, join, parentOf, samePath } from '../lib/fs';
import { folderView, FolderView, rememberFolderView, settings } from './settings';
import { displayName, ensureTypeNames, refreshFrecent } from './system';
import { cancelGrep, runGrep } from './grep';
import { noteSearch } from './searches';
import { searchContent, toastError, viewOf, viewTarget } from './ui';
import type { IconName } from '../lib/icons';
import { toolAt, toolById } from '../tools/registry';

export interface Model {
  dir: string | null;
  count: number;
  names: string[]; sizes: number[]; modified: number[]; flags: number[];
  paths: string[] | null;   // search results carry full paths
}
export const emptyModel = (dir: string | null = null): Model => ({ dir, count: 0, names: [], sizes: [], modified: [], flags: [], paths: null });
export const pathAt = (m: Model, i: number) => (m.paths ? m.paths[i] : join(m.dir!, m.names[i]));

export type Loc = { kind: 'home' } | { kind: 'storage' } | { kind: 'recent' } | { kind: 'dir'; path: string }
  /** A tool page (see tools/registry.ts), optionally opened on a file. */
  | { kind: 'tool'; id: string; path: string | null };
/** Pages that aren't folders (no listing, no sort/view). */
export const isPage = (l: Loc) => l.kind !== 'dir';
/** A search the user left by opening a result: brought back as it was on Back / Esc. */
interface HistSearch { state: SearchState; sort: Sort | null; hits: SearchHit[]; meta: SearchMeta | null; selPaths: string[]; focusPath: string | null }
interface Hist { loc: Loc; sel: string[]; scroll: number; search?: HistSearch }
export type Status = 'ready' | 'pending' | 'loading' | 'error';
/** content: search inside files (see state/grep.ts) instead of names. */
export interface SearchState { query: string; everywhere: boolean; kind: string; date: string; size: string; content?: boolean; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean }
export interface SearchMeta { total: number; tookMs: number; partial: boolean; terms: string[]; pending: boolean; scanned?: number }

export interface Tab {
  id: number;
  loc: Accessor<Loc>; setLoc: Setter<Loc>;
  back: Hist[]; fwd: Hist[]; hist: Accessor<number>; setHist: Setter<number>;
  model: Accessor<Model>; setModel: Setter<Model>;
  status: Accessor<Status>; setStatus: Setter<Status>;
  error: Accessor<AppError | null>; setError: Setter<AppError | null>;
  view: Accessor<FolderView>; setView: Setter<FolderView>;
  sel: Set<number>; selV: Accessor<number>; setSelV: Setter<number>;
  anchor: number;
  focus: Accessor<number>; setFocus: Setter<number>;
  navSeq: Accessor<{ n: number; dir: 'fwd' | 'back' | 'none' }>; setNavSeq: Setter<{ n: number; dir: 'fwd' | 'back' | 'none' }>;
  search: Accessor<SearchState | null>; setSearch: Setter<SearchState | null>;
  searchMeta: Accessor<SearchMeta | null>; setSearchMeta: Setter<SearchMeta | null>;
  searchSort: Accessor<Sort | null>; setSearchSort: Setter<Sort | null>;
  renaming: Accessor<number>; setRenaming: Setter<number>;
  scroll: number;
  token: number; reqId: number; watched: string | null;
  pendingSel: string[] | null; pendingFocusIndex: number; pendingRename: boolean;
  rawHits: SearchHit[];
}

let nextId = 1;
function createTab(loc: Loc): Tab {
  const s = <T,>(v: T, eq?: false) => createSignal<T>(v, eq === false ? { equals: false } : undefined);
  const [l, setLoc] = s<Loc>(loc);
  const [hist, setHist] = s(0);
  const [model, setModel] = s<Model>(emptyModel());
  const [status, setStatus] = s<Status>('ready');
  const [error, setError] = s<AppError | null>(null);
  const [view, setView] = s<FolderView>(folderView(loc.kind === 'dir' ? loc.path : null));
  const [selV, setSelV] = s(0);
  const [focus, setFocus] = s(-1);
  const [navSeq, setNavSeq] = s({ n: 0, dir: 'none' as 'fwd' | 'back' | 'none' });
  const [search, setSearch] = s<SearchState | null>(null);
  const [searchMeta, setSearchMeta] = s<SearchMeta | null>(null);
  const [searchSort, setSearchSort] = s<Sort | null>(null);
  const [renaming, setRenaming] = s(-1);
  return {
    id: nextId++, loc: l, setLoc, back: [], fwd: [], hist, setHist, model, setModel, status, setStatus, error, setError, view, setView,
    sel: new Set(), selV, setSelV, anchor: -1, focus, setFocus, navSeq, setNavSeq, search, setSearch, searchMeta, setSearchMeta,
    searchSort, setSearchSort, renaming, setRenaming, scroll: 0, token: 0, reqId: 0, watched: null, pendingSel: null, pendingFocusIndex: -1,
    pendingRename: false, rawHits: [],
  };
}

const [tabs, setTabs] = createSignal<Tab[]>([]);
const [activeId, setActiveId] = createSignal(0);
export { tabs, setTabs, activeId };
export const activeTab = (): Tab => tabs().find((t) => t.id === activeId()) ?? tabs()[0];
export const tabById = (id: number | null | undefined) => (id == null ? undefined : tabs().find((t) => t.id === id));
viewTarget.id = () => activeTab()?.id ?? 0;
export const currentDir = (t: Tab = activeTab()) => { const l = t.loc(); return l.kind === 'dir' ? l.path : null; };

export function tabTitle(t: Tab) {
  const l = t.loc();
  if (l.kind === 'tool') return l.path ? baseName(l.path) : toolById(l.id)?.label ?? 'Tool';
  return l.kind === 'home' ? 'Home' : l.kind === 'storage' ? 'Storage' : l.kind === 'recent' ? 'Recent changes' : displayName(l.path);
}
/** Icon for what a tab shows when it isn't a folder or a search. */
export function pageIcon(l: Loc): IconName {
  return l.kind === 'home' ? 'home' : toolAt(l)?.icon ?? 'home';
}
const sameLoc = (a: Loc, b: Loc) => a.kind === b.kind && (
  a.kind === 'dir' ? samePath(a.path, (b as { path: string }).path)
    : a.kind === 'tool' ? a.id === (b as typeof a).id && (a.path === (b as typeof a).path || samePath(a.path, (b as typeof a).path))
      : true);

// ── Split view ───────────────────────────────────────────────────────────────
/** Two tabs shown side by side. Visible while either of them is the active tab. */
export interface Split { a: number; b: number }
const [split, setSplitSig] = createSignal<Split | null>(null);
export { split };
export const splitPartner = (id: number): Tab | undefined => {
  const s = split();
  return s ? tabById(s.a === id ? s.b : s.b === id ? s.a : null) : undefined;
};
export const inSplit = (id: number) => { const s = split(); return !!s && (s.a === id || s.b === id); };
/** Tabs on screen, left to right: the split pair when the active tab is in it, else just the active tab. */
export function panes(): Tab[] {
  const act = activeTab();
  const s = split();
  if (act && s && (s.a === act.id || s.b === act.id)) {
    const a = tabById(s.a), b = tabById(s.b);
    if (a && b) return [a, b];
  }
  return act ? [act] : [];
}
export const splitShowing = () => panes().length === 2;
/** Show `left` and `right` side by side, focusing `focus`. Replaces any previous split. */
export function setSplit(left: Tab, right: Tab, focus: Tab = left) {
  if (left === right) return;
  batch(() => {
    setSplitSig({ a: left.id, b: right.id });
    // Keep the pair next to each other in the tab strip.
    setTabs((l) => {
      const rest = l.filter((t) => t !== right);
      const i = rest.indexOf(left);
      return [...rest.slice(0, i + 1), right, ...rest.slice(i + 1)];
    });
    activate(focus.id);
  });
}
export function closeSplit() { setSplitSig(null); }
/** Most recently active tab other than `t` (real usage order). */
export function previousTab(t: Tab): Tab | undefined {
  for (let i = mru.length - 1; i >= 0; i--) { const x = tabById(mru[i]); if (x && x !== t) return x; }
  return tabs().find((x) => x !== t);
}
const mru: number[] = [];
function touchMru(id: number) {
  const i = mru.indexOf(id);
  if (i >= 0) mru.splice(i, 1);
  mru.push(id);
  if (mru.length > 50) mru.shift();
}

export function newTab(loc: Loc, opts: { activate?: boolean; after?: Tab; at?: number; record?: boolean } = {}) {
  const t = createTab(loc);
  setTabs((list) => {
    if (opts.at != null) { const i = Math.max(0, Math.min(opts.at, list.length)); return [...list.slice(0, i), t, ...list.slice(i)]; }
    const i = opts.after ? list.indexOf(opts.after) : -1;
    return i < 0 ? [...list, t] : [...list.slice(0, i + 1), t, ...list.slice(i + 1)];
  });
  if (opts.activate !== false) activate(t.id);
  if (loc.kind === 'dir') { watch(t, loc.path); loadDir(t, loc.path, 'nav'); if (opts.record !== false) recordVisit(loc.path); }
  return t;
}
export function activate(id: number) {
  touchMru(id);
  setActiveId(id);
}

// ── Closing / reopening ──────────────────────────────────────────────────────
interface Closed { loc: Loc; index: number; back: Hist[]; fwd: Hist[]; scroll: number; sel: string[] }
const closed: Closed[] = [];
const [closedV, setClosedV] = createSignal(0);
export const hasClosedTabs = () => (closedV(), closed.length > 0);

/** Drop a tab without remembering it (replaced by a restore, …). */
export function discardTab(t: Tab) {
  const s = split();
  if (s && (s.a === t.id || s.b === t.id)) setSplitSig(null);
  watch(t, null);
  if (t.search()?.content) cancelGrep(t);
  const i = mru.indexOf(t.id);
  if (i >= 0) mru.splice(i, 1);
  setTabs((l) => l.filter((x) => x !== t));
}
export async function closeTab(t: Tab) {
  const list = tabs();
  if (list.length === 1) {
    if (IS_TAURI) { const { getCurrentWindow } = await import('@tauri-apps/api/window'); getCurrentWindow().close(); return; }
    navigate(t, { kind: 'home' });
    return;
  }
  const i = list.indexOf(t);
  closed.push({ loc: t.loc(), index: i, back: [...t.back], fwd: [...t.fwd], scroll: t.scroll, sel: snapshot(t).sel });
  if (closed.length > 25) closed.shift();
  setClosedV((v) => v + 1);
  const partner = splitPartner(t.id);
  const wasActive = activeId() === t.id;
  batch(() => {
    discardTab(t);
    // Closing one side of a split keeps the other side on screen.
    if (wasActive) activate((partner ?? previousTab(t) ?? list[i + 1] ?? list[i - 1]).id);
  });
}
/** Ctrl+Shift+T: bring back the last closed tab where it was, with its history. */
export function reopenClosedTab() {
  const c = closed.pop();
  if (!c) return false;
  setClosedV((v) => v + 1);
  const t = newTab(c.loc, { at: c.index, record: false });
  t.back.push(...c.back);
  t.fwd.push(...c.fwd);
  t.scroll = c.scroll;
  if (c.sel.length) t.pendingSel = c.sel;
  t.setHist((n) => n + 1);
  return true;
}
export function moveTab(from: number, to: number) {
  setTabs((l) => { const c = [...l]; const [t] = c.splice(from, 1); c.splice(to, 0, t); return c; });
}

function watch(t: Tab, path: string | null) {
  if (samePath(t.watched, path)) return;
  if (t.watched) invoke('unwatch_dir', { path: t.watched }).catch(() => {});
  t.watched = path;
  if (path) invoke('watch_dir', { path }).catch(() => {});
}
function recordVisit(path: string) {
  invoke('record_visit', { path, isDir: true }).then(refreshFrecent, () => {});
}

// ── Navigation ───────────────────────────────────────────────────────────────
function snapshot(t: Tab): Hist {
  const m = t.model();
  const sel: string[] = [];
  for (const i of t.sel) { if (sel.length >= 64) break; if (i < m.count) sel.push(m.names[i]); }
  const s = t.search();
  if (!s) return { loc: t.loc(), sel, scroll: t.scroll };
  const selPaths: string[] = [];
  for (const i of t.sel) { if (selPaths.length >= 64) break; if (i < m.count) selPaths.push(pathAt(m, i)); }
  const f = t.focus();
  const meta = t.searchMeta();
  return {
    loc: t.loc(), sel, scroll: t.scroll,
    search: { state: s, sort: t.searchSort(), hits: t.rawHits, meta: meta && { ...meta, pending: false }, selPaths, focusPath: f >= 0 && f < m.count ? pathAt(m, f) : null },
  };
}

export function navigate(t: Tab, loc: Loc, opts: { push?: boolean; dir?: 'fwd' | 'back'; sel?: string[]; scroll?: number; search?: HistSearch } = {}) {
  const cur = t.loc();
  const same = sameLoc(cur, loc);
  if (same && !t.search() && !opts.search) { if (loc.kind === 'dir') refresh(t); return; }
  if (t.search()?.content) cancelGrep(t);
  if (opts.push !== false && !same) { t.back.push(snapshot(t)); if (t.back.length > 100) t.back.shift(); t.fwd.length = 0; }
  t.setHist((n) => n + 1);
  t.setRenaming(-1);
  t.pendingSel = opts.sel ?? null;
  t.pendingFocusIndex = -1;
  t.scroll = opts.scroll ?? 0;
  batch(() => {
    t.setSearch(null);
    t.setSearchMeta(null);
    t.setLoc(loc);
    t.setError(null);
  });
  if (opts.search) { restoreSearch(t, opts.search, opts.dir ?? 'fwd'); return; }
  if (loc.kind !== 'dir') {
    t.token++;
    watch(t, null);
    batch(() => { t.setStatus('ready'); t.setModel(emptyModel()); t.sel.clear(); t.setSelV((v) => v + 1); });
    return;
  }
  t.setView(folderView(loc.path));
  watch(t, loc.path);
  recordVisit(loc.path);
  loadDir(t, loc.path, 'nav', opts.dir ?? 'fwd');
}
export const openDir = (path: string, t: Tab = activeTab()) => navigate(t, { kind: 'dir', path });

export function goBack(t: Tab) {
  const h = t.back.pop();
  if (!h) return;
  t.fwd.push(snapshot(t));
  navigate(t, h.loc, { push: false, dir: 'back', sel: h.sel, scroll: h.scroll, search: h.search });
}
export function goForward(t: Tab) {
  const h = t.fwd.pop();
  if (!h) return;
  t.back.push(snapshot(t));
  navigate(t, h.loc, { push: false, dir: 'fwd', sel: h.sel, scroll: h.scroll, search: h.search });
}
/**
 * Esc in the file list: step back out of where Space/Enter took you. A folder opened from search
 * results returns to those results; otherwise up one level (search results: back to the folder).
 */
export function goOut(t: Tab) {
  if (!t.search() && t.back[t.back.length - 1]?.search) { goBack(t); return true; }
  if (!t.search() && !currentDir(t)) return false;
  goUp(t);
  return true;
}
export function goUp(t: Tab) {
  const d = currentDir(t);
  if (t.search()) { exitSearch(t); return; }
  if (!d) return;
  const p = parentOf(d);
  if (p) navigate(t, { kind: 'dir', path: p }, { dir: 'back', sel: [baseName(d)] });
  else navigate(t, { kind: 'home' }, { dir: 'back' });
}
export function refresh(t: Tab) {
  if (t.search()) { runSearch(t); return; }
  const d = currentDir(t);
  if (d) loadDir(t, d, 'refresh');
}

async function loadDir(t: Tab, path: string, mode: 'nav' | 'refresh', dir: 'fwd' | 'back' | 'none' = 'none') {
  const token = ++t.token;
  if (mode === 'nav') t.setStatus('pending');
  const timer = setTimeout(() => { if (token === t.token && mode === 'nav') t.setStatus('loading'); }, 150);
  try {
    const l = await invoke('list_dir', { path, sort: t.view().sort, showHidden: settings.showHidden });
    if (token !== t.token || t.search()) return;
    applyModel(t, fromListing(l), mode, dir);
  } catch (e) {
    if (token !== t.token) return;
    const err = e as AppError;
    if (mode === 'nav') {
      batch(() => { t.setModel(emptyModel(path)); t.setError(err); t.setStatus('error'); t.sel.clear(); t.setSelV((v) => v + 1); t.setNavSeq((s) => ({ n: s.n + 1, dir })); });
    }
    toastError(err, mode === 'nav' ? `Couldn't open ${displayName(path)}` : `Couldn't refresh ${displayName(path)}`);
  } finally {
    clearTimeout(timer);
  }
}

function fromListing(l: DirListing): Model {
  ensureTypeNames(l.names, l.flags);
  return { dir: l.path, count: l.names.length, names: l.names, sizes: l.sizes, modified: l.modified, flags: l.flags, paths: null };
}

/** Tabs whose next listing comes from a sort change: land at the top, or centred on the selection. */
const sortJump = new WeakSet<Tab>();
function jumpAfterSort(t: Tab, focus: number) {
  const target = t.sel.size ? (t.sel.has(focus) ? focus : Math.min(...t.sel)) : -1;
  const v = viewOf(t.id);
  queueMicrotask(() => (target >= 0 ? v.center(target) : v.toTop()));
}

/** Items being deleted (lowercase paths): kept out of listings while their job runs, so a
 *  refresh mid-delete never brings them back. Failed items reappear when the job ends. */
const deleting = new Set<string>();
export function markDeleting(paths: string[], on: boolean) {
  for (const p of paths) { if (on) deleting.add(p.toLowerCase()); else deleting.delete(p.toLowerCase()); }
}
function withoutDeleting(m: Model): Model {
  if (!deleting.size || !m.count) return m;
  let gone: (i: number) => boolean;
  if (m.paths) {
    const ps = m.paths;
    // The item or any folder above it.
    gone = (i) => {
      for (let p: string | null = ps[i]; p; p = parentOf(p)) if (deleting.has(p.toLowerCase())) return true;
      return false;
    };
  } else {
    const dir = (m.dir ?? '').toLowerCase();
    const names = new Set([...deleting].filter((p) => samePath(parentOf(p), dir)).map((p) => baseName(p).toLowerCase()));
    if (!names.size) return m;
    gone = (i) => names.has(m.names[i].toLowerCase());
  }
  const keep: number[] = [];
  for (let i = 0; i < m.count; i++) if (!gone(i)) keep.push(i);
  if (keep.length === m.count) return m;
  const pick = <T,>(a: T[]) => keep.map((i) => a[i]);
  return { ...m, count: keep.length, names: pick(m.names), sizes: pick(m.sizes), modified: pick(m.modified), flags: pick(m.flags), paths: m.paths ? pick(m.paths) : null };
}

function applyModel(t: Tab, m: Model, mode: 'nav' | 'refresh', dir: 'fwd' | 'back' | 'none') {
  m = withoutDeleting(m);
  const jump = sortJump.has(t);
  sortJump.delete(t);
  const old = t.model();
  let want: Set<string> | null = null;
  let focusName: string | null = null;
  let renameName: string | null = null;
  if (mode === 'refresh') {
    if (t.sel.size) want = new Set([...t.sel].filter((i) => i < old.count).map((i) => old.names[i].toLowerCase()));
    const f = t.focus();
    if (f >= 0 && f < old.count) focusName = old.names[f].toLowerCase();
    const r = t.renaming();
    if (r >= 0 && r < old.count) renameName = old.names[r].toLowerCase();
  }
  if (t.pendingSel) {
    want = new Set(t.pendingSel.map((s) => s.toLowerCase()));
    focusName = t.pendingSel[0]?.toLowerCase() ?? null;
    t.pendingSel = null;
  }
  t.sel.clear();
  let focus = -1, rename = -1;
  if (want?.size || focusName || renameName) {
    for (let i = 0; i < m.count; i++) {
      const n = m.names[i].toLowerCase();
      if (want?.has(n)) t.sel.add(i);
      if (n === focusName) focus = i;
      if (n === renameName) rename = i;
    }
  }
  if (focus < 0 && t.sel.size) focus = Math.min(...t.sel);
  if (t.pendingFocusIndex >= 0 && !t.sel.size && m.count) {
    focus = Math.min(t.pendingFocusIndex, m.count - 1);
    t.sel.add(focus);
  }
  t.pendingFocusIndex = -1;
  const startRename = t.pendingRename && t.sel.size === 1;
  t.pendingRename = false;
  batch(() => {
    t.setModel(m);
    t.setStatus('ready');
    t.setError(null);
    t.setFocus(focus);
    t.anchor = focus;
    t.setSelV((v) => v + 1);
    t.setRenaming(startRename ? focus : rename);
    if (mode === 'nav') t.setNavSeq((s) => ({ n: s.n + 1, dir }));
  });
  if (jump) jumpAfterSort(t, focus);
  else if (focus >= 0 && (mode === 'nav' || startRename || t.sel.size)) queueMicrotask(() => viewOf(t.id).reveal(focus));
}

/** Select these names after the next refresh (paste, new folder, …). */
export function expectSelection(t: Tab, names: string[], rename = false) {
  t.pendingSel = names;
  t.pendingRename = rename;
}

// ── View / sort ──────────────────────────────────────────────────────────────
export function updateView(t: Tab, patch: Partial<FolderView>) {
  const v = { ...t.view(), ...patch };
  t.setView(v);
  const d = currentDir(t);
  if (d) rememberFolderView(d, v);
  if (patch.sort && !t.search()) { sortJump.add(t); refresh(t); }
}
export function sortBy(t: Tab, key: Sort['key']) {
  if (t.search()) {
    const cur = t.searchSort();
    const next = cur?.key === key ? (cur.desc ? null : { ...cur, desc: true }) : { key, desc: key === 'modified' || key === 'size', foldersFirst: false };
    t.setSearchSort(next);
    applyHits(t);
    queueMicrotask(() => viewOf(t.id).toTop());
    return;
  }
  const s = t.view().sort;
  updateView(t, { sort: { ...s, key, desc: s.key === key ? !s.desc : key === 'modified' || key === 'size' } });
}

// ── Search ───────────────────────────────────────────────────────────────────
let reqCounter = 0;
export function setSearchQuery(t: Tab, patch: Partial<SearchState>) {
  const cur = t.search() ?? { query: '', everywhere: t.loc().kind === 'home', kind: '', date: '', size: '', content: searchContent() };
  const next = { ...cur, ...patch };
  if (!settings.contentSearch) next.content = false;
  if (!next.query.trim() && (next.content || (!next.kind && !next.date && !next.size))) { if (t.search()) exitSearch(t); return; }
  if (!t.search()) { t.back.push(snapshot(t)); t.fwd.length = 0; t.setHist((n) => n + 1); t.scroll = 0; t.setSearchSort(null); }
  t.setSearch(next);
  runSearch(t);
  noteSearch(t);
}

export function exitSearch(t: Tab) {
  if (!t.search()) return;
  if (t.search()!.content) cancelGrep(t);
  t.reqId = ++reqCounter;
  const h = t.back[t.back.length - 1];
  if (h && h.loc === t.loc()) t.back.pop();
  batch(() => { t.setSearch(null); t.setSearchMeta(null); });
  const d = currentDir(t);
  t.pendingSel = h?.sel ?? null;
  t.scroll = h?.scroll ?? 0;
  if (d) loadDir(t, d, 'nav', 'none');
  else batch(() => { t.setModel(emptyModel()); t.sel.clear(); t.setSelV((v) => v + 1); });
}
const buildQuery = (s: SearchState) =>
  [s.query.trim(), s.kind && `kind:${s.kind}`, s.date && `modified:${s.date}`, s.size && `size:${s.size}`].filter(Boolean).join(' ');

/** quiet: refreshing results already on screen; keep the selection and scroll position. */
export async function runSearch(t: Tab, quiet = false) {
  const s = t.search();
  if (!s) return;
  const id = ++reqCounter;
  t.reqId = id;
  if (s.content) { runGrep(t, id, s); return; }
  cancelGrep(t);
  const scope = s.everywhere ? null : currentDir(t);
  if (!quiet) t.setSearchMeta((m) => ({ total: m?.total ?? 0, tookMs: m?.tookMs ?? 0, partial: m?.partial ?? false, terms: m?.terms ?? [], pending: true }));
  try {
    const r = await invoke('search', { reqId: id, query: buildQuery(s), options: { scope, limit: 2000, offset: 0, includeHidden: settings.showHidden } });
    if (r.reqId !== id || t.reqId !== id || !t.search()) return;
    t.rawHits = r.hits;
    batch(() => {
      if (quiet) {
        const m = t.model(), f = t.focus();
        applyHits(t, [...t.sel].filter((i) => i < m.count).map((i) => pathAt(m, i)), f >= 0 && f < m.count ? pathAt(m, f) : null);
      } else applyHits(t);
      t.setSearchMeta({ total: r.total, tookMs: r.tookMs, partial: r.partial, terms: r.terms, pending: false });
      if (!quiet) t.setNavSeq((x) => ({ n: x.n + 1, dir: 'none' }));
    });
  } catch (e) {
    if (t.reqId !== id) return;
    t.setSearchMeta((m) => (m ? { ...m, pending: false } : null));
    toastError(e, 'Search failed');
  }
}

/** Bring a search back from history: name results show at once from the snapshot (then refresh
 *  quietly in case files changed); content search runs again. */
function restoreSearch(t: Tab, h: HistSearch, dir: 'fwd' | 'back' | 'none') {
  t.token++;
  watch(t, null);
  t.pendingSel = null;
  batch(() => { t.setSearch(h.state); t.setSearchSort(h.sort); });
  if (h.state.content) { runSearch(t); return; }
  t.rawHits = h.hits;
  batch(() => {
    applyHits(t, h.selPaths, h.focusPath);
    t.setSearchMeta(h.meta);
    t.setNavSeq((x) => ({ n: x.n + 1, dir }));
  });
  void runSearch(t, true);
}

function applyHits(t: Tab, selPaths?: string[], focusPath?: string | null) {
  let hits = t.rawHits;
  const s = t.searchSort();
  if (s) {
    const dir = s.desc ? -1 : 1;
    const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    hits = [...hits].sort((a, b) => dir * (
      s.key === 'size' ? a.size - b.size : s.key === 'modified' ? a.modified - b.modified :
      s.key === 'type' ? coll.compare(extOf(a.name), extOf(b.name)) || coll.compare(a.name, b.name) : coll.compare(a.name, b.name)));
  }
  const m: Model = withoutDeleting({
    dir: null, count: hits.length, names: hits.map((h) => h.name), sizes: hits.map((h) => h.size),
    modified: hits.map((h) => h.modified), flags: hits.map((h) => h.flags), paths: hits.map((h) => h.path),
  });
  ensureTypeNames(m.names, m.flags);
  t.sel.clear();
  let focus = -1;
  if (selPaths?.length || focusPath) {
    const want = new Set((selPaths ?? []).map((p) => p.toLowerCase()));
    const fp = focusPath?.toLowerCase();
    for (let i = 0; i < m.count; i++) {
      const p = m.paths![i].toLowerCase();
      if (want.has(p)) t.sel.add(i);
      if (p === fp) focus = i;
    }
    if (focus < 0 && t.sel.size) focus = Math.min(...t.sel);
  }
  t.setModel(m);
  t.setFocus(focus);
  t.anchor = focus;
  t.setStatus('ready');
  t.setSelV((v) => v + 1);
}

// ── Selection ────────────────────────────────────────────────────────────────
const bump = (t: Tab) => t.setSelV((v) => v + 1);
export const isSel = (t: Tab, i: number) => { t.selV(); return t.sel.has(i); };
export function selectOnly(t: Tab, i: number) {
  t.sel.clear();
  if (i >= 0) t.sel.add(i);
  t.anchor = i;
  batch(() => { t.setFocus(i); bump(t); });
}
export function toggleSel(t: Tab, i: number) {
  if (t.sel.has(i)) t.sel.delete(i); else t.sel.add(i);
  t.anchor = i;
  batch(() => { t.setFocus(i); bump(t); });
}
export function selectRange(t: Tab, to: number, additive = false) {
  const from = t.anchor >= 0 ? t.anchor : to;
  if (!additive) t.sel.clear();
  const [lo, hi] = from < to ? [from, to] : [to, from];
  for (let i = lo; i <= hi; i++) t.sel.add(i);
  if (t.anchor < 0) t.anchor = to;
  batch(() => { t.setFocus(to); bump(t); });
}
export function setSelection(t: Tab, s: Set<number>) {
  t.sel = s;
  bump(t);
}
export function selectAll(t: Tab) {
  const n = t.model().count;
  for (let i = 0; i < n; i++) t.sel.add(i);
  bump(t);
}
export function clearSel(t: Tab) {
  if (!t.sel.size) return;
  t.sel.clear();
  bump(t);
}
export function invertSel(t: Tab) {
  const n = t.model().count;
  const s = new Set<number>();
  for (let i = 0; i < n; i++) if (!t.sel.has(i)) s.add(i);
  setSelection(t, s);
}
export const selCount = (t: Tab) => { t.selV(); return t.sel.size; };
/** The item previews act on: the focused row if it's selected (or nothing is), else the first selected row. -1 if none. */
export function previewIndex(t: Tab): number {
  t.selV();
  const f = t.focus();
  let first = -1;
  if (!(f >= 0 && (t.sel.has(f) || !t.sel.size))) for (const x of t.sel) if (first < 0 || x < first) first = x;
  const i = first >= 0 ? first : f;
  return i >= 0 && i < t.model().count ? i : -1;
}
export const selectedIndices = (t: Tab) => { t.selV(); return [...t.sel].filter((i) => i < t.model().count).sort((a, b) => a - b); };
export const selectedPaths = (t: Tab) => { const m = t.model(); return selectedIndices(t).map((i) => pathAt(m, i)); };
export const selectionHasDir = (t: Tab) => { const m = t.model(); return selectedIndices(t).some((i) => isDir(m.flags[i])); };
export function sortByRelevance(t: Tab) {
  t.setSearchSort(null);
  applyHits(t);
}
