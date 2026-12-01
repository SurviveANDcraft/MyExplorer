//! Picture effects: colour adjustment, vignette, sharpening and the blur / pixelate / solid
//! redaction boxes. The preview runs them on the GPU inside mpv as one user shader whose
//! parameters are updated at runtime (no filter rebuild, no decoder restart, ~0.3 ms per
//! change), so sliders and box drags stay smooth even while the video plays. The export uses
//! FFmpeg filters with the same maths: the colour part is the very same function below, baked
//! into a 3D LUT (`write_cube`), and the spatial parts follow FFmpeg's own formulas (vignette,
//! unsharp 5×5, pixelize, crop-then-blur) so the two can't drift apart.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::LazyLock;

use parking_lot::Mutex;
use serde::Deserialize;

use crate::error::AppResult;
use crate::util::data_dir;

/// Colour adjustment, every value in -1..=1 (0 = unchanged). Exposure is ±2 stops.
#[derive(Deserialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(default)]
pub struct Grade {
    pub exposure: f64,
    pub contrast: f64,
    pub saturation: f64,
    pub vibrance: f64,
    pub temperature: f64,
    pub tint: f64,
    pub highlights: f64,
    pub shadows: f64,
}

impl Grade {
    pub fn is_identity(&self) -> bool {
        *self == Grade::default()
    }
}

const LW: [f64; 3] = [0.2126, 0.7152, 0.0722];
fn luma(c: [f64; 3]) -> f64 {
    c[0] * LW[0] + c[1] * LW[1] + c[2] * LW[2]
}

/// One gamma-encoded RGB colour (0..1) through the adjustment. Mirrors `grade()` in SHADER.
pub fn apply(g: &Grade, mut c: [f64; 3]) -> [f64; 3] {
    if g.exposure != 0.0 || g.temperature != 0.0 || g.tint != 0.0 {
        let gain = [(0.25 * g.temperature).exp(), (-0.2 * g.tint).exp(), (-0.25 * g.temperature).exp()];
        let n = luma(gain);
        let e = (2.0 * g.exposure).exp2();
        for i in 0..3 {
            let l = c[i].max(0.0).powf(2.2) * gain[i] / n * e;
            c[i] = l.max(0.0).powf(1.0 / 2.2);
        }
    }
    for v in &mut c {
        *v = v.clamp(0.0, 1.0);
        if g.contrast > 0.0 {
            *v += (*v * *v * (3.0 - 2.0 * *v) - *v) * g.contrast;
        } else if g.contrast < 0.0 {
            *v += (0.5 + (*v - 0.5) * 0.5 - *v) * -g.contrast;
        }
    }
    let l = luma(c);
    let d = g.shadows * l * (1.0 - l) * (1.0 - l) + g.highlights * l * l * (1.0 - l);
    for v in &mut c {
        *v = (*v + d).clamp(0.0, 1.0);
    }
    let l = luma(c);
    let (mx, mn) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]));
    let s = mx - mn;
    let k = 1.0 + g.saturation + g.vibrance * (1.0 - s) * (1.0 - s);
    for v in &mut c {
        *v = (l + (*v - l) * k).clamp(0.0, 1.0);
    }
    c
}

/// The adjustment as a 33³ .cube LUT (what FFmpeg's lut3d reads).
pub fn write_cube(g: &Grade, path: &std::path::Path) -> AppResult<()> {
    const N: usize = 33;
    let mut s = String::with_capacity(N * N * N * 28 + 32);
    s.push_str("LUT_3D_SIZE 33\n");
    for b in 0..N {
        for gi in 0..N {
            for r in 0..N {
                let f = |i: usize| i as f64 / (N - 1) as f64;
                let o = apply(g, [f(r), f(gi), f(b)]);
                let _ = writeln!(s, "{:.6} {:.6} {:.6}", o[0], o[1], o[2]);
            }
        }
    }
    std::fs::write(path, s)?;
    Ok(())
}

