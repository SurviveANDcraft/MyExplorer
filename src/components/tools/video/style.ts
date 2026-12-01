// Annotation style defaults, the picture effects (colour presets, redaction parameters) and the
// numbers both the live preview (mpv shader, fx.rs) and the export are driven by, so the two can't
// drift apart.
import type { Adjust, Ann, AnnKind, Doc } from './model';
import { ADJUST0 } from './model';

/** Fully resolved style of an annotation (optional fields filled in). */
export function st(a: Ann) {
  return {
    opacity: a.opacity ?? 1,
    fadeIn: a.fadeIn ?? 0,
    fadeOut: a.fadeOut ?? 0,
    shape: a.shape ?? 'rect',
    fill: a.fill ?? null,
    fillOpacity: a.fillOpacity ?? 0.35,
    radius: a.radius ?? 20,
    head: a.head ?? true,
    dash: a.dash ?? false,
    weight: a.weight ?? 650,
    bg: a.bg ?? null,
    bgOpacity: a.bgOpacity ?? 0.7,
    align: a.align ?? 'left',
    blur: a.blur ?? 'blur',
    strength: a.strength ?? 50,
    feather: a.feather ?? 0,
  };
}

/** Style fields a kind uses (what "remember for the next one" keeps). */
export const STYLE_KEYS: Record<AnnKind, (keyof Ann)[]> = {
  rect: ['color', 'size', 'opacity', 'shape', 'fill', 'fillOpacity', 'radius', 'fadeIn', 'fadeOut'],
  arrow: ['color', 'size', 'opacity', 'head', 'dash', 'fadeIn', 'fadeOut'],
  text: ['color', 'size', 'opacity', 'weight', 'bg', 'bgOpacity', 'align', 'fadeIn', 'fadeOut'],
  blur: ['color', 'blur', 'strength', 'feather', 'shape', 'fadeIn', 'fadeOut'],
};

/** Alpha of an annotation at source time t (opacity × fades), 0 when not showing. */
export function annAlpha(a: Ann, t: number, always = false) {
  const s = st(a);
  if (t < a.start - 1e-4 || t >= a.end - 1e-4) return always ? s.opacity : 0;
  let f = 1;
  if (s.fadeIn > 0) f = Math.min(f, (t - a.start) / s.fadeIn);
  if (s.fadeOut > 0) f = Math.min(f, (a.end - t) / s.fadeOut);
  return s.opacity * Math.max(0, Math.min(1, f));
}

// ── Redaction ────────────────────────────────────────────────────────────────
/** Blur sigma / pixel block size in picture px for a strength (relative to the picture). */
export function blurAmount(a: Ann, W: number, H: number) {
  const s = st(a), short = Math.max(1, Math.min(W, H));
  return s.blur === 'pixelate' ? 4 + (s.strength / 100) * 0.06 * short : 1 + (s.strength / 100) * 0.04 * short;
}
export const featherPx = (a: Ann) => (st(a).feather / 100) * 0.25 * Math.min(Math.abs(a.w), Math.abs(a.h));
const hex3 = (c: string): [number, number, number] => {
  const n = parseInt((c || '#000000').slice(1), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export const rgb = hex3;
export const blurKind = (a: Ann) => ({ blur: 0, pixelate: 1, solid: 2 })[st(a).blur];

/** Shader box values (fx.rs FIELDS): x0 y0 x1 y1 t a f e r g b, picture px. */
export function fxBox(a: Ann, W: number, H: number): number[] {
  const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
  const c = hex3(a.color);
  return [x0, y0, x0 + Math.abs(a.w), y0 + Math.abs(a.h), blurKind(a), blurAmount(a, W, H), featherPx(a), st(a).shape === 'ellipse' ? 1 : 0, c[0] / 255, c[1] / 255, c[2] / 255];
}

// ── Colour ───────────────────────────────────────────────────────────────────
export const adjustOf = (d: Doc): Adjust => d.adjust ?? ADJUST0;
export const adjustActive = (a: Adjust) => (Object.keys(ADJUST0) as (keyof Adjust)[]).some((k) => a[k] !== 0);
/** Slider values → fx.rs Grade (each -1..1). */
export function grade(a: Adjust) {
  const n = (v: number) => Math.max(-1, Math.min(1, v / 100));
  return {
    exposure: n(a.exposure), contrast: n(a.contrast), saturation: n(a.saturation), vibrance: n(a.vibrance),
    temperature: n(a.temperature), tint: n(a.tint), highlights: n(a.highlights), shadows: n(a.shadows),
  };
}

export interface Preset { key: string; label: string; adj: Partial<Adjust> }
/** A few well-made looks: plain slider combinations, scaled by the intensity. */
export const PRESETS: Preset[] = [
  { key: 'vivid', label: 'Vivid', adj: { contrast: 22, vibrance: 45, saturation: 8, shadows: 8 } },
  { key: 'warm', label: 'Warm', adj: { temperature: 38, tint: 6, vibrance: 10, highlights: -6 } },
  { key: 'cool', label: 'Cool', adj: { temperature: -36, tint: -4, contrast: 6 } },
  { key: 'bw', label: 'Black & white', adj: { saturation: -100, contrast: 25, shadows: -6 } },
  { key: 'faded', label: 'Faded', adj: { contrast: -45, saturation: -22, shadows: 30, highlights: -12 } },
  { key: 'cinematic', label: 'Cinematic', adj: { contrast: 28, saturation: -14, temperature: -12, tint: 4, highlights: -18, shadows: -10, vignette: 35 } },
];
/** Preset scaled by intensity 0..100. */
export function presetAdjust(p: Preset, intensity: number): Adjust {
  const k = intensity / 100;
  const out = { ...ADJUST0 };
  for (const [key, v] of Object.entries(p.adj) as [keyof Adjust, number][]) out[key] = Math.round(v * k);
  return out;
}
