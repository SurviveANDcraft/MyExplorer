// Export: where it goes, how (lossless copy or re-encode), size and quality, then progress.
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from 'solid-js';
import { invoke, listen } from '../../../ipc/invoke';
import type { VideoExportSpec } from '../../../ipc/types';
import { baseName, fmtSize, parentOf } from '../../../lib/fs';
import { popIn } from '../../../lib/motion';
import type { Editor } from './editor';
import { even, fmtTime, keptLength, OutSize, Quality } from './model';
import { annPng } from './render';
import { VxIcon } from './icons';

const QUALITY: { key: Quality; label: string; bpp: number; tip: string }[] = [
  { key: 'best', label: 'Best', bpp: 0.16, tip: 'Highest quality, larger file' },
  { key: 'balanced', label: 'Balanced', bpp: 0.1, tip: 'Visually close to the original at a sensible size' },
  { key: 'small', label: 'Smaller', bpp: 0.055, tip: 'Smallest file, for sharing' },
];
const SIZES: { key: OutSize; label: string; short: number }[] = [
  { key: '2160', label: '4K', short: 2160 }, { key: '1080', label: '1080p', short: 1080 }, { key: '720', label: '720p', short: 720 }, { key: '480', label: '480p', short: 480 },
];

type Phase = { k: 'setup' } | { k: 'running'; frac: number; eta: number; finishing: boolean } | { k: 'done'; path: string; ms: number } | { k: 'error'; msg: string };

