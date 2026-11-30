import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js';
import { getCommand, runCommand, tip } from '../commands/registry';
import { Icon, IconName } from '../lib/icons';
import { clearSearches, forgetSearch, recentSearches, rerunSearch, searchSummary, setSearchDropOpen } from '../state/searches';
import { settings } from '../state/settings';
import { displayName } from '../state/system';
import { activeTab, currentDir, exitSearch, setSearchQuery } from '../state/tabs';
import { searchContent, searchEverywhere, searchFocusTick, setSearchContent, setSearchEverywhere, viewApi } from '../state/ui';
import { PathBar } from './PathBar';

export function CmdButton(p: { cmd: string; icon?: IconName; label?: string; text?: boolean; class?: string }) {
  const c = () => getCommand(p.cmd);
  const enabled = () => { const x = c(); return !x?.enabled || x.enabled(); };
  return (
    <button class={`btn ${p.text ? 'btn-text' : 'btn-icon'} ${p.class ?? ''}`} disabled={!enabled()} data-tip={tip(p.cmd, p.label)} aria-label={p.label ?? c()?.label}
      onClick={() => runCommand(p.cmd)}>
      <Icon name={p.icon ?? c()?.icon ?? 'more'} />
      <Show when={p.text}><span>{p.label ?? c()?.label}</span></Show>
    </button>
  );
}

function SearchBox() {
  let input!: HTMLInputElement;
  const t = activeTab;
  const s = () => t().search();
  const everywhere = () => s()?.everywhere ?? (searchEverywhere() || !currentDir());
  createEffect(on(searchFocusTick, (n) => { if (n) { input.focus(); input.select(); } }, { defer: true }));
  const content = () => settings.contentSearch && (s()?.content ?? searchContent());
  // Recent searches drop down under the box while it's focused and empty (opt-in, Settings).
  const [focused, setFocused] = createSignal(false);
  const [dismissed, setDismissed] = createSignal(false);
  const [hi, setHi] = createSignal(-1);
  const list = () => recentSearches();
  const dropOpen = () => focused() && !dismissed() && !s()?.query && list().length > 0;
  createEffect(() => setSearchDropOpen(dropOpen()));
  createEffect(on(dropOpen, () => setHi(-1)));
  onCleanup(() => setSearchDropOpen(false));
  const pick = (i: number) => {
    const x = list()[i];
    if (!x) return;
    setDismissed(true);
    rerunSearch(x);
    queueMicrotask(() => { input.focus(); input.select(); });
  };
  const placeholder = () => (content()
    ? (everywhere() ? 'Search inside files everywhere' : `Search inside files in ${displayName(currentDir()!)}`)
    : (everywhere() ? 'Search everywhere' : `Search ${displayName(currentDir()!)}`));
  return (
    <div class="searchbox" classList={{ active: !!s(), content: content(), dropped: dropOpen() }}>
      <Icon name={content() ? 'fileSearch' : 'search'} />
      <input ref={input} placeholder={placeholder()} value={s()?.query ?? ''} spellcheck={false} autocomplete="off"
        onFocus={() => { setFocused(true); setDismissed(false); }} onBlur={() => setFocused(false)}
        onInput={(e) => setSearchQuery(t(), { query: e.currentTarget.value, everywhere: everywhere(), content: content() })}
        onKeyDown={(e) => {
          if (dropOpen()) {
            const n = list().length;
            if (e.key === 'ArrowDown') { e.preventDefault(); setHi((i) => (i + 1) % n); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setHi((i) => (i <= 0 ? n - 1 : i - 1)); return; }
            if (e.key === 'Enter' && hi() >= 0) { e.preventDefault(); pick(hi()); return; }
            if (e.key === 'Delete' && hi() >= 0) { e.preventDefault(); forgetSearch(list()[hi()]); setHi((i) => Math.min(i, list().length - 1)); return; }
            if (e.key === 'Escape') { e.preventDefault(); setDismissed(true); return; }
          }
          if (e.key === 'Escape') { e.preventDefault(); if (s()) exitSearch(t()); input.blur(); viewApi.focus(); }
          else if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); viewApi.focus(); }
        }} />
      <Show when={s()?.query}>
        <button class="btn btn-icon btn-sm" aria-label="Clear search" onClick={() => { exitSearch(t()); input.focus(); }}><Icon name="close" size={14} /></button>
      </Show>
      <Show when={settings.contentSearch}><button class="btn btn-icon btn-sm scope" classList={{ on: content() }}
        data-tip={tip('search.contents', content() ? 'Searching inside files: switch to names' : 'Search inside files')}
        onClick={() => { const v = !content(); setSearchContent(v); if (s()) setSearchQuery(t(), { content: v }); input.focus(); }}>
        <Icon name="fileText" size={14} />
      </button></Show>
      <button class="btn btn-icon btn-sm scope" classList={{ on: everywhere() }} disabled={!currentDir()}
        data-tip={tip('search.everywhere', everywhere() ? 'Searching everywhere — switch to this folder' : 'Searching this folder — switch to everywhere')}
        onClick={() => { const v = !everywhere(); setSearchEverywhere(v); if (s()) setSearchQuery(t(), { everywhere: v }); input.focus(); }}>
        <Icon name={everywhere() ? 'globe' : 'folder'} size={14} />
      </button>
      <Show when={dropOpen()}>
        {/* mousedown is cancelled so the input keeps focus while clicking inside. */}
        <div class="search-drop pop" role="listbox" aria-label="Recent searches" onMouseDown={(e) => e.preventDefault()}>
          <div class="search-drop-head">
            <span>Recent searches</span>
            <button class="search-drop-link" onClick={clearSearches}>Clear</button>
            <button class="btn btn-icon btn-sm" aria-label="Hide recent searches" data-tip="Hide (Esc)" onClick={() => setDismissed(true)}><Icon name="close" size={12} /></button>
          </div>
          <For each={list()}>{(x, i) => {
            const summary = () => searchSummary(x);
            const where = () => (x.scope ? displayName(x.scope) : 'Everywhere');
            return (
              <div class="mi search-drop-item" classList={{ hi: hi() === i() }} role="option" aria-selected={hi() === i()}
                title={`${x.query}${summary() ? ` · ${summary()}` : ''}\nIn ${x.scope ?? 'all drives'}`}
                onMouseEnter={() => setHi(i())} onClick={() => pick(i())}>
                <Icon name={x.content ? 'fileSearch' : 'clock'} size={14} />
                <span class="search-drop-q">{x.query || summary() || 'Search'}</span>
                <span class="search-drop-sub">{x.query && summary() ? `${summary()} · ${where()}` : where()}</span>
                <button class="search-drop-x" tabindex="-1" aria-label="Remove" onClick={(e) => { e.stopPropagation(); forgetSearch(x); }}><Icon name="close" size={12} /></button>
              </div>
            );
          }}</For>
        </div>
      </Show>
    </div>
  );
}

export function NavRow() {
  return (
    <div class="navrow">
      <div class="navbtns">
        <CmdButton cmd="nav.back" />
        <CmdButton cmd="nav.forward" />
        <CmdButton cmd="nav.up" />
        <CmdButton cmd="nav.refresh" />
      </div>
      <PathBar />
      <SearchBox />
    </div>
  );
}
