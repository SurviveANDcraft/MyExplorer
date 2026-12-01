// Editor glyphs in the app's line-icon language (24 px grid, 1.5 px stroke).
const p = (d: string) => `<path d="${d}"/>`;
const F = (d: string) => `<path d="${d}" fill="currentColor" stroke="none"/>`;

const VX = {
  play: F('M8 5.2v13.6c0 .8.9 1.3 1.6.8l10-6.8a1 1 0 0 0 0-1.6l-10-6.8c-.7-.5-1.6 0-1.6.8z'),
  pause: F('M6.5 5h3.5v14H6.5zM14 5h3.5v14H14z'),
  stepBack: p('M17.5 6.5v11L10 12z') + p('M6.5 6.5v11'),
  stepFwd: p('M6.5 6.5v11L14 12z') + p('M17.5 6.5v11'),
  toStart: p('M18 6.5v11l-8-5.5z') + p('M6 6v12'),
  toEnd: p('M6 6.5v11l8-5.5z') + p('M18 6v12'),
  inPoint: p('M10 4.5H7v15h3') + p('M13 12h6M16 9l3 3-3 3'),
  outPoint: p('M14 4.5h3v15h-3') + p('M11 12H5M8 9l-3 3 3 3'),
  split: p('M12 3.5v17') + p('M8.5 7.5L12 4l3.5 3.5M8.5 16.5L12 20l3.5-3.5'),
  trash: p('M4.5 6.5h15M9.5 6.5v-2h5v2M6.5 6.5l.8 12a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9l.8-12'),
  restore: p('M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4'),
  trim: p('M7 4.5v15M17 4.5v15') + '<rect x="7" y="7.5" width="10" height="9" rx="1"/>' + p('M4 7.5h3M17 16.5h3'),
  crop: p('M6.5 3v14.5H21M3 6.5h14.5V21'),
  annotate: p('M4.5 19.5h4l10.3-10.3a2.8 2.8 0 0 0-4-4L4.5 15.5zM13.5 6.5l4 4'),
  rotate: p('M5 13a7 7 0 1 0 2-5.6') + p('M5 4v4h4') + '<rect x="10" y="10" width="5.5" height="5.5" rx="1"/>',
  text: p('M5.5 6.5V5h13v1.5M12 5v14M9.5 19h5'),
  arrow: p('M5.5 18.5L18 6') + p('M10.5 6H18v7.5'),
  rect: '<rect x="4.5" y="6.5" width="15" height="11" rx="2"/>',
  blur: '<rect x="4.5" y="4.5" width="15" height="15" rx="2.5"/>' + '<circle cx="9" cy="9" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="9" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="15" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.2" fill="currentColor" stroke="none"/>',
  sound: p('M4 9.5h3l4.5-4v13L7 14.5H4z') + p('M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11'),
  muted: p('M4 9.5h3l4.5-4v13L7 14.5H4z') + p('M15.5 9.5l5 5M20.5 9.5l-5 5'),
  speed: p('M4.5 16a7.5 7.5 0 1 1 15 0') + p('M12 16l3.5-4.5') + '<circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none"/>',
  export: p('M12 15V4M7.5 8.5L12 4l4.5 4.5M5 13.5v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4'),
  close: p('M6.5 6.5l11 11M17.5 6.5l-11 11'),
  back: p('M15 5.5L8.5 12l6.5 6.5'),
  check: p('M5 12.5l4.5 4.5L19 7.5'),
  film: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/>' + p('M7.5 5v14M16.5 5v14M3.5 9.5h4M3.5 14.5h4M16.5 9.5h4M16.5 14.5h4'),
  zoomIn: '<circle cx="11" cy="11" r="6.5"/>' + p('M20 20l-4.2-4.2M8.5 11h5M11 8.5v5'),
  zoomOut: '<circle cx="11" cy="11" r="6.5"/>' + p('M20 20l-4.2-4.2M8.5 11h5'),
  fit: p('M4 5v14M20 5v14M7.5 12h9M10.5 9l-3 3 3 3M13.5 9l3 3-3 3'),
  folder: p('M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'),
  bolt: p('M13 3.5L5.5 13.5h6l-1 7 8-10.5h-6z'),
  alert: p('M10.3 4.8a2 2 0 0 1 3.4 0l7.2 12.5a2 2 0 0 1-1.7 3H4.8a2 2 0 0 1-1.7-3zM12 10v4') + '<circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none"/>',
  undo: p('M9 14L4.5 9.5 9 5M4.5 9.5H15a5 5 0 0 1 0 10h-3.5'),
  redo: p('M15 14l4.5-4.5L15 5M19.5 9.5H9a5 5 0 0 0 0 10h3.5'),
  reset: p('M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4'),
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/>' + p('M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2'),
  camera: p('M4.5 8.5a2 2 0 0 1 2-2h2l1.5-2h4l1.5 2h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z') + '<circle cx="12" cy="13" r="3.2"/>',
  panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/>' + p('M14.5 4.5v15'),
  link: p('M10 14a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1') + p('M14 10a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1'),
  unlink: p('M13 7l1-1a3.5 3.5 0 0 1 5 5l-1 1M11 17l-1 1a3.5 3.5 0 0 1-5-5l1-1') + p('M8.5 4.5v2M4.5 8.5h2M15.5 19.5v-2M19.5 15.5h-2'),
  channels: p('M4 9v6M7 6.5v11M10 9v6') + p('M14 10v4M17 7.5v9M20 10v4'),
} as const;
export type VxIconName = keyof typeof VX;

export function VxIcon(props: { name: VxIconName; size?: number; class?: string }) {
  return (
    <svg class={`ic ${props.class ?? ''}`} width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" innerHTML={VX[props.name]} />
  );
}
