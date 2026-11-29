//! Spreadsheet preview: xlsx (values + cell styles, number formats, column widths, merges),
//! xls/xlsb/ods (values) and delimited text (csv/tsv) as a grid the UI virtualizes.

use std::collections::HashMap;
use std::io::Read;

use calamine::{
    open_workbook_auto, Data, DataRef, FillPattern, FontStyle, FontWeight, HorizontalAlignment, Reader, SheetVisible,
    Sheets, Style, UnderlineStyle, VerticalAlignment,
};
use serde::Serialize;

use crate::error::{AppError, AppResult};

pub const MAX_ROWS: usize = 5000;
pub const MAX_COLS: usize = 256;
const CSV_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Serialize, Default, Clone, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct CellStyle {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub b: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub i: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub u: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub s: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    /// "l" | "c" | "r"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align: Option<&'static str>,
    /// "t" | "c" (default bottom, like Excel)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valign: Option<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub wrap: bool,
    /// Font size in pt ×10 when it differs from the workbook default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SheetData {
    pub sheets: Vec<String>,
    pub active: usize,
    /// Dense rows of display text (trailing empty cells trimmed).
    pub rows: Vec<Vec<String>>,
    /// Style index per cell (parallel to `rows`; empty when the format has no styles).
    pub cell_styles: Vec<Vec<u16>>,
    /// Index 0 is always the default style.
    pub styles: Vec<CellStyle>,
    /// Column widths in Excel character units (missing → default).
    pub col_widths: Vec<f32>,
    pub default_width: f32,
    /// Row heights in px (index = sheet row; missing → default).
    pub row_heights: Vec<f32>,
    pub default_height: f32,
    /// Workbook default font (name, pt).
    pub font: Option<String>,
    pub font_size: f32,
    /// [row0, col0, row1, col1], inclusive.
    pub merges: Vec<[u32; 4]>,
    pub cols: usize,
    pub total_rows: usize,
    pub truncated: bool,
    /// csv/tsv: first row looks like a header.
    pub header: bool,
}