export function ExportSheet(p: { ed: Editor; onClose: () => void; onDone: (path: string) => void; onShow: (path: string) => void }) {
  const ed = p.ed;
  let panel!: HTMLDivElement;
  onMount(() => popIn(panel, 'top right'));
  const [engine] = createResource(() => invoke('vedit_engine').catch(() => null));
  const [srcSize] = createResource(() => invoke('stat', { paths: [ed.path] }).then((r) => r[0]?.size ?? 0).catch(() => 0));
  const [phase, setPhase] = createSignal<Phase>({ k: 'setup' });
  const [note, setNote] = createSignal<string | null>(null);

  const d = () => ed.doc();
  const base = () => { const c = d().crop; return c ? { w: c.w, h: c.h } : { w: ed.W(), h: ed.H() }; };
  const dims = (o: OutSize = d().outSize) => {
    const b = base();
    if (o === 'original') return { w: even(b.w), h: even(b.h) };
    const short = o === 'custom' ? Math.max(64, Math.min(4320, d().customH)) : Number(o);
    const s = short / Math.min(b.w, b.h);
    return { w: even(b.w * s), h: even(b.h * s) };
  };
  const sizeChoices = () => SIZES.filter((s) => s.short < Math.min(base().w, base().h) - 8);

  // Only cuts (and maybe muting) → a stream copy is possible, if every cut is on a keyframe
  // (a part may start on one, and end where the next one begins; the video's own ends are free).
  const trimOnly = () => !d().crop && d().rotate === 0 && d().anns.length === 0 && d().speed === 1 && d().outSize === 'original';
  const cuts = createMemo(() => {
    const out: { seg: number; end: boolean; t: number }[] = [];
    const last = ed.dur() - ed.frame() * 0.5;
    d().segs.forEach((s, seg) => {
      if (s.a > 1e-6) out.push({ seg, end: false, t: s.a });
      if (s.b < last) out.push({ seg, end: true, t: s.b });
    });
    return out;
  });
  const [kf] = createResource(() => (trimOnly() ? cuts().map((c) => c.t).join(',') || 'none' : null), async () => {
    if (!cuts().length) return [] as number[];
    // A quarter frame past the cut, so a cut right on a keyframe finds that keyframe.
    const times = cuts().map((c) => c.t + ed.frame() * 0.25);
    try { return await invoke('vedit_keyframes', { path: ed.path, times }); } catch { return null; }
  });
  const offKey = () => {
    const k = kf();
    if (!k) return null;
    const f = ed.frame();
    return cuts().map((c, i) => ({ ...c, a: c.t, k: k[i] })).filter((x) => Math.abs(x.t - x.k) > f * 0.5);
  };
  const losslessOk = () => trimOnly() && kf.state === 'ready' && offKey()?.length === 0;
  const [mode, setMode] = createSignal<'lossless' | 'exact'>('exact');
  createEffect(on(losslessOk, (ok) => setMode(ok ? 'lossless' : 'exact')));
  const lossless = () => mode() === 'lossless' && losslessOk();

  /** Move every cut start back to its keyframe (one undo step), unlocking the lossless path. */
  const snapToKeyframes = () => {
    const k = kf();
    if (!k) return;
    const segs = d().segs.map((s) => ({ ...s }));
    const f = ed.frame();
    cuts().forEach((c, i) => {
      const s = segs[c.seg];
      const key = k[i];
      if (!c.end) {
        const lo = c.seg > 0 ? segs[c.seg - 1].b : 0;
        if (key >= lo - 1e-6) s.a = key;
      } else if (key > s.a + f * 0.5) s.b = key;
    });
    ed.commit({ segs: segs.filter((s) => s.b - s.a > f * 0.5) });
  };

  const [outName] = createResource(() => [lossless(), ed.path] as const, ([l]) => invoke('vedit_output_name', { path: ed.path, lossless: l }).catch(() => ''));
  const outLen = () => keptLength(d().segs) / (d().speed || 1);
  const audio = () => !!ed.st()?.audio && !d().mute;
  const bitrate = () => {
    const o = dims(), fps = ed.fps();
    const target = QUALITY.find((q) => q.key === d().quality)!.bpp * o.w * o.h * fps;
    // Never spend far more bits per pixel than the source had: it can't add detail.
    const src = srcSize() ?? 0;
    const srcBpp = src && ed.dur() ? (src * 8) / ed.dur() / Math.max(1, ed.W() * ed.H() * fps) : 1;
    const cap = Math.max(srcBpp * 1.6, 0.045) * o.w * o.h * fps;
    return Math.round(Math.max(1_000_000, Math.min(target, cap, 150_000_000)));
  };
  const estimate = () => {
    if (lossless()) { const s = srcSize() ?? 0; return ed.dur() ? (s * keptLength(d().segs)) / ed.dur() : 0; }
    return ((bitrate() + (audio() ? 192_000 : 0)) * outLen()) / 8 * 1.01;
  };

  // ── Run ────────────────────────────────────────────────────────────────────
  let job = 0;
  const off = listen('vedit:progress', (e) => {
    if (e.job !== job) return;
    const ph = phase();
    if (ph.k === 'running') setPhase({ k: 'running', frac: Math.max(ph.frac, e.frac), eta: e.eta, finishing: e.phase === 'finishing' });
  });
  onCleanup(() => { off.then((f) => f()).catch(() => {}); if (phase().k === 'running') invoke('vedit_cancel', { job }).catch(() => {}); });

  async function run() {
    const o = dims();
    const c = d().crop;
    const ox = c?.x ?? 0, oy = c?.y ?? 0;
    const s = o.w / base().w;
    const overlays: VideoExportSpec['overlays'] = [];
    const blurs: VideoExportSpec['blurs'] = [];
    for (const a of d().anns) {
      if (a.kind === 'blur') {
        const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
        blurs.push({ x: Math.round((x0 - ox) * s), y: Math.round((y0 - oy) * s), w: Math.round(Math.abs(a.w) * s), h: Math.round(Math.abs(a.h) * s), start: a.start, end: a.end });
      } else {
        const png = annPng(a, s, ox, oy);
        if (png) overlays.push({ ...png, start: a.start, end: a.end });
      }
    }
    job = Date.now();
    const spec: VideoExportSpec = {
      job, src: ed.path, segments: d().segs.map((x) => [x.a, x.b] as [number, number]), lossless: lossless(),
      rotate: d().rotate, crop: c ? [Math.round(c.x), Math.round(c.y), Math.round(c.w), Math.round(c.h)] : null,
      width: o.w, height: o.h, mute: d().mute, audio: !!ed.st()?.audio, speed: d().speed, fps: ed.fps(), bitrate: bitrate(), overlays, blurs,
    };
    if (ed.playing()) ed.player.ctl('pause');
    setNote(null);
    setPhase({ k: 'running', frac: 0, eta: -1, finishing: false });
    const t0 = performance.now();
    try {
      const path = await invoke('vedit_export', { spec });
      setPhase({ k: 'done', path, ms: performance.now() - t0 });
      p.onDone(path);
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (err.code === 'cancelled') { setPhase({ k: 'setup' }); setNote('Export cancelled. Nothing was saved.'); }
      else setPhase({ k: 'error', msg: err.message ?? 'Export failed' });
    }
  }
  const cancel = () => invoke('vedit_cancel', { job }).catch(() => {});

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (phase().k === 'running') cancel(); else p.onClose(); }
    else if (e.key === 'Enter' && phase().k === 'setup' && !(e.target as HTMLElement).closest('input')) { e.preventDefault(); e.stopPropagation(); run(); }
  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));

  const fmtEta = (s: number) => (s < 0 ? 'Estimating time left…' : s < 1.5 ? 'Almost done…' : s < 60 ? `About ${Math.ceil(s)} s left` : `About ${Math.round(s / 60)} min left`);
  const dirName = () => baseName(parentOf(ed.path) ?? '');

  return (
    <div class="vx-sheet-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget && phase().k !== 'running') p.onClose(); }}>
      <div class="vx-sheet" ref={panel} role="dialog" aria-label="Export video" data-modal>
        <Switch>
          <Match when={phase().k === 'setup' || phase().k === 'error'}>
            <div class="vx-sheet-head">
              <div class="vx-sheet-title">Export</div>
              <div class="vx-sheet-sub" title={outName() || ''}>
                Saves <b>{outName() ? baseName(outName()!) : '…'}</b> next to the original in {dirName()}. The original isn't changed.
              </div>
            </div>
            <Show when={trimOnly()}>
              <div class="vx-row">
                <div class="vx-modes">
                  <button class="vx-mode" classList={{ on: lossless() }} disabled={!losslessOk()} onClick={() => setMode('lossless')}>
                    <VxIcon name="bolt" size={18} />
                    <span><b>Fast, lossless</b><small>Copies the original video. Done in seconds.</small></span>
                  </button>
                  <button class="vx-mode" classList={{ on: !lossless() }} onClick={() => setMode('exact')}>
                    <VxIcon name="film" size={18} />
                    <span><b>Re-encode</b><small>H.264 MP4{engine()?.label ? ` · ${engine()!.label}` : ''}</small></span>
                  </button>
                </div>
                <Show when={kf.loading}><div class="vx-hint"><span class="vx-spinner sm" />Checking whether the cuts can be lossless…</div></Show>
                <Show when={(offKey()?.length ?? 0) > 0}>
                  <div class="vx-hint warn">
                    <span>
                      {offKey()!.length === 1 ? `The cut at ${fmtTime(offKey()![0].a)} isn't` : `${offKey()!.length} cuts aren't`} on a keyframe, so the video is re-encoded to cut on the exact frame.
                    </span>
                    <button class="vx-link" onClick={snapToKeyframes} data-tip="Moves each cut back to the keyframe just before it (undo with Ctrl+Z)">
                      Move {offKey()!.length === 1 ? 'it' : 'them'} to the nearest keyframe for a lossless export
                    </button>
                  </div>
                </Show>
                <Show when={kf() === null}><div class="vx-hint">Couldn't check the keyframes, so the video will be re-encoded.</div></Show>
              </div>
            </Show>
            <Show when={!lossless()}>
              <div class="vx-row">
                <div class="vx-label">Size</div>
                <div class="vx-chips">
                  <button class="chip" classList={{ on: d().outSize === 'original' }} onClick={() => ed.commit({ outSize: 'original' })}>Original</button>
                  <For each={sizeChoices()}>{(s) => <button class="chip" classList={{ on: d().outSize === s.key }} onClick={() => ed.commit({ outSize: s.key })}>{s.label}</button>}</For>
                  <button class="chip" classList={{ on: d().outSize === 'custom' }} onClick={() => ed.commit({ outSize: 'custom', customH: Math.min(d().customH, Math.round(Math.min(base().w, base().h))) })}>Custom</button>
                </div>
                <div class="vx-dims num">
                  <Show when={d().outSize === 'custom'} fallback={<span>{dims().w} × {dims().h}</span>}>
                    <input class="vx-num" type="number" min="64" max="4320" step="2" value={d().customH} aria-label="Short side in pixels"
                      onChange={(e) => ed.commit({ customH: Math.max(64, Math.min(4320, Math.round(Number(e.currentTarget.value) || 720))) })} />
                    <span>px short side → {dims().w} × {dims().h}</span>
                  </Show>
                  <span class="vx-dim-lock" data-tip="Aspect ratio stays locked to the picture">🔒︎</span>
                </div>
              </div>
              <div class="vx-row">
                <div class="vx-label">Quality</div>
                <div class="seg">
                  <For each={QUALITY}>{(q) => <button classList={{ on: d().quality === q.key }} data-tip={q.tip} onClick={() => ed.commit({ quality: q.key })}>{q.label}</button>}</For>
                </div>
              </div>
            </Show>
            <div class="vx-summary">
              <div><span class="vx-label">Length</span><b class="num">{fmtTime(outLen(), true, outLen() >= 3600)}</b></div>
              <div><span class="vx-label">Picture</span><b class="num">{lossless() ? `${even(ed.W())} × ${even(ed.H())}` : `${dims().w} × ${dims().h}`}</b></div>
              <div><span class="vx-label">File size</span><b class="num">≈ {fmtSize(Math.max(0, Math.round(estimate())))}</b></div>
              <div><span class="vx-label">Audio</span><b>{ed.st()?.audio ? (d().mute ? 'Removed' : lossless() ? 'Original' : 'AAC 192 kbps') : 'None'}</b></div>
            </div>
            <Show when={phase().k === 'error'}><div class="vx-hint err"><VxIcon name="alert" size={14} />{(phase() as { msg: string }).msg}</div></Show>
            <Show when={note()}><div class="vx-hint">{note()}</div></Show>
            <Show when={!lossless() && engine() && !engine()!.available}>
              <div class="vx-hint err"><VxIcon name="alert" size={14} />No video encoder is available on this PC, so re-encoding isn't possible.</div>
            </Show>
            <div class="vx-sheet-foot">
              <Show when={!lossless() && engine()?.available}><span class="vx-foot-note">{engine()!.hardware ? 'Hardware encoding' : 'Software encoding'} · {engine()!.label}</span></Show>
              <span class="flex" />
              <button class="btn btn-text btn-outline" onClick={p.onClose}>Cancel</button>
              <button class="btn btn-text vx-primary" disabled={!lossless() && !!engine() && !engine()!.available} onClick={run}>
                <VxIcon name="export" size={15} />Export
              </button>
            </div>
          </Match>
          <Match when={phase().k === 'running'}>
            {(() => {
              const r = () => phase() as Extract<Phase, { k: 'running' }>;
              return (
                <div class="vx-run">
                  <div class="vx-sheet-title">{lossless() ? 'Saving' : 'Exporting'} {outName() ? baseName(outName()!) : ''}</div>
                  <div class="vx-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r().frac * 100)}>
                    <span style={{ transform: `scaleX(${Math.max(0.005, r().frac)})` }} classList={{ finishing: r().finishing }} />
                  </div>
                  <div class="vx-run-meta num">
                    <span>{r().finishing ? 'Finishing…' : `${Math.floor(r().frac * 100)}%`}</span>
                    <span>{r().finishing ? '' : fmtEta(r().eta)}</span>
                  </div>
                  <div class="vx-sheet-foot">
                    <span class="flex" />
                    <button class="btn btn-text btn-outline" onClick={cancel}>Cancel</button>
                  </div>
                </div>
              );
            })()}
          </Match>
          <Match when={phase().k === 'done'}>
            {(() => {
              const r = () => phase() as Extract<Phase, { k: 'done' }>;
              return (
                <div class="vx-done">
                  <div class="vx-done-icon"><VxIcon name="check" size={26} /></div>
                  <div class="vx-sheet-title">Saved {baseName(r().path)}</div>
                  <div class="vx-sheet-sub">In {baseName(parentOf(r().path) ?? '')}, selected in the folder. Took {(r().ms / 1000).toFixed(1)} s.</div>
                  <div class="vx-sheet-foot center">
                    <button class="btn btn-text btn-outline" onClick={() => invoke('open', { path: r().path }).catch(() => {})}>Play</button>
                    <button class="btn btn-text btn-outline" onClick={p.onClose}>Keep editing</button>
                    <button class="btn btn-text vx-primary" onClick={() => p.onShow(r().path)}>Show in folder</button>
                  </div>
                </div>
              );
            })()}
          </Match>
        </Switch>
      </div>
    </div>
  );
}
