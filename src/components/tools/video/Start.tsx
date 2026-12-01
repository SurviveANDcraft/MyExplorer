// Start screen: drop or choose a video, or pick one you used recently (real history only).
import { createResource, For, Show } from 'solid-js';
import { invoke, thumbUrl } from '../../../ipc/invoke';
import { baseName, fmtDate, fmtSize, isCloud, parentOf } from '../../../lib/fs';
import { isEditableVideo } from './index';
import { VxIcon } from './icons';

interface Recent { path: string; size: number; modified: number }

async function loadRecent(): Promise<Recent[]> {
  const [frec, changed] = await Promise.all([
    invoke('get_frecent', { kind: 'file', limit: 200 }).catch(() => []),
    invoke('recent_changes', { since: Date.now() - 30 * 864e5, limit: 400 }).catch(() => null),
  ]);
  // Opened videos first (by use), then videos that recently appeared or changed on disk.
  const order: string[] = [];
  const seen = new Set<string>();
  // ".ts" is far more often TypeScript than a video stream: never suggest it (it still opens).
  const add = (p: string) => { const k = p.toLowerCase(); if (!seen.has(k) && isEditableVideo(p) && !k.endsWith('.ts')) { seen.add(k); order.push(p); } };
  frec.forEach((f) => !f.isDir && add(f.path));
  (changed ?? []).filter((h) => !isCloud(h.flags)).forEach((h) => add(h.path));
  const cand = order.slice(0, 24);
  if (!cand.length) return [];
  // Only files that still exist and are on this PC (never wake OneDrive placeholders).
  const info = await invoke('stat', { paths: cand }).catch(() => []);
  return info.filter((f) => !isCloud(f.flags) && f.size > 0).slice(0, 8).map((f) => ({ path: f.path, size: f.size, modified: f.modified }));
}

export function Start(p: { onOpen: (path: string) => void; dropping: boolean }) {
  const [recent] = createResource(loadRecent);
  const choose = async () => {
    const path = await invoke('vedit_pick').catch(() => null);
    if (path) p.onOpen(path);
  };
  return (
    <div class="vx-start">
      <button class="vx-drop" classList={{ over: p.dropping }} onClick={choose} data-tip="Choose a video  (Ctrl+O)">
        <div class="vx-drop-icon"><VxIcon name="film" size={30} /></div>
        <div class="vx-drop-title">{p.dropping ? 'Drop to edit' : 'Drop a video here'}</div>
        <div class="vx-drop-sub">or <span class="vx-link">choose a file</span>. The original is never changed.</div>
      </button>
      <Show when={recent()?.length}>
        <div class="vx-recent">
          <div class="vx-recent-head">Recent videos</div>
          <div class="vx-recent-grid">
            <For each={recent()}>{(r) => (
              <button class="vx-recent-item" onClick={() => p.onOpen(r.path)} title={r.path}>
                <div class="vx-recent-thumb">
                  <Show when={thumbUrl(r.path, 256, r.modified)}>{(u) => <img src={u()} alt="" draggable={false} onLoad={(e) => e.currentTarget.classList.add('in')} />}</Show>
                </div>
                <div class="vx-recent-name">{baseName(r.path)}</div>
                <div class="vx-recent-meta">{baseName(parentOf(r.path) ?? '')} · {fmtSize(r.size)} · {fmtDate(r.modified)}</div>
              </button>
            )}</For>
          </div>
        </div>
      </Show>
    </div>
  );
}
