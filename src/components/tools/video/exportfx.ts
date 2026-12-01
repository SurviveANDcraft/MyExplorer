// The parts of an export spec that carry the look (annotations, redaction, colour, sound), shared
// by the export and "Save frame", so both match the preview.
import { invoke } from '../../../ipc/invoke';
import type { VideoExportSpec } from '../../../ipc/types';
import type { Editor } from './editor';
import { ADJUST0, fmtTime } from './model';
import { annPng } from './render';
import { adjustActive, adjustOf, blurAmount, blurKind, featherPx, grade, rgb, st } from './style';

/** The colour/sound/annotation part of the spec for output scale `s` (output px per picture px). */
export async function lookSpec(ed: Editor, s: number): Promise<Pick<VideoExportSpec, 'overlays' | 'blurs' | 'fx' | 'volume' | 'afadeIn' | 'afadeOut' | 'audioClips' | 'channels' | 'balance'>> {
  const d = ed.doc();
  const c = d.crop;
  const ox = c?.x ?? 0, oy = c?.y ?? 0;
  const overlays: VideoExportSpec['overlays'] = [];
  const blurs: VideoExportSpec['blurs'] = [];
  for (const a of d.anns) {
    if (a.kind === 'blur') {
      const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
      blurs.push({
        x: Math.round((x0 - ox) * s), y: Math.round((y0 - oy) * s), w: Math.round(Math.abs(a.w) * s), h: Math.round(Math.abs(a.h) * s), start: a.start, end: a.end,
        kind: blurKind(a), amount: blurAmount(a, ed.W(), ed.H()) * s, feather: featherPx(a) * s, ellipse: st(a).shape === 'ellipse', color: rgb(a.color),
      });
    } else {
      const png = annPng(a, s, ox, oy);
      if (png) overlays.push({ ...png, start: a.start, end: a.end, fadeIn: st(a).fadeIn, fadeOut: st(a).fadeOut });
    }
  }
  const adj = adjustOf(d);
  // Every RGB <-> YUV conversion in the export uses the matrix the player decoded with, so colours
  // (graded or annotation colours) come out as previewed.
  const id = ed.player.id();
  const [colormatrix, colorlevels] = id == null ? [null, null] : await Promise.all([
    invoke('vedit_get', { id, name: 'video-params/colormatrix' }).catch(() => null),
    invoke('vedit_get', { id, name: 'video-params/colorlevels' }).catch(() => null),
  ]);
  const on = adjustActive(adj);
  const fx: VideoExportSpec['fx'] = { grade: grade(on ? adj : ADJUST0), vignette: on ? adj.vignette / 100 : 0, sharpen: on ? adj.sharpen / 100 : 0, colormatrix, colorlevels };
  const vol = d.volume ?? 1;
  return {
    overlays, blurs, fx, volume: Math.abs(vol - 1) > 1e-3 ? vol : null, afadeIn: d.afadeIn ?? 0, afadeOut: d.afadeOut ?? 0,
    audioClips: d.audio ? d.audio.map((c) => ({ a: c.a, b: c.b, o: c.o, vol: c.mute ? 0 : c.vol ?? 1 })) : null,
    channels: d.channels ?? 'stereo', balance: d.balance ?? 0,
  };
}

/** The picture needs re-making (no lossless copy of the video). */
export const looksChanged = (ed: Editor) => adjustActive(adjustOf(ed.doc()));
/** The sound is made anew (detached, channels, gain, fades): the picture can still be copied. */
export const soundChanged = (ed: Editor) => {
  const d = ed.doc();
  if (!ed.hasAudio() || d.mute) return false;
  return !!d.audio || (d.channels ?? 'stereo') !== 'stereo' || Math.abs(d.balance ?? 0) > 1e-3
    || Math.abs((d.volume ?? 1) - 1) > 1e-3 || (d.afadeIn ?? 0) > 0 || (d.afadeOut ?? 0) > 0;
};
/** Containers a lossless copy can carry re-made sound in (export.rs copy_audio_codec). */
export const remakeSoundOk = (path: string) => ['mp4', 'm4v', 'mov', 'mkv', 'ts', 'mts', 'm2ts', 'webm', 'avi'].includes(path.replace(/^.*\./, '').toLowerCase());

/** Save the frame under the playhead, edited, as a PNG next to the video. Returns its path. */
export async function saveFrame(ed: Editor): Promise<string> {
  const d = ed.doc();
  const c = d.crop;
  const w = Math.round(c ? c.w : ed.W()), h = Math.round(c ? c.h : ed.H());
  const t = ed.pos();
  const look = await lookSpec(ed, 1);
  const spec: VideoExportSpec = {
    job: Date.now(), src: ed.path, segments: [[t, t + ed.frame()]], lossless: false,
    rotate: d.rotate, crop: c ? [Math.round(c.x), Math.round(c.y), Math.round(c.w), Math.round(c.h)] : null,
    width: w - (w % 2), height: h - (h % 2), mute: true, audio: false, speed: 1, fps: ed.fps(), bitrate: 0, ...look,
  };
  const stem = ed.path.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  // "clip (frame 0m10.83s)": a valid file name that still reads as a time.
  const parts = fmtTime(t, true).split(':');
  const name = `${stem} (frame ${parts.length > 2 ? `${Number(parts[0])}h` : ''}${Number(parts[parts.length - 2])}m${parts[parts.length - 1]}s)`;
  return invoke('vedit_frame', { spec, t, name });
}