/// FFmpeg vignette angle for a 0..1 strength (also the shader's).
pub fn vignette_angle(v: f64) -> f64 {
    v.clamp(0.0, 1.0) * 1.15
}
/// FFmpeg unsharp luma amount for a 0..1 strength (also the shader's).
pub fn sharpen_amount(v: f64) -> f64 {
    v.clamp(0.0, 1.0) * 1.2
}

/// Shape of a redaction box's edge, in its own pixels: how far `(x, y)` lies inside, scaled by
/// the feather (0 = hard edge). Same formula as `mask()` in SHADER.
pub fn mask_at(x: f64, y: f64, w: f64, h: f64, feather: f64, ellipse: bool) -> f64 {
    let (hx, hy) = (w / 2.0, h / 2.0);
    let (px, py) = (x - hx, y - hy);
    let d = if ellipse {
        (1.0 - ((px / hx.max(1e-3)).powi(2) + (py / hy.max(1e-3)).powi(2)).sqrt()) * hx.min(hy)
    } else {
        (hx - px.abs()).min(hy - py.abs())
    };
    if d <= 0.0 {
        0.0
    } else if feather < 0.5 {
        1.0
    } else {
        (d / feather).clamp(0.0, 1.0)
    }
}

// ── Preview (mpv) ───────────────────────────────────────────────────────────

const SLOTS: usize = 8;
/// Per-box values, in this order: x0 y0 x1 y1 (picture px), type (0 blur, 1 pixelate, 2 solid),
/// amount (blur sigma / block size, picture px), feather (px), ellipse (0/1), r g b (0..1).
const FIELDS: [&str; 11] = ["x0", "y0", "x1", "y1", "t", "a", "f", "e", "r", "g", "b"];

