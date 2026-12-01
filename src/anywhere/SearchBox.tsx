import { batch, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { FileIcon } from '../components/FileIcon';
import { invoke, listen, toAppError } from '../ipc/invoke';
import { baseName, fmtCount, fmtDate, isDir, parentOf } from '../lib/fs';
import { Icon } from '../lib/icons';

interface Row { path: string; name: string; flags: number; modified: number; known: boolean }
interface Meta { total: number; tookMs: number; partial: boolean }

const LIMIT = 50;
const PAGE = 8;
const [showHidden, setShowHiddenSig] = createSignal(false);
export const setShowHidden = (v: boolean) => setShowHiddenSig(v);

/** Matched text marked, like the app's search results. */
function Marked(p: { text: string; terms: string[] }) {
  const parts = createMemo(() => {
    const terms = p.terms.filter((x) => x && !x.includes('\\') && !x.includes('/'));
    if (!terms.length) return null;
    const lower = p.text.toLowerCase();
    const marks = new Uint8Array(p.text.length);
    for (const t of terms) { let i = lower.indexOf(t); while (i >= 0) { marks.fill(1, i, i + t.length); i = lower.indexOf(t, i + t.length); } }
    const out: { s: string; m: boolean }[] = [];
    let start = 0;
    for (let i = 1; i <= p.text.length; i++) if (i === p.text.length || marks[i] !== marks[start]) { out.push({ s: p.text.slice(start, i), m: !!marks[start] }); start = i; }
    return out;
  });
  return <Show when={parts()} fallback={p.text}><For each={parts()}>{(x) => (x.m ? <mark>{x.s}</mark> : x.s)}</For></Show>;
}

let reqId = 0;
export function SearchBox() {
  let input!: HTMLInputElement;
  let list!: HTMLDivElement;
  const [q, setQ] = createSignal('');
  const [hits, setHits] = createSignal<Row[]>([]);
  const [terms, setTerms] = createSignal<string[]>([]);
  const [meta, setMeta] = createSignal<Meta | null>(null);
  const [pending, setPending] = createSignal(false);
  /** The query whose results are on screen (so "No matches" never shows for one still running). */
  const [doneQ, setDoneQ] = createSignal('');
  const [recent, setRecent] = createSignal<Row[]>([]);
  const [hi, setHi] = createSignal(0);
  const [menu, setMenu] = createSignal<{ x: number; y: number; row: Row } | null>(null);
  const [note, setNote] = createSignal<{ text: string; error?: boolean } | null>(null);
  /** The input's text was selected by us on show (so Ctrl+C means "copy path", not "copy text"). */
  let autoSelected = false;
  let noteTimer = 0;

  const searching = () => q().trim().length > 0;
  const rows = () => (searching() ? hits() : recent());
  const current = () => rows()[hi()];

  const flash = (text: string, error = false) => {
    clearTimeout(noteTimer);
    setNote({ text, error });
    noteTimer = window.setTimeout(() => setNote(null), error ? 4000 : 1600);
  };

  async function loadRecent() {
    try {
      const f = await invoke('get_frecent', { kind: 'file', limit: LIMIT });
      setRecent(f.map((x) => ({ path: x.path, name: baseName(x.path), flags: 0, modified: 0, known: false })));
    } catch { setRecent([]); }
  }

  let busyTimer = 0;
  const settle = () => { clearTimeout(busyTimer); setPending(false); };
  function run(text: string, keepHi = false) {
    const query = text.trim();
    const id = ++reqId;
    if (!query) { settle(); setHits([]); setMeta(null); setDoneQ(''); if (!keepHi) { setHi(0); list.scrollTop = 0; } void loadRecent(); return; }
    // No busy mark for the usual ~10 ms answer, only if it takes noticeably long.
    clearTimeout(busyTimer);
    busyTimer = window.setTimeout(() => setPending(true), 150);
    invoke('search', { reqId: id, query, options: { scope: null, limit: LIMIT, offset: 0, includeHidden: showHidden() } }).then((r) => {
      if (r.reqId !== id || id !== reqId) return;
      batch(() => {
        setHits(r.hits.map((h) => ({ path: h.path, name: h.name, flags: h.flags, modified: h.modified, known: true })));
        setTerms(r.terms);
        setMeta({ total: r.total, tookMs: r.tookMs, partial: r.partial });
        setDoneQ(query);
        settle();
        if (!keepHi || hi() >= r.hits.length) setHi(0);
      });
      if (!keepHi) list.scrollTop = 0;
    }, (e) => {
      if (id !== reqId) return;
      settle();
      flash(toAppError(e).message, true);
    });
  }

  const onInput = (v: string) => { autoSelected = false; setQ(v); setMenu(null); run(v); };

  // ── actions ──
  const hide = () => { setMenu(null); void invoke('anywhere_hide'); };
  async function open(r: Row | undefined) {
    if (!r) return;
    setMenu(null);
    if (r.known && isDir(r.flags)) { void invoke('anywhere_reveal', { path: r.path, select: null }); return; }
    try {
      await invoke('open', { path: r.path });
      void invoke('record_visit', { path: r.path, isDir: r.known ? isDir(r.flags) : false }).catch(() => {});
      hide();
    } catch (e) { flash(toAppError(e).message, true); }
  }
  function reveal(r: Row | undefined) {
    if (!r) return;
    setMenu(null);
    const dir = parentOf(r.path);
    void invoke('anywhere_reveal', dir ? { path: dir, select: baseName(r.path) } : { path: r.path, select: null });
  }
  async function copyPath(r: Row | undefined) {
    if (!r) return;
    setMenu(null);
    try { await navigator.clipboard.writeText(`"${r.path}"`); flash('Path copied'); }
    catch (e) { flash(toAppError(e).message, true); }
  }

  const move = (d: number) => {
    const n = rows().length;
    if (!n) return;
    setHi((i) => Math.max(0, Math.min(n - 1, i + d)));
    list.querySelectorAll<HTMLElement>('.sx-row')[hi()]?.scrollIntoView({ block: 'nearest' });
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const k = e.key;
    const ctrl = e.ctrlKey && !e.altKey;
    if (k === 'Escape') { e.preventDefault(); if (menu()) setMenu(null); else hide(); return; }
    if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); move(k === 'ArrowDown' ? 1 : -1); return; }
    if (k === 'PageDown' || k === 'PageUp') { e.preventDefault(); move(k === 'PageDown' ? PAGE : -PAGE); return; }
    if (k === 'Enter') { e.preventDefault(); if (ctrl) reveal(current()); else void open(current()); return; }
    if (ctrl && (e.code === 'KeyC' || k.toLowerCase() === 'c')) {
      const userSelection = input.selectionStart !== input.selectionEnd && !autoSelected && document.activeElement === input;
      if (e.shiftKey || !userSelection) { e.preventDefault(); void copyPath(current()); }
      return;
    }
    if (k === 'Tab') { e.preventDefault(); return; }
    // Browser shortcuts that would break the box (reload, print, find, devtools…).
    if ((ctrl && /^Key[RPFGJUSONH]$/.test(e.code)) || k === 'F5' || k === 'F3' || k === 'F7' || k === 'F12') { e.preventDefault(); return; }
    if (document.activeElement !== input && k.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) input.focus();
  };

  const onShow = () => {
    setMenu(null);
    setNote(null);
    input.focus();
    input.select();
    autoSelected = q().length > 0;
    // Same query, fresh results (files may have changed since last time).
    run(q(), true);
  };

  onMount(() => {
    window.addEventListener('keydown', onKey, true);
    const noMenu = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('input')) e.preventDefault(); };
    window.addEventListener('contextmenu', noMenu);
    // Windows gives the page focus a moment after the window: always land in the input.
    const onFocus = () => { if (document.activeElement !== input) input.focus(); };
    window.addEventListener('focus', onFocus);
    const uns: Promise<() => void>[] = [listen('anywhere:show', onShow), listen('anywhere:hidden', () => setMenu(null))];
    onCleanup(() => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('contextmenu', noMenu);
      window.removeEventListener('focus', onFocus);
      uns.forEach((p) => p.then((u) => u(), () => {}));
    });
    void loadRecent();
    input.focus();
  });

  const footRight = () => {
    const n = note();
    if (n) return <span classList={{ 'sx-note': true, err: !!n.error }}>{n.text}</span>;
    if (!searching()) return null;
    const m = meta();
    if (!m) return null;
    return <span class="num">{m.partial ? 'Index still building · ' : ''}{m.total === 1 ? '1 result' : `${fmtCount(m.total)} results`} · {Math.max(1, Math.round(m.tookMs))} ms</span>;
  };

  const openMenu = (e: MouseEvent, i: number) => {
    e.preventDefault();
    setHi(i);
    const r = rows()[i];
    const w = 220, h = 118;
    setMenu({ x: Math.min(e.clientX, window.innerWidth - w - 8), y: Math.min(e.clientY, window.innerHeight - h - 8), row: r });
  };

  return (
    <div class="sx" onPointerDown={(e) => { if (menu() && !(e.target as HTMLElement).closest('.sx-menu')) setMenu(null); }}>
      <div class="sx-input">
        <Icon name="search" size={20} />
        <input ref={input} value={q()} placeholder="Search every file on this PC" spellcheck={false} autocomplete="off" aria-label="Search files"
          onInput={(e) => onInput(e.currentTarget.value)} onPointerDown={() => { autoSelected = false; }} />
        <Show when={pending()}><span class="sx-busy" aria-hidden="true" /></Show>
      </div>
      <div class="sx-list" ref={list} role="listbox" aria-label={searching() ? 'Results' : 'Recent files'}>
        <Show when={!searching() && recent().length}><div class="sx-group">Recent files</div></Show>
        <For each={rows()}>{(r, i) => {
          const dir = () => r.known && isDir(r.flags);
          return (
            <div class="sx-row" classList={{ hi: hi() === i() }} role="option" aria-selected={hi() === i()}
              onPointerMove={() => { if (!menu()) setHi(i()); }}
              onClick={(e) => { if (e.ctrlKey) reveal(r); else void open(r); }}
              onContextMenu={(e) => openMenu(e, i())}>
              <span class="sx-icon"><FileIcon name={r.name} flags={r.flags} path={r.path} size={24} extOnly={!r.known} /></span>
              <span class="sx-text">
                <span class="sx-name"><Marked text={r.name} terms={searching() ? terms() : []} /></span>
                <span class="sx-path">{parentOf(r.path) ?? r.path}</span>
              </span>
              <span class="sx-side num">{dir() ? 'Folder' : r.modified ? fmtDate(r.modified) : ''}</span>
            </div>
          );
        }}</For>
        <Show when={!rows().length && (!searching() || doneQ() === q().trim())}>
          <div class="sx-empty">
            <Show when={searching()} fallback={<>
              <div class="sx-empty-title">Search every file on this PC</div>
              <div class="sx-empty-detail">Type part of a name. Filters work too: <code>ext:pdf</code> <code>kind:image</code> <code>modified:week</code> <code>size:&gt;10mb</code></div>
            </>}>
              <div class="sx-empty-title">No matches</div>
              <div class="sx-empty-detail">Nothing on this PC is named like “{q().trim()}”.</div>
            </Show>
          </div>
        </Show>
      </div>
      <div class="sx-foot">
        <span><kbd>↵</kbd> Open</span>
        <span><kbd>Ctrl+↵</kbd> Show in MyExplorer</span>
        <span><kbd>Ctrl+C</kbd> Copy path</span>
        <span class="flex" />
        {footRight()}
      </div>
      <Show when={menu()}>{(m) => (
        <div class="sx-menu" role="menu" style={{ left: `${m().x}px`, top: `${m().y}px` }}>
          <button role="menuitem" onClick={() => void open(m().row)}><Icon name={m().row.known && isDir(m().row.flags) ? 'folder' : 'external'} size={16} /><span>{m().row.known && isDir(m().row.flags) ? 'Open in MyExplorer' : 'Open'}</span><kbd>↵</kbd></button>
          <button role="menuitem" onClick={() => reveal(m().row)}><Icon name="folder" size={16} /><span>Show in MyExplorer</span><kbd>Ctrl+↵</kbd></button>
          <button role="menuitem" onClick={() => void copyPath(m().row)}><Icon name="copy" size={16} /><span>Copy path</span><kbd>Ctrl+C</kbd></button>
        </div>
      )}</Show>
    </div>
  );
}
