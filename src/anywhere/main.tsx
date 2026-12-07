// Entry of the floating search box window ("Search from anywhere"). Kept apart from the
// main app: it loads only what it needs, so it stays small while it waits hidden.
import { render } from 'solid-js/web';
import '../styles/tokens.css';
import '../styles/base.css';
import './search.css';
import { invoke, listen } from '../ipc/invoke';
import type { AnywherePrefs } from '../ipc/types';
import { SearchBox, setShowHidden } from './SearchBox';
import { initBackdrop } from '../state/backdrop';

function luminance(hex: string) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return 0.2;
  const n = parseInt(m[1], 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function apply(p: AnywherePrefs) {
  const root = document.documentElement;
  root.dataset.theme = p.dark ? 'dark' : 'light';
  root.style.setProperty('--accent', p.accent);
  root.style.setProperty('--on-accent', p.onAccent);
  root.style.setProperty('--speed', String(p.speed));
  setShowHidden(p.showHidden);
}

/** First look from the saved settings; the main window pushes changes live afterwards. */
async function initialPrefs() {
  let s: { theme?: string; accent?: string; anim?: string; showHidden?: boolean } = {};
  try { s = JSON.parse((await invoke('load_settings')) ?? '{}'); } catch { /* defaults */ }
  const dark = s.theme === 'dark' || (s.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const accent = s.accent ?? '#2f6fea';
  const speed = s.anim === 'off' ? 0 : s.anim === 'fast' ? 0.6 : 1;
  apply({ dark, accent, onAccent: luminance(accent) > 0.45 ? '#000' : '#fff', speed, showHidden: !!s.showHidden });
}

async function boot() {
  await Promise.all([initialPrefs(), initBackdrop('acrylic')]);
  listen('anywhere:prefs', apply);
  render(() => <SearchBox />, document.getElementById('root')!);
}
boot();