fn shader() -> String {
    let mut s = String::new();
    let mut param = |name: &str, v: f64| {
        let _ = write!(s, "//!PARAM {name}\n//!TYPE DYNAMIC float\n{v:.1}\n\n");
    };
    for p in ["mxrot", "mxcx", "mxcy", "mxgon", "mxex", "mxct", "mxsa", "mxvi", "mxte", "mxti", "mxhi", "mxsh", "mxsp", "mxvg", "mxvx", "mxvy", "mxvw", "mxvh", "mxbon"] {
        param(p, 0.0);
    }
    param("mxsw", 1.0);
    param("mxsh2", 1.0);
    for i in 0..SLOTS {
        param(&format!("mxb{i}"), 0.0);
        for f in FIELDS {
            param(&format!("mxb{i}{f}"), 0.0);
        }
    }
    let common = r#"
#define LW vec3(0.2126, 0.7152, 0.0722)
// Texel position (px within MAIN) -> picture px (storage frame, uncropped, then rotated).
vec2 pic(vec2 t) {
    vec2 s = t + vec2(mxcx, mxcy);
    if (mxrot < 0.5) return s;
    if (mxrot < 1.5) return vec2(mxsh2 - s.y, s.x);
    if (mxrot < 2.5) return vec2(mxsw - s.x, mxsh2 - s.y);
    return vec2(s.y, mxsw - s.x);
}
// Picture px -> MAIN texture coordinates.
vec2 tc(vec2 p) {
    vec2 s;
    if (mxrot < 0.5) s = p;
    else if (mxrot < 1.5) s = vec2(p.y, mxsh2 - p.x);
    else if (mxrot < 2.5) s = vec2(mxsw - p.x, mxsh2 - p.y);
    else s = vec2(mxsw - p.y, p.x);
    return (s - vec2(mxcx, mxcy)) / HOOKED_size;
}
float mask(vec2 p, vec4 r, float f, float e) {
    vec2 c = (r.xy + r.zw) * 0.5, h = (r.zw - r.xy) * 0.5;
    vec2 q = p - c;
    float d;
    if (e > 0.5) d = (1.0 - length(q / max(h, vec2(1e-3)))) * min(h.x, h.y);
    else { vec2 a = h - abs(q); d = min(a.x, a.y); }
    if (d <= 0.0) return 0.0;
    return f < 0.5 ? 1.0 : clamp(d / f, 0.0, 1.0);
}
"#;
    // Pass 1: colour, vignette, sharpen.
    s.push_str("//!HOOK MAIN\n//!BIND HOOKED\n//!DESC MyExplorer colour\n");
    s.push_str(common);
    s.push_str(
        r#"
vec3 grade(vec3 c) {
    if (mxex != 0.0 || mxte != 0.0 || mxti != 0.0) {
        vec3 g = vec3(exp(0.25 * mxte), exp(-0.2 * mxti), exp(-0.25 * mxte));
        g /= dot(g, LW);
        c = pow(pow(max(c, 0.0), vec3(2.2)) * g * exp2(2.0 * mxex), vec3(1.0 / 2.2));
    }
    c = clamp(c, 0.0, 1.0);
    if (mxct > 0.0) c += (c * c * (3.0 - 2.0 * c) - c) * mxct;
    else if (mxct < 0.0) c += (0.5 + (c - 0.5) * 0.5 - c) * -mxct;
    float l = dot(c, LW);
    float d = mxsh * l * (1.0 - l) * (1.0 - l) + mxhi * l * l * (1.0 - l);
    c = clamp(c + d, 0.0, 1.0);
    l = dot(c, LW);
    float s = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    float k = 1.0 + mxsa + mxvi * (1.0 - s) * (1.0 - s);
    return clamp(l + (c - l) * k, 0.0, 1.0);
}
vec4 hook() {
    vec4 c0 = HOOKED_texOff(0);
    if (mxgon < 0.5) return c0;
    vec3 g = grade(c0.rgb);
    float f = 1.0;
    if (mxvg > 0.0) {
        vec2 p = pic(HOOKED_pos * HOOKED_size);
        vec2 hw = vec2(mxvw, mxvh) * 0.5;
        float dn = length(p - (vec2(mxvx, mxvy) + hw)) / max(length(hw), 1.0);
        float cs = cos(mxvg * dn);
        f = dn > 1.0 ? 0.0 : cs * cs * cs * cs;
        g *= f;
    }
    if (mxsp > 0.0) {
        float sum = 0.0;
        for (int j = -2; j <= 2; j++)
            for (int i = -2; i <= 2; i++)
                sum += dot(HOOKED_texOff(vec2(float(i), float(j))).rgb, LW);
        g = clamp(g + mxsp * f * (dot(c0.rgb, LW) - sum / 25.0), 0.0, 1.0);
    }
    return vec4(g, c0.a);
}

"#,
    );
    // Region lookups, topmost (last) box first.
    let find = |blur_only: bool| {
        let mut f = String::new();
        for i in (0..SLOTS).rev() {
            let cond = if blur_only { format!(" && mxb{i}t < 0.5") } else { String::new() };
            let _ = writeln!(
                f,
                "    if (n < 0 && mxb{i} > 0.5{cond} && p.x >= mxb{i}x0 && p.x < mxb{i}x1 && p.y >= mxb{i}y0 && p.y < mxb{i}y1) {{ n = {i}; r = vec4(mxb{i}x0, mxb{i}y0, mxb{i}x1, mxb{i}y1); t = mxb{i}t; a = mxb{i}a; fe = mxb{i}f; el = mxb{i}e; col = vec3(mxb{i}r, mxb{i}g, mxb{i}b); }}"
            );
        }
        f
    };
    let head = "    int n = -1; vec4 r = vec4(0.0); float t = 0.0, a = 0.0, fe = 0.0, el = 0.0; vec3 col = vec3(0.0);\n";
    // Pass 2: horizontal Gaussian inside blur boxes (crop-then-blur: samples stay in the box).
    s.push_str("//!HOOK MAIN\n//!BIND HOOKED\n//!SAVE MXBLURH\n//!DESC MyExplorer blur 1/2\n");
    s.push_str(common);
    s.push_str("vec4 hook() {\n    vec4 c0 = HOOKED_texOff(0);\n    if (mxbon < 0.5) return c0;\n    vec2 p = pic(HOOKED_pos * HOOKED_size);\n");
    s.push_str(head);
    s.push_str(&find(true));
    s.push_str(
        r#"    if (n < 0) return c0;
    float sg = max(a, 0.5), st = max(1.0, 3.0 * sg / 24.0);
    vec4 acc = vec4(0.0); float ws = 0.0;
    for (int i = -24; i <= 24; i++) {
        float dx = float(i) * st, w = exp(-0.5 * dx * dx / (sg * sg));
        acc += w * HOOKED_tex(tc(vec2(clamp(p.x + dx, r.x + 0.5, r.z - 0.5), p.y)));
        ws += w;
    }
    return acc / ws;
}

"#,
    );
    // Pass 3: vertical Gaussian / pixelate / solid, blended through the box's edge mask.
    s.push_str("//!HOOK MAIN\n//!BIND HOOKED\n//!BIND MXBLURH\n//!DESC MyExplorer blur 2/2\n");
    s.push_str(common);
    s.push_str("vec4 hook() {\n    vec4 c0 = HOOKED_texOff(0);\n    if (mxbon < 0.5) return c0;\n    vec2 p = pic(HOOKED_pos * HOOKED_size);\n");
    s.push_str(head);
    s.push_str(&find(false));
    s.push_str(
        r#"    if (n < 0) return c0;
    float m = mask(p, r, fe, el);
    if (m <= 0.0) return c0;
    vec3 v;
    if (t < 0.5) {
        float sg = max(a, 0.5), st = max(1.0, 3.0 * sg / 24.0);
        vec4 acc = vec4(0.0); float ws = 0.0;
        for (int i = -24; i <= 24; i++) {
            float dy = float(i) * st, w = exp(-0.5 * dy * dy / (sg * sg));
            acc += w * MXBLURH_tex(tc(vec2(p.x, clamp(p.y + dy, r.y + 0.5, r.w - 0.5))));
            ws += w;
        }
        v = acc.rgb / ws;
    } else if (t < 1.5) {
        float b = max(a, 1.0);
        vec2 b0 = r.xy + floor((p - r.xy) / b) * b;
        vec2 b1 = min(b0 + vec2(b), r.zw);
        vec3 acc = vec3(0.0);
        for (int j = 0; j < 8; j++)
            for (int i = 0; i < 8; i++)
                acc += HOOKED_tex(tc(b0 + (vec2(float(i), float(j)) + 0.5) / 8.0 * (b1 - b0))).rgb;
        v = acc / 64.0;
    } else {
        v = col;
    }
    return vec4(mix(c0.rgb, v, m), c0.a);
}
"#,
    );
    s
}

