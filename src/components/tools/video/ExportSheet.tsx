// Export: where it goes, how (lossless copy or re-encode, or a GIF), size and quality, then progress.
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from 'solid-js';
import { invoke, listen } from '../../../ipc/invoke';
import type { VideoExportSpec } from '../../../ipc/types';
import { baseName, fmtSize, parentOf } from '../../../lib/fs';
import { popIn } from '../../../lib/motion';
import type { Editor } from './editor';
import { even, fmtTime, keptLength, OutSize, Quality, Seg } from './model';
import { lookSpec, looksChanged, remakeSoundOk, soundChanged } from './exportfx';
import { VxIcon } from './icons';
import { GIF_FPS, GIF_MAX_SECONDS, GIF_WIDTHS, gifDims, LIMITS, sizePlan } from './exportPlan';

const QUALITY: { key: Quality; label: string; bpp: number; tip: string }[] = [
  { key: 'best', label: 'Best', bpp: 0.16, tip: 'Highest quality, larger file' },
  { key: 'balanced', label: 'Balanced', bpp: 0.1, tip: 'Visually close to the original at a sensible size' },
  { key: 'small', label: 'Smaller', bpp: 0.055, tip: 'Smallest file, for sharing' },
];
const SIZES: { key: OutSize; label: string; short: number }[] = [
  { key: '2160', label: '4K', short: 2160 }, { key: '1080', label: '1080p', short: 1080 }, { key: '720', label: '720p', short: 720 }, { key: '480', label: '480p', short: 480 },
];

type Phase = { k: 'setup' } | { k: 'running'; frac: number; eta: number; finishing: boolean } | { k: 'done'; path: string; ms: number } | { k: 'error'; msg: string };

// Export choices that aren't part of the edit: remembered for the session.
const [format, setFormat] = createSignal<'video' | 'gif'>('video');
/** File size limit in MB (0 = none). */
const [limitMb, setLimitMb] = createSignal(0);
const [customMb, setCustomMb] = createSignal(100);
const [gifW, setGifW] = createSignal(480);
const [gifFps, setGifFps] = createSignal(15);