pub fn read(path: &str, sheet: Option<usize>) -> AppResult<SheetData> {
    if crate::fs::attributes(path).is_some_and(crate::util::is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let ext = crate::util::ext_of(crate::util::file_name(path));
    match ext.as_str() {
        "csv" | "tsv" | "tab" => read_delimited(path, if ext == "csv" { None } else { Some(b'\t') }),
        _ => read_workbook(path, sheet.unwrap_or(0)),
    }
}

// ── workbooks ───────────────────────────────────────────────────────────────

fn read_workbook(path: &str, idx: usize) -> AppResult<SheetData> {
    let mut wb = open_workbook_auto(path).map_err(|e| AppError::unsupported(format!("Can't read this workbook: {e}")))?;
    let names: Vec<String> = wb
        .sheets_metadata()
        .iter()
        .filter(|s| s.visible == SheetVisible::Visible)
        .map(|s| s.name.clone())
        .collect();
    let names = if names.is_empty() { wb.sheet_names() } else { names };
    let active = idx.min(names.len().saturating_sub(1));
    let Some(name) = names.get(active).cloned() else {
        return Ok(SheetData { sheets: names, ..Default::default() });
    };
    let mut out = SheetData { sheets: names, active, styles: vec![CellStyle::default()], default_width: 8.43, default_height: 20.0, ..Default::default() };
    if let Sheets::Xlsx(x) = &mut wb {
        out.merges = x
            .merge_cells_by_sheet_name(&name)
            .unwrap_or_default()
            .iter()
            .filter(|d| (d.start.0 as usize) < MAX_ROWS)
            .map(|d| [d.start.0, d.start.1, d.end.0, d.end.1])
            .collect();
        read_xlsx_cells(x, &name, &mut out)?;
        if let Some(g) = xlsx_geometry(path, &name) {
            out.col_widths = g.widths;
            out.default_width = g.default_width;
            out.row_heights = g.heights;
            out.default_height = g.default_height;
        }
    } else {
        let range = wb.worksheet_range(&name).map_err(|e| AppError::unsupported(format!("Can't read this sheet: {e}")))?;
        let (r0, c0) = range.start().unwrap_or((0, 0));
        out.total_rows = r0 as usize + range.height();
        for (ri, row) in range.rows().enumerate() {
            let r = r0 as usize + ri;
            if r >= MAX_ROWS {
                out.truncated = true;
                break;
            }
            for (ci, v) in row.iter().enumerate() {
                let c = c0 as usize + ci;
                if c >= MAX_COLS {
                    break;
                }
                let (text, num) = data_text(v);
                if !text.is_empty() {
                    put(&mut out, r, c, text, if num { 1 } else { 0 });
                }
            }
        }
        if out.styles.len() == 1 {
            out.styles.push(CellStyle { align: Some("r"), ..Default::default() });
        }
    }
    finish(&mut out);
    Ok(out)
}

fn read_xlsx_cells<R: Read + std::io::Seek>(x: &mut calamine::Xlsx<R>, name: &str, out: &mut SheetData) -> AppResult<()> {
    let mut reader = x.worksheet_cells_reader(name).map_err(|e| AppError::unsupported(format!("Can't read this sheet: {e}")))?;
    let dims = reader.dimensions();
    out.total_rows = (dims.end.0 as usize + 1).max(dims.start.0 as usize);
    let palette: Vec<Style> = reader.styles().to_vec();
    let base = palette.first().and_then(|s| s.font.as_ref());
    out.font = base.and_then(|f| f.name.clone());
    out.font_size = base.and_then(|f| f.size).unwrap_or(11.0) as f32;
    let (base_name, base_size) = (out.font.clone(), out.font_size as f64);
    let mut map: HashMap<(usize, bool), u16> = HashMap::new();
    let mut dedupe: HashMap<CellStyle, u16> = HashMap::new();
    dedupe.insert(CellStyle::default(), 0);
    loop {
        let next = reader.next_cell_with_style_id();
        let Ok(Some((cell, sid))) = next else { break };
        let (r, c) = cell.get_position();
        let (r, c) = (r as usize, c as usize);
        if r >= MAX_ROWS {
            out.truncated = true;
            break;
        }
        if c >= MAX_COLS {
            continue;
        }
        let st = palette.get(sid);
        let (text, num) = dataref_text(cell.get_value(), st.and_then(|s| s.number_format.as_ref()).map(|f| f.format_code.as_str()));
        let key = (sid, num);
        let idx = *map.entry(key).or_insert_with(|| {
            let mut cs = convert_style(st, num);
            if let Some(f) = st.and_then(|s| s.font.as_ref()) {
                cs.size = f.size.filter(|&s| (s - base_size).abs() > 0.2).map(|s| (s * 10.0).round().clamp(40.0, 960.0) as u16);
                cs.font = f.name.clone().filter(|n| Some(n) != base_name.as_ref());
            }
            let n = dedupe.len() as u16;
            *dedupe.entry(cs.clone()).or_insert_with(|| {
                out.styles.push(cs);
                n
            })
        });
        // Styled empty cells still matter (fills, borders of tables).
        if !text.is_empty() || idx != 0 {
            put(out, r, c, text, idx);
        }
    }
    Ok(())
}

fn put(out: &mut SheetData, r: usize, c: usize, text: String, style: u16) {
    while out.rows.len() <= r {
        out.rows.push(Vec::new());
        out.cell_styles.push(Vec::new());
    }
    let row = &mut out.rows[r];
    let st = &mut out.cell_styles[r];
    if row.len() <= c {
        row.resize(c + 1, String::new());
        st.resize(c + 1, 0);
    }
    row[c] = text;
    st[c] = style;
}

fn finish(out: &mut SheetData) {
    // Drop trailing rows that carry neither text nor a visible style.
    let visible = |s: u16, out: &SheetData| out.styles.get(s as usize).is_some_and(|st| st.bg.is_some());
    while let Some(last) = out.rows.len().checked_sub(1) {
        let empty = out.rows[last].iter().zip(&out.cell_styles[last]).all(|(t, &s)| t.is_empty() && !visible(s, out));
        if !empty {
            break;
        }
        out.rows.pop();
        out.cell_styles.pop();
    }
    out.cols = out
        .rows
        .iter()
        .zip(&out.cell_styles)
        .map(|(r, s)| {
            r.iter().zip(s).rposition(|(t, &st)| !t.is_empty() || visible(st, out)).map_or(0, |p| p + 1)
        })
        .max()
        .unwrap_or(0);
    if !out.truncated {
        out.total_rows = out.rows.len();
    }
    out.total_rows = out.total_rows.max(out.rows.len());
}

fn hex(c: &calamine::Color) -> Option<String> {
    if c.alpha == 0 && c.red == 0 && c.green == 0 && c.blue == 0 {
        return None;
    }
    Some(format!("#{:02x}{:02x}{:02x}", c.red, c.green, c.blue))
}

fn convert_style(st: Option<&Style>, num: bool) -> CellStyle {
    let mut cs = CellStyle::default();
    if let Some(st) = st {
        if let Some(f) = &st.font {
            cs.b = f.weight == FontWeight::Bold;
            cs.i = f.style == FontStyle::Italic;
            cs.u = f.underline != UnderlineStyle::None;
            cs.s = f.strikethrough;
            // Black is the theme default; let the grid's own text colour show through.
            cs.color = f.color.as_ref().and_then(hex).filter(|c| c != "#000000");
        }
        if let Some(fill) = &st.fill {
            if fill.pattern != FillPattern::None {
                cs.bg = fill.foreground_color.as_ref().or(fill.background_color.as_ref()).and_then(hex).filter(|c| c != "#ffffff");
            }
        }
        if let Some(a) = &st.alignment {
            cs.align = match a.horizontal {
                HorizontalAlignment::Left => Some("l"),
                HorizontalAlignment::Center | HorizontalAlignment::CenterContinuous => Some("c"),
                HorizontalAlignment::Right => Some("r"),
                _ => None,
            };
            cs.wrap = a.wrap_text;
            cs.valign = match a.vertical {
                VerticalAlignment::Top => Some("t"),
                VerticalAlignment::Center | VerticalAlignment::Justify | VerticalAlignment::Distributed => Some("c"),
                _ => None,
            };
        }
    }
    if cs.align.is_none() && num {
        cs.align = Some("r");
    }
    cs
}

struct Geometry {
    widths: Vec<f32>,
    default_width: f32,
    heights: Vec<f32>,
    default_height: f32,
}

const PT_PX: f32 = 96.0 / 72.0;

/// Column widths and row heights from the sheet XML (calamine doesn't expose them).
fn xlsx_geometry(path: &str, sheet: &str) -> Option<Geometry> {
    let f = std::fs::File::open(path).ok()?;
    let mut zip = zip::ZipArchive::new(std::io::BufReader::new(f)).ok()?;
    let mut read = |name: &str, cap: usize| -> Option<String> {
        let e = zip.by_name(name).ok()?;
        let mut s = String::new();
        e.take(cap as u64).read_to_string(&mut s).ok()?;
        Some(s)
    };
    let wbx = read("xl/workbook.xml", 4 << 20)?;
    let rels = read("xl/_rels/workbook.xml.rels", 4 << 20)?;
    let esc = xml_escape(sheet);
    let rid = tags(&wbx, "sheet").find(|t| attr(t, "name").as_deref() == Some(esc.as_str())).and_then(|t| attr(&t, "r:id"))?;
    let target = tags(&rels, "Relationship").find(|t| attr(t, "Id").as_deref() == Some(rid.as_str())).and_then(|t| attr(&t, "Target"))?;
    let target = target.trim_start_matches('/');
    let part = if target.starts_with("xl/") { target.to_string() } else { format!("xl/{target}") };
    let xml = {
        let e = zip.by_name(&part).ok()?;
        let mut buf = Vec::new();
        e.take(48 << 20).read_to_end(&mut buf).ok()?;
        String::from_utf8_lossy(&buf).into_owned()
    };
    let (head, body) = xml.split_once("<sheetData").unwrap_or((&xml, ""));
    let default = tags(head, "sheetFormatPr")
        .next()
        .and_then(|t| attr(&t, "defaultColWidth").or_else(|| attr(&t, "baseColWidth").map(|b| (b.parse::<f32>().unwrap_or(8.0) + 0.71).to_string())))
        .and_then(|v| v.parse().ok())
        .unwrap_or(8.43);
    let mut widths: Vec<f32> = Vec::new();
    for t in tags(head, "col") {
        let (Some(min), Some(max)) = (attr(&t, "min").and_then(|v| v.parse::<usize>().ok()), attr(&t, "max").and_then(|v| v.parse::<usize>().ok())) else {
            continue;
        };
        let hidden = attr(&t, "hidden").is_some_and(|v| v == "1" || v == "true");
        let w = if hidden { 0.0 } else { attr(&t, "width").and_then(|v| v.parse().ok()).unwrap_or(default) };
        let max = max.min(MAX_COLS);
        if widths.len() < max {
            widths.resize(max, -1.0);
        }
        for c in min.max(1)..=max {
            widths[c - 1] = w;
        }
    }
    let widths = widths.into_iter().map(|w| if w < 0.0 { default } else { w }).collect();
    let default_height = tags(head, "sheetFormatPr")
        .next()
        .and_then(|t| attr(&t, "defaultRowHeight"))
        .and_then(|v| v.parse::<f32>().ok())
        .map_or(20.0, |pt| (pt * PT_PX).round());
    let mut heights: Vec<f32> = Vec::new();
    let mut next = 1usize;
    for t in tags(body, "row") {
        let r = attr(&t, "r").and_then(|v| v.parse::<usize>().ok()).unwrap_or(next);
        next = r + 1;
        if r > MAX_ROWS {
            break;
        }
        let hidden = attr(&t, "hidden").is_some_and(|v| v == "1" || v == "true");
        let ht = attr(&t, "ht").and_then(|v| v.parse::<f32>().ok());
        if hidden || ht.is_some() {
            if heights.len() < r {
                heights.resize(r, default_height);
            }
            heights[r - 1] = if hidden { 0.0 } else { ht.map_or(default_height, |pt| (pt * PT_PX).round()) };
        }
    }
    Some(Geometry { widths, default_width: default, heights, default_height })
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// Start tags `<name …>` / `<x:name …>` in `xml` (attribute text only).
fn tags<'a>(xml: &'a str, name: &'a str) -> impl Iterator<Item = String> + 'a {
    xml.split('<').skip(1).filter_map(move |chunk| {
        let end = chunk.find('>')?;
        let t = &chunk[..end];
        let tag = t.split(|c: char| c.is_whitespace() || c == '/').next()?;
        let local = tag.rsplit(':').next()?;
        (local == name).then(|| t.to_string())
    })
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let mut rest = tag;
    while let Some(i) = rest.find(name) {
        let before = rest[..i].chars().last();
        let after = &rest[i + name.len()..];
        if before.is_some_and(|c| c.is_whitespace()) {
            if let Some(v) = after.strip_prefix("=\"") {
                return v.find('"').map(|e| v[..e].to_string());
            }
            if let Some(v) = after.strip_prefix("='") {
                return v.find('\'').map(|e| v[..e].to_string());
            }
        }
        rest = after;
    }
    None
}

// ── values → display text ───────────────────────────────────────────────────

fn data_text(v: &Data) -> (String, bool) {
    match v {
        Data::Int(i) => (i.to_string(), true),
        Data::Float(f) => (general(*f), true),
        Data::String(s) => (s.clone(), false),
        Data::Bool(b) => ((if *b { "TRUE" } else { "FALSE" }).into(), false),
        Data::DateTime(d) => (fmt_date(d.as_f64(), if d.is_duration() { "[h]:mm:ss" } else { "" }), true),
        Data::DateTimeIso(s) | Data::DurationIso(s) => (s.replace('T', " "), true),
        Data::Error(e) => (e.to_string(), false),
        Data::Empty => (String::new(), false),
    }
}

fn dataref_text(v: &DataRef, fmt: Option<&str>) -> (String, bool) {
    match v {
        DataRef::Int(i) => (fmt_num(*i as f64, fmt.unwrap_or("General")), true),
        DataRef::Float(f) => (fmt_num(*f, fmt.unwrap_or("General")), true),
        DataRef::String(s) => (s.clone(), false),
        DataRef::SharedString(s) => (s.to_string(), false),
        DataRef::Bool(b) => ((if *b { "TRUE" } else { "FALSE" }).into(), false),
        DataRef::DateTime(d) => (fmt_date(d.as_f64(), fmt.unwrap_or("")), true),
        DataRef::DateTimeIso(s) | DataRef::DurationIso(s) => (s.replace('T', " "), true),
        DataRef::Error(e) => (e.to_string(), false),
        _ => (String::new(), false),
    }
}

/// Excel's "General": integers as-is, otherwise up to 10 significant digits.
fn general(v: f64) -> String {
    if !v.is_finite() {
        return "#NUM!".into();
    }
    if v == v.trunc() && v.abs() < 1e15 {
        return format!("{}", v as i64);
    }
    let a = v.abs();
    if !(1e-9..1e15).contains(&a) {
        return format!("{v:.5E}").replace("E", "E+").replace("E+-", "E-");
    }
    let digits = 10 - (a.log10().floor() as i32 + 1).max(0);
    let s = format!("{:.*}", digits.clamp(0, 10) as usize, v);
    let s = if s.contains('.') { s.trim_end_matches('0').trim_end_matches('.').to_string() } else { s };
    s
}

fn split_sections(code: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let (mut q, mut esc) = (false, false);
    for ch in code.chars() {
        if esc {
            esc = false;
        } else if ch == '\\' {
            esc = true;
        } else if ch == '"' {
            q = !q;
        } else if ch == ';' && !q {
            out.push(String::new());
            continue;
        }
        out.last_mut().map(|s| s.push(ch));
    }
    out
}

/// A practical subset of Excel number formats: sections, literals, currency tags,
/// thousands separators, decimals, percent, scientific. Unknowns fall back to General.
fn fmt_num(v: f64, code: &str) -> String {
    if code.eq_ignore_ascii_case("general") || code.is_empty() || code == "@" {
        return general(v);
    }
    let secs = split_sections(code);
    let (sec, neg_explicit) = if v < 0.0 && secs.len() > 1 && !secs[1].is_empty() {
        (secs[1].as_str(), true)
    } else if v == 0.0 && secs.len() > 2 && !secs[2].is_empty() {
        (secs[2].as_str(), false)
    } else {
        (secs[0].as_str(), false)
    };
    if sec.eq_ignore_ascii_case("general") {
        return general(v);
    }
    let mut val = if neg_explicit { v.abs() } else { v };
    // Tokenize into literal text and the numeric placeholder run.
    let mut pre = String::new();
    let mut post = String::new();
    let mut pat = String::new();
    let mut in_pat_done = false;
    let chars: Vec<char> = sec.chars().collect();
    let mut i = 0;
    let push = |s: &str, pat: &String, pre: &mut String, post: &mut String| {
        if pat.is_empty() { pre.push_str(s) } else { post.push_str(s) }
    };
    while i < chars.len() {
        let c = chars[i];
        match c {
            '"' => {
                let mut lit = String::new();
                i += 1;
                while i < chars.len() && chars[i] != '"' {
                    lit.push(chars[i]);
                    i += 1;
                }
                push(&lit, &pat, &mut pre, &mut post);
            }
            '\\' => {
                if let Some(&n) = chars.get(i + 1) {
                    push(&n.to_string(), &pat, &mut pre, &mut post);
                }
                i += 1;
            }
            '_' => {
                push(" ", &pat, &mut pre, &mut post);
                i += 1;
            }
            '*' => i += 1,
            '[' => {
                let mut tag = String::new();
                i += 1;
                while i < chars.len() && chars[i] != ']' {
                    tag.push(chars[i]);
                    i += 1;
                }
                if let Some(cur) = tag.strip_prefix('$') {
                    let sym = cur.split('-').next().unwrap_or("");
                    push(sym, &pat, &mut pre, &mut post);
                }
            }
            '0' | '#' | '?' | '.' | ',' if !in_pat_done => pat.push(c),
            'E' | 'e' if !pat.is_empty() && !in_pat_done && matches!(chars.get(i + 1), Some('+') | Some('-')) => {
                pat.push('E');
                i += 1;
                while i + 1 < chars.len() && matches!(chars[i + 1], '0' | '#') {
                    i += 1;
                    pat.push('0');
                }
            }
            '%' => {
                val *= 100.0;
                push("%", &pat, &mut pre, &mut post);
                if !pat.is_empty() {
                    in_pat_done = true;
                }
            }
            '/' => return general(v),
            _ => {
                if !pat.is_empty() {
                    in_pat_done = true;
                }
                push(&c.to_string(), &pat, &mut pre, &mut post);
            }
        }
        i += 1;
    }
    if pat.is_empty() || !pat.chars().any(|c| matches!(c, '0' | '#' | '?')) {
        return format!("{pre}{post}");
    }
    let body = if let Some((mant, exp)) = pat.split_once('E') {
        let dec = mant.split_once('.').map_or(0, |(_, d)| d.chars().filter(|c| matches!(c, '0' | '#' | '?')).count());
        let s = format!("{:.*E}", dec, val);
        let (m, e) = s.split_once('E').unwrap_or((&s, "0"));
        let e: i32 = e.parse().unwrap_or(0);
        format!("{m}E{}{:0w$}", if e < 0 { '-' } else { '+' }, e.abs(), w = exp.len().max(2))
    } else {
        // Trailing commas scale by 1000 each.
        let trimmed = pat.trim_end_matches(',');
        for _ in 0..(pat.len() - trimmed.len()) {
            val /= 1000.0;
        }
        let (int_p, dec_p) = trimmed.split_once('.').unwrap_or((trimmed, ""));
        let dec_req = dec_p.chars().filter(|&c| c == '0').count();
        let dec_opt = dec_p.chars().filter(|&c| c == '#' || c == '?').count();
        let thousands = int_p.contains(',');
        let min_int = int_p.chars().filter(|&c| c == '0').count();
        let s = format!("{:.*}", dec_req + dec_opt, val.abs());
        let (ip, dp) = s.split_once('.').unwrap_or((&s, ""));
        let mut dp = dp.to_string();
        while dp.len() > dec_req && dp.ends_with('0') {
            dp.pop();
        }
        let mut ip = ip.trim_start_matches('0').to_string();
        while ip.len() < min_int {
            ip.insert(0, '0');
        }
        if thousands && ip.len() > 3 {
            let b = ip.as_bytes();
            let mut g = String::new();
            for (k, ch) in b.iter().enumerate() {
                if k > 0 && (b.len() - k) % 3 == 0 {
                    g.push(',');
                }
                g.push(*ch as char);
            }
            ip = g;
        }
        let sign = if val < 0.0 && !neg_explicit && (ip.trim_matches(|c| c == '0' || c == ',').len() + dp.trim_matches('0').len() > 0) { "-" } else { "" };
        if dp.is_empty() { format!("{sign}{ip}") } else { format!("{sign}{ip}.{dp}") }
    };
    format!("{pre}{body}{post}")
}

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/// Excel serial → civil date/time (1900 system; serial 60 is Excel's phantom Feb 29 1900).
fn civil(serial: f64) -> (i64, u32, u32, u32, u32, u32, f64, u32) {
    let days = serial.floor() as i64;
    let mut secs = ((serial - serial.floor()) * 86400.0 + 1e-6).floor();
    if secs >= 86400.0 {
        secs = 86399.0;
    }
    let frac = (serial - serial.floor()) * 86400.0 - secs;
    // Days from 1899-12-30, then Howard Hinnant's civil-from-days.
    let z = days - 25569 + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    let wd = (days - 1).rem_euclid(7) as u32; // serial 1 (1900-01-01) was a Sunday in Excel's calendar
    let s = secs as u32;
    (y, m, d, s / 3600, (s / 60) % 60, s % 60, frac, wd)
}

fn fmt_date(serial: f64, code: &str) -> String {
    let secs = split_sections(code);
    let code = secs.first().map(|s| s.as_str()).unwrap_or("");
    let code = if code.trim().is_empty() || code.eq_ignore_ascii_case("general") {
        if serial.fract().abs() < 1e-9 { "yyyy-mm-dd" } else if serial < 1.0 { "hh:mm:ss" } else { "yyyy-mm-dd hh:mm" }
    } else {
        code
    };
    let (y, mo, d, h, mi, s, frac, wd) = civil(serial);
    let chars: Vec<char> = code.chars().collect();
    let lower: Vec<char> = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let ampm = code.to_ascii_uppercase().contains("AM/PM") || code.to_ascii_uppercase().contains("A/P");
    let mut out = String::new();
    let mut i = 0;
    let mut last_was_hour = false;
    let run = |i: usize, ch: char| lower[i..].iter().take_while(|&&c| c == ch).count();
    while i < chars.len() {
        let c = lower[i];
        match c {
            '"' => {
                i += 1;
                while i < chars.len() && chars[i] != '"' {
                    out.push(chars[i]);
                    i += 1;
                }
                i += 1;
            }
            '\\' => {
                if let Some(&n) = chars.get(i + 1) {
                    out.push(n);
                }
                i += 2;
            }
            '[' => {
                let end = chars[i..].iter().position(|&c| c == ']').map_or(chars.len(), |p| i + p);
                let tag: String = lower[i + 1..end].iter().collect();
                if tag.starts_with('h') {
                    out += &((serial * 24.0).floor() as i64).to_string();
                    last_was_hour = true;
                } else if tag.starts_with('m') {
                    out += &((serial * 1440.0).floor() as i64).to_string();
                } else if tag.starts_with('s') {
                    out += &((serial * 86400.0).floor() as i64).to_string();
                }
                i = end + 1;
            }
            'y' => {
                let n = run(i, 'y');
                out += &if n <= 2 { format!("{:02}", y.rem_euclid(100)) } else { y.to_string() };
                i += n;
            }
            'd' => {
                let n = run(i, 'd');
                out += &match n {
                    1 => d.to_string(),
                    2 => format!("{d:02}"),
                    3 => DAYS[wd as usize][..3].to_string(),
                    _ => DAYS[wd as usize].to_string(),
                };
                i += n;
            }
            'h' => {
                let n = run(i, 'h');
                let hh = if ampm { (h + 11) % 12 + 1 } else { h };
                out += &if n >= 2 { format!("{hh:02}") } else { hh.to_string() };
                last_was_hour = true;
                i += n;
            }
            'm' => {
                let n = run(i, 'm');
                let next_s = lower[i + n..].iter().find(|c| c.is_ascii_alphabetic()).is_some_and(|&c| c == 's');
                if (last_was_hour || next_s) && n <= 2 {
                    out += &if n == 2 { format!("{mi:02}") } else { mi.to_string() };
                } else {
                    out += &match n {
                        1 => mo.to_string(),
                        2 => format!("{mo:02}"),
                        3 => MONTHS[(mo - 1) as usize][..3].to_string(),
                        5 => MONTHS[(mo - 1) as usize][..1].to_string(),
                        _ => MONTHS[(mo - 1) as usize].to_string(),
                    };
                }
                last_was_hour = false;
                i += n;
            }
            's' => {
                let n = run(i, 's');
                out += &if n >= 2 { format!("{s:02}") } else { s.to_string() };
                i += n;
                if chars.get(i) == Some(&'.') {
                    let z = lower[i + 1..].iter().take_while(|&&c| c == '0').count();
                    if z > 0 {
                        let f = format!("{:.*}", z, frac);
                        out += f.trim_start_matches('0');
                        i += 1 + z;
                    }
                }
            }
            'a' if lower[i..].starts_with(&['a', 'm', '/', 'p', 'm']) => {
                out += if h < 12 { "AM" } else { "PM" };
                i += 5;
            }
            'a' if lower[i..].starts_with(&['a', '/', 'p']) => {
                out += if h < 12 { "A" } else { "P" };
                i += 3;
            }
            '_' => {
                out.push(' ');
                i += 2;
            }
            '*' => i += 2,
            _ => {
                out.push(chars[i]);
                i += 1;
            }
        }
    }
    out
}

// ── delimited text ──────────────────────────────────────────────────────────

fn decode(bytes: &[u8]) -> String {
    if let Some(b) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(b).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        let le = bytes[0] == 0xFF;
        let u: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        return String::from_utf16_lossy(&u);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        // A cut-off multibyte char at the read limit is fine; anything else is a legacy code page.
        Err(e) if e.error_len().is_none() => String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned(),
        Err(_) => bytes.iter().map(|&b| cp1252(b)).collect(),
    }
}

fn cp1252(b: u8) -> char {
    const HI: [u16; 32] = [
        0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
        0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178,
    ];
    if (0x80..0xA0).contains(&b) {
        char::from_u32(HI[(b - 0x80) as usize] as u32).unwrap_or('?')
    } else {
        b as char
    }
}

/// Pick the delimiter that splits the first lines into the most consistent column count.
fn sniff(text: &str) -> u8 {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).take(30).collect();
    let mut best = (b',', 0usize);
    for d in [b',', b';', b'\t', b'|'] {
        let counts: Vec<usize> = lines.iter().map(|l| count_outside_quotes(l, d)).collect();
        let Some(&first) = counts.first() else { continue };
        if first == 0 {
            continue;
        }
        let same = counts.iter().filter(|&&c| c == first).count();
        let score = same * 100 + first;
        if score > best.1 {
            best = (d, score);
        }
    }
    best.0
}

