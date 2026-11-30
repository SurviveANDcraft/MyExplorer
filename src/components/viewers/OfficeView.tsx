import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { invoke, listen } from '../../ipc/invoke';
import { setQuickLook } from '../../state/ui';
import { trackSurface } from './surface';

/** Extensions shown through the system's preview handlers (Office's own renderers). */
export const HANDLER_EXT = new Set(['doc', 'docx', 'docm', 'dot', 'dotx', 'odt', 'rtf', 'ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'odp', 'vsd', 'vsdx', 'msg', 'pub']);

/** CSS colour of a token → COLORREF (0x00BBGGRR). */
function colorref(token: string, fallback: number) {
  const probe = document.createElement('div');
  probe.style.color = `var(${token})`;
  document.body.append(probe);
  const m = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g);
  probe.remove();
  if (!m || m.length < 3) return fallback;
  const [r, g, b] = m.map(Number);
  return (b << 16) | (g << 8) | r;
}

export function OfficeView(p: { path: string; mode: 'pane' | 'look'; placeholder: () => unknown; onFail: () => void }) {
  let stage: HTMLDivElement | undefined;
  const [session, setSession] = createSignal<{ id: number; hwnd: number } | null>(null);
  const [ready, setReady] = createSignal(false);
  let disposed = false;

  onMount(async () => {
    const offs = await Promise.all([
      listen('office-state', (s) => {
        if (s.id !== session()?.id) return;
        if (s.ready) setReady(true);
        else p.onFail();
      }),
      // Keys the document doesn't use come back here, so Esc / Space still close Quick Look.
      listen('surface-key', (k) => {
        if (k.hwnd === session()?.hwnd && p.mode === 'look' && (k.key === 'Escape' || k.key === ' ')) setQuickLook(false);
      }),
    ]);
    onCleanup(() => offs.forEach((f) => f()));
    try {
      const s = await invoke('office_open', { path: p.path, bg: colorref('--surface-sunk', 0xf8f6f5), fg: colorref('--text', 0x1e1b1a) });
      if (disposed) { invoke('office_close', { id: s.id }); return; }
      setSession(s);
    } catch {
      p.onFail();
    }
  });
  onCleanup(() => {
    disposed = true;
    const s = session();
    if (s) invoke('office_close', { id: s.id }).catch(() => {});
  });

  trackSurface(() => stage, p.mode, (r) => {
    const s = session();
    if (s) invoke('office_place', { id: s.id, ...r, visible: r.visible }).catch(() => {});
  }, () => !!session());

  return (
    <div class="office" ref={stage}>
      <Show when={!ready()}>
        <div class="office-wait">
          {p.placeholder() as Element}
          <div class="office-spin" aria-label="Loading preview" />
        </div>
      </Show>
    </div>
  );
}