export function ExportSheet(p: { ed: Editor; onClose: () => void; onDone: (path: string) => void; onShow: (path: string) => void }) {
  const ed = p.ed;
  let panel!: HTMLDivElement;
  onMount(() => popIn(panel, 'top right'));
  const [engine] = createResource(() => invoke('vedit_engine').catch(() => null));
  const [srcSize] = createResource(() => invoke('stat', { paths: [ed.path] }).then((r) => r[0]?.size ?? 0).catch(() => 0));
  const [phase, setPhase] = createSignal<Phase>({ k: 'setup' });
  const [note, setNote] = createSignal<string | null>(null);

  const d = () => ed.doc();
  const gif = () => format() === 'gif';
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
  // (each clip starts on one, and ends where one begins; the video's own ends are free). Clips
  // are cut one by one and joined, so their order on the timeline doesn't matter.
  const trimOnly = () => !gif() && !d().crop && d().rotate === 0 && d().anns.length === 0 && d().speed === 1 && d().outSize === 'original' && !looksChanged(ed)
    && (!soundChanged(ed) || remakeSoundOk(ed.path));
  /** A lossless copy of the picture with the sound encoded anew. */
  const soundOnly = () => soundChanged(ed) && lossless();
  const soundCodec = () => { const e = ed.path.replace(/^.*\./, '').toLowerCase(); return e === 'webm' ? 'Opus' : e === 'avi' ? 'MP3' : 'AAC'; };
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
  createEffect(on(losslessOk, (ok) => setMode(ok && !limitMb() ? 'lossless' : 'exact')));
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
        // Don't reach into the footage of the clip before it, if that one shows what comes just before.
        const prev = segs[c.seg - 1];
        const lo = prev && prev.b <= s.a + 1e-6 ? prev.b : 0;
        if (key >= lo - 1e-6) s.a = key;
      } else if (key > s.a + f * 0.5) s.b = key;
    });
    ed.commit({ segs: segs.filter((s) => s.b - s.a > f * 0.5) });
  };

  // ── What gets exported ─────────────────────────────────────────────────────
  /** A GIF of just the selected clip, when one is selected. */
  const [onlySel, setOnlySel] = createSignal(false);
  const selSeg = (): Seg | null => { const s = ed.sel(); return s?.kind === 'seg' ? d().segs[s.i] ?? null : null; };
  const segments = (): Seg[] => (gif() && onlySel() && selSeg() ? [selSeg()!] : d().segs);
  const outLen = () => keptLength(segments()) / (d().speed || 1);

  const [outName] = createResource(() => [lossless(), gif(), ed.path] as const, ([l, g]) =>
    invoke('vedit_output_name', { path: ed.path, lossless: l, ext: g ? 'gif' : undefined }).catch(() => ''));
  const audio = () => !!ed.st()?.audio && !d().mute;
  const qualityBitrate = (o: { w: number; h: number }, q: Quality) => {
    const fps = ed.fps();
    const target = QUALITY.find((x) => x.key === q)!.bpp * o.w * o.h * fps;
    // Never spend far more bits per pixel than the source had: it can't add detail.
    const src = srcSize() ?? 0;
    const srcBpp = src && ed.dur() ? (src * 8) / ed.dur() / Math.max(1, ed.W() * ed.H() * fps) : 1;
    const cap = Math.max(srcBpp * 1.6, 0.045) * o.w * o.h * fps;
    return Math.round(Math.max(1_000_000, Math.min(target, cap, 150_000_000)));
  };
  const limitBytes = () => (limitMb() > 0 ? limitMb() * 1_000_000 : 0);
  /** With a size limit: the bitrate, audio and (only if needed) a smaller picture that fit it. */
  const plan = createMemo(() => {
    const L = limitBytes();
    if (!L || lossless() || gif()) return null;
    return sizePlan({ bytes: L, seconds: outLen(), fps: ed.fps(), audio: audio(), dims: dims(), base: base(), bestBitrate: (o) => qualityBitrate(o, 'best') });
  });
  const outDims = () => (gif() ? gifDims(base(), gifW()) : plan()?.dims ?? dims());
  const bitrate = () => plan()?.video ?? qualityBitrate(dims(), d().quality);
  const audioBitrate = () => plan()?.audio ?? 192_000;

  // GIF size: encode two seconds from the middle with the chosen settings and scale up.
  const gifTooLong = () => outLen() > GIF_MAX_SECONDS;
  const sampleSpan = (): Seg[] => {
    const segs = segments(), len = keptLength(segs), want = Math.min(2, len);
    let from = Math.max(0, len / 2 - want / 2), left = want;
    const out: Seg[] = [];
    for (const s of segs) {
      const l = s.b - s.a;
      if (from >= l) { from -= l; continue; }
      const a = s.a + from, b = Math.min(s.b, a + left);
      out.push({ a, b });
      left -= b - a; from = 0;
      if (left <= 1e-6) break;
    }
    return out;
  };
  const [gifEst] = createResource(
    () => (gif() && phase().k === 'setup' && !gifTooLong() && outLen() > 0 ? `${gifW()}|${gifFps()}|${JSON.stringify(segments())}|${d().anns.length}|${d().speed}` : null),
    async () => {
      await new Promise((r) => setTimeout(r, 250));
      const sample = sampleSpan();
      const sl = keptLength(sample) / (d().speed || 1);
      if (!sl) return null;
      try {
        const spec = await buildSpec(sample, gifDims(base(), gifW()), true);
        const bytes = await invoke('vedit_sample_size', { spec });
        return (bytes * outLen()) / sl;
      } catch { return null; }
    },
  );

  const estimate = () => {
    if (gif()) return gifEst() ?? null;
    if (lossless()) { const s = srcSize() ?? 0; return ed.dur() ? (s * keptLength(d().segs)) / ed.dur() : 0; }
    if (plan()) return plan()!.roomy ? ((plan()!.video + (audio() ? plan()!.audio : 0)) * outLen()) / 8 * 1.01 : limitBytes();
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

  async function buildSpec(segs: Seg[], o: { w: number; h: number }, sample = false): Promise<VideoExportSpec> {
    const c = d().crop;
    const s = o.w / base().w;
    const look = await lookSpec(ed, s);
    const L = limitBytes();
    return {
      job: sample ? Math.floor(Math.random() * 1e12) + 1 : job, src: ed.path, segments: segs.map((x) => [x.a, x.b] as [number, number]), lossless: !gif() && lossless(),
      rotate: d().rotate, crop: c ? [Math.round(c.x), Math.round(c.y), Math.round(c.w), Math.round(c.h)] : null,
      width: o.w, height: o.h, mute: d().mute, audio: !!ed.st()?.audio, speed: d().speed, fps: ed.fps(), bitrate: bitrate(), ...look,
      ...(gif() ? { format: 'gif' as const, gifFps: Math.min(gifFps(), Math.round(ed.fps())) } : {}),
      ...(!gif() && !lossless() && L ? { maxBytes: L, audioBitrate: audioBitrate() } : {}),
    };
  }

  async function run() {
    if (gif() && gifTooLong()) return;
    job = Date.now();
    const spec = await buildSpec(segments(), outDims());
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
  const gifWidths = () => GIF_WIDTHS.filter((w) => w <= Math.max(GIF_WIDTHS[0], base().w));
  const gifRates = () => GIF_FPS.filter((f) => f <= Math.max(GIF_FPS[0], Math.round(ed.fps())));
  const canExport = () => (gif() ? !gifTooLong() : lossless() || !engine() || engine()!.available);
  const sizeText = () => {
    const e = estimate();
    if (gif() && gifEst.loading) return 'Estimating…';
    if (e == null) return '—';
    if (plan() && !plan()!.roomy) return `Under ${limitMb()} MB`;
    return `≈ ${fmtSize(Math.max(0, Math.round(e)))}`;
  };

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
            <div class="vx-row vx-row-inline">
              <div class="seg" role="radiogroup" aria-label="Format">
                <button classList={{ on: !gif() }} onClick={() => setFormat('video')} role="radio" aria-checked={!gif()}>Video</button>
                <button classList={{ on: gif() }} onClick={() => setFormat('gif')} role="radio" aria-checked={gif()} data-tip="An animated GIF, for short clips">GIF</button>
              </div>
              <Show when={gif() && selSeg() && d().segs.length > 1}>
                <div class="seg" role="radiogroup" aria-label="Part">
                  <button classList={{ on: !onlySel() }} onClick={() => setOnlySel(false)}>Whole video</button>
                  <button classList={{ on: onlySel() }} onClick={() => setOnlySel(true)}>Selected clip</button>
                </div>
              </Show>
            </div>
            <Show when={trimOnly()}>
              <div class="vx-row">
                <div class="vx-modes">
                  <button class="vx-mode" classList={{ on: lossless() }} disabled={!losslessOk()} onClick={() => { setLimitMb(0); setMode('lossless'); }}>
                    <VxIcon name="bolt" size={18} />
                    <span><b>Fast, lossless</b><small>{soundChanged(ed) ? 'Copies the original picture, re-encodes only the sound.' : 'Copies the original video. Done in seconds.'}</small></span>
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
            <Show when={(looksChanged(ed) || (soundChanged(ed) && !remakeSoundOk(ed.path))) && !d().crop && d().rotate === 0 && d().anns.length === 0 && d().speed === 1 && d().outSize === 'original'}>
              <div class="vx-hint">{looksChanged(ed) ? "Colour changes are applied by re-encoding, so a lossless copy isn't possible." : "This file type can't hold the changed sound in a lossless copy, so the video is re-encoded."}</div>
            </Show>
            <Show when={!gif() && !lossless()}>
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
                <div class="vx-label">File size limit</div>
                <div class="vx-chips">
                  <button class="chip" classList={{ on: !limitMb() }} onClick={() => setLimitMb(0)}>None</button>
                  <For each={LIMITS}>{(mb) => <button class="chip" classList={{ on: limitMb() === mb }} onClick={() => setLimitMb(mb)}>{mb} MB</button>}</For>
                  <button class="chip" classList={{ on: limitMb() > 0 && !LIMITS.includes(limitMb()) }} onClick={() => setLimitMb(customMb())}>Custom</button>
                  <Show when={limitMb() > 0 && !LIMITS.includes(limitMb())}>
                    <span class="vx-dims num">
                      <input class="vx-num" type="number" min="1" max="100000" step="1" value={limitMb()} aria-label="Limit in MB"
                        onChange={(e) => { const v = Math.max(1, Math.min(100000, Math.round(Number(e.currentTarget.value) || 100))); setCustomMb(v); setLimitMb(v); }} />
                      <span>MB</span>
                    </span>
                  </Show>
                </div>
                <Show when={plan()}>{(pl) => (
                  <Show when={pl().verdict !== 'good' || pl().scaled}>
                    <div class="vx-hint" classList={{ warn: pl().verdict === 'poor' }}>
                      <Switch>
                        <Match when={pl().verdict === 'poor'}>
                          {limitMb()} MB is too small for {fmtTime(outLen(), false)} of video to look acceptable, even at {pl().dims.w} × {pl().dims.h}. Shorten it or allow a larger file.
                        </Match>
                        <Match when={pl().verdict === 'low'}>
                          Fits at {pl().dims.w} × {pl().dims.h}, with visibly reduced quality.
                        </Match>
                        <Match when={pl().scaled}>Made {pl().dims.w} × {pl().dims.h} so it fits in {limitMb()} MB and stays sharp.</Match>
                      </Switch>
                    </div>
                  </Show>
                )}</Show>
              </div>
              <Show when={!plan()}>
                <div class="vx-row">
                  <div class="vx-label">Quality</div>
                  <div class="seg">
                    <For each={QUALITY}>{(q) => <button classList={{ on: d().quality === q.key }} data-tip={q.tip} onClick={() => ed.commit({ quality: q.key })}>{q.label}</button>}</For>
                  </div>
                </div>
              </Show>
            </Show>
            <Show when={gif()}>
              <div class="vx-row">
                <div class="vx-label">Width</div>
                <div class="vx-chips">
                  <For each={gifWidths()}>{(w) => <button class="chip" classList={{ on: gifW() === w }} onClick={() => setGifW(w)}>{w} px</button>}</For>
                </div>
              </div>
              <div class="vx-row">
                <div class="vx-label">Frame rate</div>
                <div class="seg">
                  <For each={gifRates()}>{(f) => <button classList={{ on: gifFps() === f }} onClick={() => setGifFps(f)}>{f} fps</button>}</For>
                </div>
              </div>
              <Show when={gifTooLong()}>
                <div class="vx-hint warn">GIFs are for short clips, up to {GIF_MAX_SECONDS} s. This is {fmtTime(outLen(), false)}: shorten it{d().segs.length > 1 ? ', pick one clip' : ''}, or export a video.</div>
              </Show>
            </Show>
            <div class="vx-summary">
              <div><span class="vx-label">Length</span><b class="num">{fmtTime(outLen(), true, outLen() >= 3600)}</b></div>
              <div><span class="vx-label">Picture</span><b class="num">{lossless() ? `${even(ed.W())} × ${even(ed.H())}` : `${outDims().w} × ${outDims().h}`}</b></div>
              <div><span class="vx-label">File size</span><b class="num">{sizeText()}</b></div>
              <div><span class="vx-label">{gif() ? 'Frame rate' : 'Audio'}</span><b>{gif() ? `${Math.min(gifFps(), Math.round(ed.fps()))} fps` : ed.st()?.audio ? (d().mute ? 'Removed' : lossless() && !soundOnly() ? 'Original' : `${lossless() ? soundCodec() : 'AAC'} ${Math.round(audioBitrate() / 1000)} kbps`) : 'None'}</b></div>
            </div>
            <Show when={phase().k === 'error'}><div class="vx-hint err"><VxIcon name="alert" size={14} />{(phase() as { msg: string }).msg}</div></Show>
            <Show when={note()}><div class="vx-hint">{note()}</div></Show>
            <Show when={!gif() && !lossless() && engine() && !engine()!.available}>
              <div class="vx-hint err"><VxIcon name="alert" size={14} />No video encoder is available on this PC, so re-encoding isn't possible.</div>
            </Show>
            <div class="vx-sheet-foot">
              <Show when={!gif() && !lossless() && engine()?.available}><span class="vx-foot-note">{engine()!.hardware ? 'Hardware encoding' : 'Software encoding'} · {engine()!.label}</span></Show>
              <span class="flex" />
              <button class="btn btn-text btn-outline" onClick={p.onClose}>Cancel</button>
              <button class="btn btn-text vx-primary" disabled={!canExport()} onClick={run}>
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
