import { createMemo, createResource, createSignal, For, Index, onCleanup, Show } from 'solid-js';
import { invoke } from '../../ipc/invoke';
import type { CellStyle, SheetData } from '../../ipc/types';
import { fmtCount } from '../../lib/fs';

const HEAD_H = 22;      // column-letter header
const OVERSCAN = 8;
const KEY = 4096;       // r * KEY + c (MAX_COLS = 256 on the backend)

const colName = (c: number) => {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
/** Excel column width (characters of the default font) → px at 100%. */
const excelPx = (w: number) => (w <= 0 ? 0 : Math.round(w * 7 + 5));
const prefix = (sizes: number[]) => {
  const x = [0];
  for (const s of sizes) x.push(x[x.length - 1] + s);
  return x;
};
/** Last index i with xs[i] <= v. */
const floorIdx = (xs: number[], v: number) => {
  let a = 0, b = xs.length - 1;
  while (a < b) { const m = (a + b + 1) >> 1; if (xs[m] <= v) a = m; else b = m - 1; }
  return a;
};

function cellCss(st: CellStyle | undefined, x: number, y: number, w: number, h: number) {
  const s: Record<string, string> = { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` };
  if (!st) return s;
  if (st.b) s['font-weight'] = '600';
  if (st.i) s['font-style'] = 'italic';
  if (st.u || st.s) s['text-decoration'] = [st.u && 'underline', st.s && 'line-through'].filter(Boolean).join(' ');
  if (st.color) s.color = st.color;
  if (st.bg) s.background = st.bg;
  if (st.size) s['font-size'] = `${st.size / 10}pt`;
  if (st.font) s['font-family'] = `"${st.font}", var(--sheet-font)`;
  if (st.align) s['justify-content'] = st.align === 'r' ? 'flex-end' : st.align === 'c' ? 'center' : 'flex-start';
  if (st.align) s['text-align'] = st.align === 'r' ? 'right' : st.align === 'c' ? 'center' : 'left';
  s['align-items'] = st.valign === 't' ? 'flex-start' : st.valign === 'c' ? 'center' : 'flex-end';
  if (st.wrap) { s['white-space'] = 'normal'; s['line-height'] = '1.25'; }
  return s;
}

export function SheetView(p: { path: string; modified: number; mode: 'pane' | 'look' }) {
  const [sheet, setSheet] = createSignal(0);
  const [data] = createResource(() => ({ path: p.path, sheet: sheet(), m: p.modified }), (a) =>
    invoke('sheet_read', { path: a.path, sheet: a.sheet }));
  let scroller: HTMLDivElement | undefined;
  const [view, setView] = createSignal({ top: 0, left: 0, w: 0, h: 0 });
  const sync = () => scroller && setView({ top: scroller.scrollTop, left: scroller.scrollLeft, w: scroller.clientWidth, h: scroller.clientHeight });
  const ro = new ResizeObserver(sync);
  onCleanup(() => ro.disconnect());
  const bind = (el: HTMLDivElement) => { scroller = el; ro.observe(el); queueMicrotask(sync); };

  const d = () => data() as SheetData | undefined;
  const isCsv = () => !d()?.sheets.length;
  const header = () => !!d()?.header;
  const off = () => (header() ? 1 : 0);
  /** Data rows shown in the grid (a CSV header row moves into the sticky header). */
  const rows = () => (header() ? d()!.rows.slice(1) : d()?.rows ?? []);
  const styleRows = () => (header() ? d()!.cellStyles.slice(1) : d()?.cellStyles ?? []);
  const ncols = () => Math.max(d()?.cols ?? 0, 1);
  /** Show some empty grid past the data, like a spreadsheet app. */
  const nrows = () => rows().length + (isCsv() ? 0 : 20);

  const widths = createMemo(() => {
    const s = d();
    if (!s) return [] as number[];
    const n = ncols() + (isCsv() ? 0 : 6);
    if (!isCsv()) return Array.from({ length: n }, (_, c) => excelPx(s.colWidths[c] ?? s.defaultWidth));
    // Delimited text: size columns to their content (sampled).
    const out = new Array(n).fill(0);
    for (const r of s.rows.slice(0, 400)) for (let c = 0; c < r.length; c++) out[c] = Math.max(out[c], r[c].length);
    return out.map((len) => Math.max(56, Math.min(360, Math.round(len * 7.1 + 18))));
  });
  const heights = createMemo(() => {
    const s = d();
    if (!s) return [] as number[];
    return Array.from({ length: nrows() }, (_, r) => s.rowHeights[r + off()] ?? s.defaultHeight);
  });
  const colX = createMemo(() => prefix(widths()));
  const rowY = createMemo(() => prefix(heights()));
  const gutter = () => Math.max(36, String(nrows()).length * 7 + 18);

  /** Merges by covered cell so rows skip them; drawn separately so tall merges survive scrolling. */
  const merges = createMemo(() => {
    const covered = new Set<number>();
    const list = (d()?.merges ?? []).filter(([r0, c0, r1, c1]) => r1 > r0 || c1 > c0);
    for (const [r0, c0, r1, c1] of list) for (let r = r0; r <= r1; r++) for (let c = c0; c <= Math.min(c1, ncols() - 1); c++) covered.add(r * KEY + c);
    return { list, covered };
  });

  const win = createMemo(() => {
    const v = view(), y = rowY(), x = colX();
    const r0 = Math.max(0, floorIdx(y, v.top) - OVERSCAN);
    const r1 = Math.min(nrows() - 1, floorIdx(y, v.top + v.h) + OVERSCAN);
    const c0 = Math.max(0, floorIdx(x, Math.max(0, v.left - 200)));
    const c1 = Math.min(widths().length - 1, floorIdx(x, v.left + v.w + 200));
    return { r0, r1, c0, c1 };
  });
  const range = (a: number, b: number) => (b < a ? [] : Array.from({ length: b - a + 1 }, (_, k) => a + k));
  const visibleRows = createMemo(() => range(win().r0, win().r1));
  const visibleCols = createMemo(() => range(win().c0, win().c1));

  /** Cells for one row, with spreadsheet-style overflow of unwrapped text into empty neighbours. */
  const rowCells = (r: number) => {
    const s = d()!;
    const text = rows()[r];
    if (!text) return [];
    const sty = styleRows()[r] ?? [];
    const { c0, c1 } = win();
    const w = widths(), cov = merges().covered, sr = r + off();
    const out: { c: number; t: string; st?: CellStyle; over: number }[] = [];
    // Text that starts left of the window can still overflow into it.
    let start = c0;
    while (start > 0 && !text[start] && c0 - start < 12) start--;
    for (let c = start; c <= c1 && c < text.length; c++) {
      if (cov.has(sr * KEY + c)) continue;
      const t = text[c] ?? '';
      const st = s.styles[sty[c] ?? 0];
      if (!t && !st?.bg) continue;
      let over = w[c];
      if (t && !st?.wrap && (!st?.align || st.align === 'l')) {
        for (let k = c + 1; k < w.length && !text[k] && !cov.has(sr * KEY + k) && over < 2400; k++) over += w[k];
      }
      out.push({ c, t, st, over });
    }
    return out;
  };

  const visibleMerges = createMemo(() => {
    const { r0, r1 } = win();
    return merges().list.filter(([a, , b]) => b - off() >= r0 && a - off() <= r1);
  });

  const totalW = () => colX()[colX().length - 1] ?? 0;
  const totalH = () => rowY()[rowY().length - 1] ?? 0;
  const footer = () => {
    const s = d();
    if (!s) return '';
    const n = s.totalRows - off();
    return `${s.truncated && isCsv() ? '~' : ''}${fmtCount(n)} ${n === 1 ? 'row' : 'rows'} × ${fmtCount(s.cols)} ${s.cols === 1 ? 'column' : 'columns'}`;
  };
  const pickSheet = (i: number) => { setSheet(i); scroller?.scrollTo(0, 0); };

  return (
    <div class="sheet-wrap" classList={{ 'sheet-paper': !isCsv() }}
      style={!isCsv() && d() ? { '--sheet-font': d()!.font ? `"${d()!.font}", var(--font-ui)` : 'var(--font-ui)', '--sheet-size': `${d()!.fontSize || 11}pt` } : undefined}>
      <div class="sheet-scroll" ref={bind} onScroll={sync} style={{ '--gut': `${gutter()}px` }}>
        <Show when={d()}>
          <div class="sheet-canvas" style={{ width: `${gutter() + totalW()}px`, height: `${HEAD_H + totalH()}px` }}>
            <div class="sheet-head" style={{ width: `${gutter() + totalW()}px` }}>
              <div class="sheet-corner" />
              <For each={visibleCols()}>{(c) => (
                <div class="sheet-colhead" classList={{ 'is-label': header() }} style={{ left: `${gutter() + colX()[c]}px`, width: `${widths()[c]}px` }}
                  title={header() ? d()!.rows[0][c] : undefined}>
                  {header() ? d()!.rows[0][c] ?? '' : colName(c)}
                </div>
              )}</For>
            </div>
            <div class="sheet-rownums">
              <Index each={visibleRows()}>{(r) => (
                <div class="sheet-rownum" style={{ top: `${rowY()[r()]}px`, height: `${heights()[r()]}px`, display: heights()[r()] ? undefined : 'none' }}>{r() + 1}</div>
              )}</Index>
            </div>
            <div class="sheet-cells" style={{ left: `${gutter()}px`, top: `${HEAD_H}px`, width: `${totalW()}px`, height: `${totalH()}px` }}>
              <Index each={visibleCols()}>{(c) => <div class="sheet-vline" style={{ left: `${colX()[c() + 1] - 1}px` }} />}</Index>
              <Index each={visibleRows()}>{(r) => <div class="sheet-hline" style={{ top: `${rowY()[r() + 1] - 1}px` }} />}</Index>
              <Index each={visibleRows()}>{(r) => (
                <For each={rowCells(r())}>{(cell) => (
                  <div class="sheet-cell" classList={{ 'is-over': cell.over > widths()[cell.c], 'is-fill': !!cell.st?.bg }}
                    style={cellCss(cell.st, colX()[cell.c], rowY()[r()], widths()[cell.c], heights()[r()])}>
                    <span style={cell.over > widths()[cell.c] ? { width: `${cell.over - 8}px` } : undefined}>{cell.t}</span>
                  </div>
                )}</For>
              )}</Index>
              <For each={visibleMerges()}>{([r0, c0, r1, c1]) => {
                const a = r0 - off(), b = Math.min(r1 - off(), nrows() - 1), e = Math.min(c1, widths().length - 1);
                const st = () => d()!.styles[d()!.cellStyles[r0]?.[c0] ?? 0];
                return (
                  <div class="sheet-cell is-merge" style={cellCss(st(), colX()[c0], rowY()[a], colX()[e + 1] - colX()[c0], rowY()[b + 1] - rowY()[a])}>
                    <span>{d()!.rows[r0]?.[c0] ?? ''}</span>
                  </div>
                );
              }}</For>
            </div>
          </div>
        </Show>
      </div>
      <div class="pv-code-foot sheet-foot">
        <Show when={(d()?.sheets.length ?? 0) > 1} fallback={<span class="pv-code-lang">{isCsv() ? (p.path.toLowerCase().endsWith('.csv') ? 'CSV' : 'TSV') : 'Sheet'}</span>}>
          <div class="sheet-tabs">
            <For each={d()!.sheets}>{(name, i) => (
              <button class="sheet-tab" classList={{ 'is-active': i() === d()!.active }} onClick={() => pickSheet(i())}>{name}</button>
            )}</For>
          </div>
        </Show>
        <span class="num sheet-count">{footer()}</span>
        <Show when={d()?.truncated}><span class="pv-code-trunc">Showing the first {fmtCount(rows().length)}</span></Show>
      </div>
    </div>
  );
}