fn count_outside_quotes(line: &str, d: u8) -> usize {
    let mut q = false;
    line.bytes().filter(|&b| {
        if b == b'"' {
            q = !q;
        }
        !q && b == d
    }).count()
}

fn read_delimited(path: &str, delim: Option<u8>) -> AppResult<SheetData> {
    let f = std::fs::File::open(path)?;
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut bytes = Vec::with_capacity(len.min(CSV_BYTES) as usize);
    f.take(CSV_BYTES).read_to_end(&mut bytes)?;
    let cut = len > CSV_BYTES;
    let text = decode(&bytes);
    let d = delim.unwrap_or_else(|| sniff(&text)) as char;
    let mut out = SheetData { sheets: Vec::new(), default_width: 8.43, default_height: 22.0, ..Default::default() };
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut q = false;
    let mut it = text.chars().peekable();
    let mut more = false;
    while let Some(c) = it.next() {
        if q {
            if c == '"' {
                if it.peek() == Some(&'"') {
                    cell.push('"');
                    it.next();
                } else {
                    q = false;
                }
            } else {
                cell.push(c);
            }
            continue;
        }
        match c {
            '"' if cell.is_empty() => q = true,
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut cell));
                if out.rows.len() >= MAX_ROWS {
                    more = true;
                    break;
                }
                out.rows.push(std::mem::take(&mut row));
            }
            _ if c == d => row.push(std::mem::take(&mut cell)),
            _ => cell.push(c),
        }
    }
    if !more && (!cell.is_empty() || !row.is_empty()) {
        row.push(cell);
        out.rows.push(row);
    }
    for r in &mut out.rows {
        r.truncate(MAX_COLS);
        while r.last().is_some_and(|c| c.is_empty()) {
            r.pop();
        }
    }
    out.truncated = more || cut;
    out.cols = out.rows.iter().map(|r| r.len()).max().unwrap_or(0);
    out.total_rows = if out.truncated {
        // Estimate from bytes per row so the footer can say "~N rows".
        let per = (bytes.len() as f64 / out.rows.len().max(1) as f64).max(1.0);
        ((len as f64 / per) as usize).max(out.rows.len())
    } else {
        out.rows.len()
    };
    // Right-align numeric columns; detect a header row (text over numbers / all distinct labels).
    let is_num = |s: &str| {
        let t = s.trim().trim_start_matches(['$', '€', '£']).trim_end_matches('%').replace(',', "");
        !t.is_empty() && t.parse::<f64>().is_ok()
    };
    out.styles = vec![CellStyle::default(), CellStyle { align: Some("r"), ..Default::default() }];
    out.cell_styles = out.rows.iter().map(|r| r.iter().map(|c| if is_num(c) { 1 } else { 0 }).collect()).collect();
    if let (Some(first), true) = (out.rows.first(), out.rows.len() > 1) {
        let labels = first.iter().all(|c| !c.trim().is_empty() && !is_num(c));
        let mut seen = std::collections::HashSet::new();
        out.header = labels && first.iter().all(|c| seen.insert(c.trim().to_lowercase()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers() {
        assert_eq!(fmt_num(1234.5, "#,##0.00"), "1,234.50");
        assert_eq!(fmt_num(0.256, "0.0%"), "25.6%");
        assert_eq!(fmt_num(-5.0, "#,##0;(#,##0)"), "(5)");
        assert_eq!(fmt_num(1500.0, "[$€-407] #,##0.00"), "€ 1,500.00");
        assert_eq!(fmt_num(12.0, "0.00 \"lei\""), "12.00 lei");
        assert_eq!(fmt_num(-3.5, "0.0"), "-3.5");
        assert_eq!(fmt_num(0.1 + 0.2, "General"), "0.3");
        assert_eq!(fmt_num(7.0, "000"), "007");
        assert_eq!(fmt_num(12345.0, "0.00E+00"), "1.23E+04");
        assert_eq!(general(1.0 / 3.0), "0.3333333333");
    }

    #[test]
    fn dates() {
        assert_eq!(fmt_date(45366.0, "yyyy-mm-dd"), "2024-03-15");
        assert_eq!(fmt_date(45366.75, "d mmm yyyy h:mm AM/PM"), "15 Mar 2024 6:00 PM");
        assert_eq!(fmt_date(45366.0, "dddd"), "Friday");
        assert_eq!(fmt_date(1.5, "[h]:mm"), "36:00");
    }

    #[test]
    #[ignore]
    fn bench() {
        let Ok(paths) = std::env::var("MX_SHEET") else { return };
        for p in paths.split('|') {
            let t = std::time::Instant::now();
            let d = read(p, None).unwrap();
            eprintln!("{p}: {} rows x {} cols, {} styles, {} sheets in {:?} (json {} KB)", d.rows.len(), d.cols, d.styles.len(), d.sheets.len(), t.elapsed(), serde_json::to_vec(&d).unwrap().len() / 1024);
        }
    }
}
