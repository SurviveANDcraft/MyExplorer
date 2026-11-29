// Recent searches: the last few searches the user actually settled on, shown in the sidebar.
// A search is remembered once it has stayed unchanged for a moment and found something, so
// half-typed queries and dead ends never show up.
import { SavedSearch, setSettings, settings } from './settings';
import type { SearchState, Tab } from './tabs';

const KEEP = 5;
const SETTLE_MS = 1800;
const timers = new Map<number, number>();

const sameFilters = (a: SavedSearch, b: SavedSearch) =>
  a.kind === b.kind && a.date === b.date && a.size === b.size && !!a.content === !!b.content &&
  !!a.caseSensitive === !!b.caseSensitive && !!a.wholeWord === !!b.wholeWord && !!a.regex === !!b.regex;
const sameScope = (a: SavedSearch, b: SavedSearch) => (a.scope ?? '').toLowerCase() === (b.scope ?? '').toLowerCase();

function toSaved(s: SearchState, dir: string | null): SavedSearch {
  return {
    query: s.query.trim(), scope: s.everywhere ? null : dir, kind: s.kind, date: s.date, size: s.size,
    content: s.content || undefined, caseSensitive: s.caseSensitive || undefined, wholeWord: s.wholeWord || undefined, regex: s.regex || undefined,
    at: Date.now(),
  };
}

function remember(x: SavedSearch) {
  setSettings('recentSearches', (list) => {
    const rest = list.filter((e) => {
      if (!sameScope(e, x)) return true;
      const q = e.query.toLowerCase(), n = x.query.toLowerCase();
      if (q === n && sameFilters(e, x)) return false;
      // A refinement typed right after ("repo" → "report") replaces the earlier one.
      return !(x.at - e.at < 60_000 && (n.startsWith(q) || q.startsWith(n)));
    });
    return [x, ...rest].slice(0, KEEP);
  });
}

/** Called whenever a tab's search changes; remembers it once it settles with results. */
export function noteSearch(t: Tab) {
  clearTimeout(timers.get(t.id));
  const s = t.search();
  if (!s) return;
  const loc = t.loc();
  const dir = loc.kind === 'dir' ? loc.path : null;
  timers.set(t.id, window.setTimeout(() => {
    timers.delete(t.id);
    const cur = t.search();
    if (!cur || cur !== s) return;
    const q = cur.query.trim();
    if (q.length < 2 && !(cur.kind || cur.date || cur.size)) return;
    const meta = t.searchMeta();
    if (!meta || meta.total === 0) {
      // Content search streams in: try again shortly if it is still running.
      if (meta?.pending) noteSearch(t);
      return;
    }
    remember(toSaved(cur, dir));
  }, SETTLE_MS));
}

export const forgetSearch = (x: SavedSearch) => setSettings('recentSearches', (l) => l.filter((e) => e !== x && !(e.at === x.at && e.query === x.query)));
export const clearSearches = () => setSettings('recentSearches', []);
export const recentSearches = () => settings.recentSearches;

/** Short description of the filters, e.g. "Images · This week · In files". */
export function searchSummary(x: SavedSearch) {
  const KIND: Record<string, string> = { folder: 'Folders', file: 'Files', image: 'Images', video: 'Videos', audio: 'Music', doc: 'Documents', code: 'Code', archive: 'Archives' };
  const DATE: Record<string, string> = { today: 'Today', week: 'This week', month: 'This month', year: 'This year' };
  const SIZE: Record<string, string> = { '<100kb': 'Under 100 KB', '>1mb': 'Over 1 MB', '>100mb': 'Over 100 MB', '>1gb': 'Over 1 GB' };
  return [x.content && 'In files', x.kind && (KIND[x.kind] ?? x.kind), x.date && (DATE[x.date] ?? x.date), x.size && (SIZE[x.size] ?? x.size)].filter(Boolean).join(' · ');
}