/// The shader file (written once per run).
pub fn shader_path() -> AppResult<PathBuf> {
    static PATH: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(|| Mutex::new(None));
    let mut g = PATH.lock();
    if let Some(p) = g.as_ref() {
        return Ok(p.clone());
    }
    let dir = data_dir().join("vedit");
    std::fs::create_dir_all(&dir)?;
    let p = dir.join("fx.glsl");
    std::fs::write(&p, shader())?;
    *g = Some(p.clone());
    Ok(p)
}

/// What the page sends: the whole effect state (cheap; only changes reach mpv).
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FxSpec {
    pub grade: Grade,
    /// 0..1
    pub vignette: f64,
    pub sharpen: f64,
    /// Output rect (the crop) in picture px, for the vignette.
    pub view: [f64; 4],
    /// Total clockwise quarter turns (container + user).
    pub rot: u32,
    /// Decoded frame size, and where mpv's crop starts in it.
    pub sw: f64,
    pub sh: f64,
    pub cx: f64,
    pub cy: f64,
    pub boxes: Vec<FxBox>,
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FxBox {
    pub start: f64,
    pub end: f64,
    /// See FIELDS.
    pub v: [f64; 11],
}

#[derive(Default)]
struct State {
    spec: FxSpec,
    last: String,
    /// Source time of the frame the next render shows (see `on_time`), once the player said.
    t: Option<f64>,
}
static STATE: LazyLock<Mutex<HashMap<u32, State>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn opts(s: &FxSpec, pos: f64) -> String {
    let mut o = String::with_capacity(1024);
    let mut kv = |k: &str, v: f64| {
        if !o.is_empty() {
            o.push(',');
        }
        let _ = write!(o, "{k}={v}");
    };
    let g = &s.grade;
    let gon = !g.is_identity() || s.vignette > 0.0 || s.sharpen > 0.0;
    kv("mxrot", (s.rot % 4) as f64);
    kv("mxsw", s.sw.max(1.0));
    kv("mxsh2", s.sh.max(1.0));
    kv("mxcx", s.cx);
    kv("mxcy", s.cy);
    kv("mxgon", gon as u8 as f64);
    for (k, v) in [("mxex", g.exposure), ("mxct", g.contrast), ("mxsa", g.saturation), ("mxvi", g.vibrance), ("mxte", g.temperature), ("mxti", g.tint), ("mxhi", g.highlights), ("mxsh", g.shadows)] {
        kv(k, v);
    }
    kv("mxsp", sharpen_amount(s.sharpen));
    kv("mxvg", vignette_angle(s.vignette));
    for (k, v) in ["mxvx", "mxvy", "mxvw", "mxvh"].iter().zip(s.view) {
        kv(k, v);
    }
    // Only inside its time range, selected or not (a selected box outside it is drawn by the
    // editing layer as an outline, never as a redaction that isn't in the picture).
    let on: Vec<&FxBox> = s.boxes.iter().filter(|b| pos >= b.start - 1e-4 && pos < b.end - 1e-4).collect();
    // Only the topmost SLOTS boxes fit; later ones are drawn above earlier ones.
    let on = &on[on.len().saturating_sub(SLOTS)..];
    kv("mxbon", !on.is_empty() as u8 as f64);
    for i in 0..SLOTS {
        match on.get(i) {
            Some(b) => {
                kv(&format!("mxb{i}"), 1.0);
                for (f, v) in FIELDS.iter().zip(b.v) {
                    kv(&format!("mxb{i}{f}"), v);
                }
            }
            None => kv(&format!("mxb{i}"), 0.0),
        }
    }
    o
}

fn push(id: u32, pos: Option<f64>) {
    // Page updates and playback ticks come from different threads: compute and send in one go, so
    // an older state can never land after a newer one.
    static SEND: Mutex<()> = Mutex::new(());
    let _g = SEND.lock();
    let s = {
        let mut st = STATE.lock();
        let Some(e) = st.get_mut(&id) else { return };
        if let Some(t) = pos {
            e.t = Some(t);
        }
        let Some(t) = e.t else { return };
        let s = opts(&e.spec, t);
        if s == e.last {
            return;
        }
        e.last = s.clone();
        s
    };
    let _ = super::player::set_prop(id, "glsl-shader-opts", &s);
}

/// Load the shader into a new player.
pub fn attach(id: u32) -> AppResult<()> {
    let p = shader_path()?;
    STATE.lock().insert(id, State::default());
    super::player::set_prop(id, "glsl-shaders", &p.to_string_lossy())
}

/// New effect parameters from the page. `pos` (the page's playhead) is only used until the
/// player has reported a frame: its own time is exact, the page's may be a frame behind.
pub fn set(id: u32, spec: FxSpec, pos: f64) {
    let known = if let Some(e) = STATE.lock().get_mut(&id) {
        e.spec = spec;
        e.t.is_some()
    } else {
        return;
    };
    push(id, if known { None } else { Some(pos) });
}

/// Every new playback position: boxes come and go with their time ranges. `t` is the source time
/// of the frame mpv renders next (the player looks one frame ahead while playing, see there).
pub fn on_time(id: u32, t: f64) {
    push(id, Some(t));
}

pub fn detach(id: u32) {
    STATE.lock().remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_is_identity() {
        let g = Grade::default();
        for v in [0.0, 0.25, 0.5, 1.0] {
            let o = apply(&g, [v, v * 0.5, 1.0 - v]);
            assert!((o[0] - v).abs() < 1e-9 && (o[1] - v * 0.5).abs() < 1e-9);
        }
    }
    #[test]
    fn shader_has_all_params() {
        let s = shader();
        assert!(s.contains("//!PARAM mxb7b\n"));
        assert_eq!(s.matches("//!HOOK MAIN").count(), 3);
    }
}
