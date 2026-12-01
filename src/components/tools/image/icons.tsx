// Editor glyphs in the app's 1.5 px line style (kept here so the shared icon set stays untouched).
import { JSX, splitProps } from 'solid-js';

const p = (d: string) => `<path d="${d}"/>`;
const ED = {
  pointer: p('M6.5 4.5l11 6.2-4.7 1.4-1.9 4.9z'),
  crop: p('M7 3.5v13.5h13.5M3.5 7H17v13.5'),
  resize: '<rect x="3.5" y="10.5" width="10" height="10" rx="1.5"/>' + p('M13.5 3.5h7v7M20.5 3.5l-7.5 7.5'),
  redact: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/>' + '<rect x="7" y="9.5" width="10" height="5" rx="1" fill="currentColor" stroke="none"/>',
  annotate: p('M4.5 19.5l1-4L15 6a2.1 2.1 0 0 1 3 3l-9.5 9.5zM13 8l3 3M13.5 19.5h6'),
  arrow: p('M5.5 18.5L18 6M10.5 6H18v7.5'),
  rect: '<rect x="4" y="6" width="16" height="12" rx="2"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>',
  line: p('M5 19L19 5'),
  pen: p('M3.5 16.5c2.6-5.3 4.8-7.6 6.6-6 1.9 1.7-1.2 6.1 1.6 6.1 2.4 0 3.6-5.4 8.8-9.1'),
  hl: p('M15 4.5l4.5 4.5-7.5 7.5H7.5V12zM4 20h16'),
  text: p('M5.5 7V5h13v2M12 5v14M9.5 19h5'),
  rotL: '<rect x="9.5" y="9.5" width="10" height="10" rx="1.5"/>' + p('M4.5 13V9.5a4 4 0 0 1 4-4H13M10.5 3l2.5 2.5-2.5 2.5'),
  rotR: '<rect x="4.5" y="9.5" width="10" height="10" rx="1.5"/>' + p('M19.5 13V9.5a4 4 0 0 0-4-4H11M13.5 3L11 5.5 13.5 8'),
  flipH: p('M12 3.5v17M9 7.5L4 17h5zM15 7.5l5 9.5h-5z'),
  flipV: p('M3.5 12h17M7.5 9L17 4v5zM7.5 15l9.5 5v-5z'),
  orient: '<rect x="3.5" y="8.5" width="11" height="8" rx="1.5"/>' + p('M17.5 4.5h1a2 2 0 0 1 2 2v11M15.5 4.5l2-1.5M15.5 4.5l2 1.5'),
  fit: p('M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15'),
  blur: '<circle cx="12" cy="12" r="7.5" stroke-dasharray="1.8 2.6"/><circle cx="12" cy="12" r="3.5"/>',
  pixelate: '<rect x="4" y="4" width="16" height="16" rx="2"/>' + p('M4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16'),
  box: '<rect x="4" y="7" width="16" height="10" rx="1.5" fill="currentColor"/>',
  save: p('M12 4v10.5M7.5 10l4.5 4.5 4.5-4.5M4.5 15.5v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5'),
  revert: p('M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4'),
  straighten: p('M3.5 15l17-6M3.5 19.5h17'),
  lockOn: '<rect x="5" y="10.5" width="14" height="10" rx="2"/>' + p('M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5'),
  lockOff: '<rect x="5" y="10.5" width="14" height="10" rx="2"/>' + p('M8.5 10.5V8a3.5 3.5 0 0 1 6.8-1.2'),
  upload: p('M12 15.5V4.5M7.5 9L12 4.5 16.5 9M4.5 15.5v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5'),
  chevronDown: p('M6.5 10l5.5 5.5 5.5-5.5'),
  close: p('M6.5 6.5l11 11M17.5 6.5l-11 11'),
  trash: p('M4.5 6.5h15M9.5 6.5v-2h5v2M6.5 6.5l.8 12a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9l.8-12M10 10.5v6M14 10.5v6'),
  undo: p('M9 14L4.5 9.5 9 5M4.5 9.5H15a5 5 0 0 1 0 10h-3.5'),
  redo: p('M15 14l4.5-4.5L15 5M19.5 9.5H9a5 5 0 0 0 0 10h3.5'),
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/>' + p('M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2'),
  plus: p('M12 5v14M5 12h14'),
  minus: p('M5 12h14'),
  check: p('M5 12.5l4.5 4.5L19 7.5'),
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.6"/>' + p('M20.5 15.5L16 11l-8.5 8.5'),
  alert: p('M10.3 4.8a2 2 0 0 1 3.4 0l7.2 12.5a2 2 0 0 1-1.7 3H4.8a2 2 0 0 1-1.7-3zM12 10v4') + '<circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none"/>',
  folder: p('M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'),
  external: p('M14 4.5h5.5V10M19.5 4.5L11 13M17 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4'),
} as const;
export type EdIconName = keyof typeof ED;

export function EdIcon(props: { name: EdIconName; size?: number } & JSX.SvgSVGAttributes<SVGSVGElement>) {
  const [own, rest] = splitProps(props, ['name', 'size']);
  return (
    <svg class="ic" width={own.size ?? 16} height={own.size ?? 16} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" innerHTML={ED[own.name]} {...rest} />
  );
}
