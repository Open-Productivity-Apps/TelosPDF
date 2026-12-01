//! Surgical page-content edits: remove or move ONE painted object, or add an
//! image, without re-serialising anything else on the page.
//!
//! Why this exists: PDFium regenerates a whole content stream as soon as one
//! object in it changes, and its generator only writes DeviceRGB/DeviceGray
//! colours. CMYK, ICC, Separation and pattern fills come back black (Dec 2026:
//! deleting one label on a CMYK bank form turned every shaded cell black).
//!
//! So these edits tokenize the raw stream bytes, number the painting
//! operators in the order PDFium creates page objects, and splice bytes for
//! the one object only. Every other byte of the page stays as it was. The
//! numbering is a model of PDFium's parser, not PDFium itself, so callers must
//! check the result against PDFium's own object list before accepting it.

use std::io::Write as _;

use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};

use crate::DocError;

fn fail(msg: impl Into<String>) -> DocError {
    DocError::ContentEdit(msg.into())
}

// ── Tokenizer ────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
enum Operand {
    Num(f64),
    Name(Vec<u8>),
    /// Literal or hex string, decoded.
    Str(Vec<u8>),
    Array(Vec<Operand>),
    Other,
}

#[derive(Debug)]
struct Op {
    /// Operator keyword. A whole inline image (BI … ID … EI) is one "BI" op.
    name: Vec<u8>,
    operands: Vec<Operand>,
    /// Byte span of each operand.
    spans: Vec<(usize, usize)>,
    /// First byte of the first operand (or of the keyword).
    start: usize,
    /// First byte of the keyword.
    kw: usize,
    /// One past the keyword (or past EI).
    end: usize,
}

impl Op {
    fn is(&self, name: &str) -> bool {
        self.name == name.as_bytes()
    }
    fn num(&self, i: usize) -> Option<f64> {
        match self.operands.get(i) {
            Some(Operand::Num(n)) => Some(*n),
            _ => None,
        }
    }
    fn nums<const N: usize>(&self) -> Option<[f64; N]> {
        if self.operands.len() < N {
            return None;
        }
        let base = self.operands.len() - N;
        let mut out = [0.0; N];
        for (k, slot) in out.iter_mut().enumerate() {
            *slot = self.num(base + k)?;
        }
        Some(out)
    }
}

fn is_ws(b: u8) -> bool {
    matches!(b, b'\0' | b'\t' | b'\n' | b'\x0c' | b'\r' | b' ')
}

fn is_delim(b: u8) -> bool {
    matches!(b, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%')
}

enum Tok {
    Operand(Operand),
    Keyword(Vec<u8>),
    ArrayEnd,
    DictEnd,
    Eof,
}

struct Lexer<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> Lexer<'a> {
    fn skip_space(&mut self) {
        while self.i < self.s.len() {
            let b = self.s[self.i];
            if is_ws(b) {
                self.i += 1;
            } else if b == b'%' {
                while self.i < self.s.len() && !matches!(self.s[self.i], b'\r' | b'\n') {
                    self.i += 1;
                }
            } else {
                break;
            }
        }
    }

    fn regular_run(&mut self) -> &'a [u8] {
        let start = self.i;
        while self.i < self.s.len() && !is_ws(self.s[self.i]) && !is_delim(self.s[self.i]) {
            self.i += 1;
        }
        &self.s[start..self.i]
    }

    fn literal_string(&mut self) -> Vec<u8> {
        // At '('.
        self.i += 1;
        let mut out = Vec::new();
        let mut depth = 1;
        while self.i < self.s.len() {
            let b = self.s[self.i];
            self.i += 1;
            match b {
                b'\\' => {
                    let Some(&e) = self.s.get(self.i) else { break };
                    self.i += 1;
                    match e {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'\r' => {
                            if self.s.get(self.i) == Some(&b'\n') {
                                self.i += 1;
                            }
                        }
                        b'\n' => {}
                        b'0'..=b'7' => {
                            let mut v = (e - b'0') as u32;
                            for _ in 0..2 {
                                match self.s.get(self.i) {
                                    Some(&d @ b'0'..=b'7') => {
                                        v = v * 8 + (d - b'0') as u32;
                                        self.i += 1;
                                    }
                                    _ => break,
                                }
                            }
                            out.push(v as u8);
                        }
                        other => out.push(other),
                    }
                }
                b'(' => {
                    depth += 1;
                    out.push(b);
                }
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                    out.push(b);
                }
                _ => out.push(b),
            }
        }
        out
    }

    fn hex_string(&mut self) -> Vec<u8> {
        // At '<' (not '<<').
        self.i += 1;
        let mut digits = Vec::new();
        while self.i < self.s.len() && self.s[self.i] != b'>' {
            let b = self.s[self.i];
            if let Some(v) = (b as char).to_digit(16) {
                digits.push(v as u8);
            }
            self.i += 1;
        }
        self.i += 1; // '>'
        if digits.len() % 2 == 1 {
            digits.push(0);
        }
        digits.chunks(2).map(|p| p[0] << 4 | p[1]).collect()
    }

    fn name(&mut self) -> Vec<u8> {
        // At '/'.
        self.i += 1;
        let raw = self.regular_run();
        let mut out = Vec::with_capacity(raw.len());
        let mut k = 0;
        while k < raw.len() {
            if raw[k] == b'#' && k + 2 < raw.len() {
                if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&raw[k + 1..k + 3]).unwrap_or("x"), 16) {
                    out.push(v);
                    k += 3;
                    continue;
                }
            }
            out.push(raw[k]);
            k += 1;
        }
        out
    }

    fn next(&mut self) -> Tok {
        self.skip_space();
        let Some(&b) = self.s.get(self.i) else { return Tok::Eof };
        match b {
            b'/' => Tok::Operand(Operand::Name(self.name())),
            b'(' => Tok::Operand(Operand::Str(self.literal_string())),
            b'<' if self.s.get(self.i + 1) == Some(&b'<') => {
                self.i += 2;
                loop {
                    match self.next() {
                        Tok::DictEnd | Tok::Eof => break,
                        _ => {}
                    }
                }
                Tok::Operand(Operand::Other)
            }
            b'<' => Tok::Operand(Operand::Str(self.hex_string())),
            b'>' => {
                self.i += if self.s.get(self.i + 1) == Some(&b'>') { 2 } else { 1 };
                Tok::DictEnd
            }
            b'[' => {
                self.i += 1;
                let mut items = Vec::new();
                loop {
                    match self.next() {
                        Tok::Operand(o) => items.push(o),
                        Tok::Keyword(_) => items.push(Operand::Other),
                        Tok::ArrayEnd | Tok::Eof => break,
                        Tok::DictEnd => {}
                    }
                }
                Tok::Operand(Operand::Array(items))
            }
            b']' => {
                self.i += 1;
                Tok::ArrayEnd
            }
            b'{' | b'}' | b')' => {
                self.i += 1;
                Tok::Operand(Operand::Other)
            }
            b'0'..=b'9' | b'+' | b'-' | b'.' => {
                let run = self.regular_run();
                let n = std::str::from_utf8(run).ok().and_then(|t| t.parse::<f64>().ok());
                Tok::Operand(n.map_or(Operand::Other, Operand::Num))
            }
            _ => {
                let run = self.regular_run();
                if run.is_empty() {
                    self.i += 1;
                    return Tok::Operand(Operand::Other);
                }
                match run {
                    b"true" | b"false" | b"null" => Tok::Operand(Operand::Other),
                    _ => Tok::Keyword(run.to_vec()),
                }
            }
        }
    }
}

/// Byte length of an unfiltered inline image, when the dictionary says
/// enough to compute it.
fn inline_image_len(entries: &[Operand]) -> Option<usize> {
    let get = |short: &[u8], long: &[u8]| -> Option<Operand> {
        entries.chunks(2).find_map(|kv| match kv {
            [Operand::Name(k), v] if k == short || k == long => Some(v.clone()),
            _ => None,
        })
    };
    if get(b"F", b"Filter").is_some() {
        return None;
    }
    let num = |o: Option<Operand>| match o {
        Some(Operand::Num(n)) if n >= 0.0 => Some(n as usize),
        _ => None,
    };
    let w = num(get(b"W", b"Width"))?;
    let h = num(get(b"H", b"Height"))?;
    let mask = matches!(get(b"IM", b"ImageMask"), Some(Operand::Other));
    let bpc = if mask { 1 } else { num(get(b"BPC", b"BitsPerComponent"))? };
    let comps = if mask {
        1
    } else {
        match get(b"CS", b"ColorSpace")? {
            Operand::Name(n) => match n.as_slice() {
                b"G" | b"DeviceGray" | b"I" | b"Indexed" => 1,
                b"RGB" | b"DeviceRGB" => 3,
                b"CMYK" | b"DeviceCMYK" => 4,
                _ => return None,
            },
            Operand::Array(a) => match a.first() {
                Some(Operand::Name(n)) if n == b"I" || n == b"Indexed" => 1,
                _ => return None,
            },
            _ => return None,
        }
    };
    Some(h * (w * comps * bpc).div_ceil(8))
}

fn tokenize(s: &[u8]) -> Vec<Op> {
    let mut lx = Lexer { s, i: 0 };
    let mut ops = Vec::new();
    let mut operands = Vec::new();
    let mut spans = Vec::new();
    loop {
        lx.skip_space();
        let at = lx.i;
        match lx.next() {
            Tok::Eof => break,
            Tok::Operand(o) => {
                operands.push(o);
                spans.push((at, lx.i));
            }
            Tok::ArrayEnd | Tok::DictEnd => {}
            Tok::Keyword(k) if k == b"BI" => {
                // Inline image: key/value pairs up to ID, then raw data, EI.
                let mut entries = Vec::new();
                loop {
                    match lx.next() {
                        Tok::Operand(o) => entries.push(o),
                        Tok::Keyword(k) if k == b"ID" => break,
                        Tok::Eof => break,
                        _ => {}
                    }
                }
                let data = (lx.i + 1).min(s.len());
                let mut end = None;
                if let Some(len) = inline_image_len(&entries) {
                    let mut j = (data + len).min(s.len());
                    while j < s.len() && is_ws(s[j]) {
                        j += 1;
                    }
                    if s[j..].starts_with(b"EI") {
                        end = Some(j + 2);
                    }
                }
                let end = end.unwrap_or_else(|| {
                    let mut j = data;
                    while j + 2 <= s.len() {
                        if s[j..].starts_with(b"EI")
                            && j > 0
                            && is_ws(s[j - 1])
                            && (j + 2 == s.len() || is_ws(s[j + 2]) || is_delim(s[j + 2]))
                        {
                            return j + 2;
                        }
                        j += 1;
                    }
                    s.len()
                });
                lx.i = end;
                let start = spans.first().map_or(at, |sp: &(usize, usize)| sp.0);
                ops.push(Op {
                    name: b"BI".to_vec(),
                    operands: std::mem::take(&mut operands),
                    spans: std::mem::take(&mut spans),
                    start,
                    kw: at,
                    end,
                });
            }
            Tok::Keyword(k) => {
                let start = spans.first().map_or(at, |sp| sp.0);
                ops.push(Op {
                    name: k,
                    operands: std::mem::take(&mut operands),
                    spans: std::mem::take(&mut spans),
                    start,
                    kw: at,
                    end: lx.i,
                });
            }
        }
    }
    ops
}

// ── Matrices (PDF row-vector convention) ─────────────────────────────────

type Mat = [f64; 6];
const IDENTITY: Mat = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// `a × b`: apply `a`, then `b`.
fn mul(a: Mat, b: Mat) -> Mat {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

fn invert(m: Mat) -> Option<Mat> {
    let det = m[0] * m[3] - m[1] * m[2];
    if det.abs() < 1e-12 || !det.is_finite() {
        return None;
    }
    let (a, b, c, d) = (m[3] / det, -m[1] / det, -m[2] / det, m[0] / det);
    Some([a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)])
}

fn fmt_num(v: f64) -> String {
    let mut s = format!("{v:.6}");
    while s.contains('.') && (s.ends_with('0') || s.ends_with('.')) {
        s.pop();
    }
    if s == "-0" || s.is_empty() {
        s = "0".into();
    }
    s
}

fn fmt_mat(m: Mat) -> String {
    m.iter().map(|v| fmt_num(*v)).collect::<Vec<_>>().join(" ")
}

// ── Walker: number objects the way PDFium's parser creates them ──────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Text,
    Path,
    Image,
    Form,
    Shading,
}

#[derive(Clone)]
struct GState {
    ctm: Mat,
    line_cap: i64,
    text_mode: i64,
    font: Option<Vec<u8>>,
    font_size: f64,
    char_space: f64,
    word_space: f64,
    leading: f64,
    /// Tz / 100.
    hscale: f64,
}

impl Default for GState {
    fn default() -> Self {
        GState {
            ctm: IDENTITY,
            line_cap: 0,
            text_mode: 0,
            font: None,
            font_size: 0.0,
            char_space: 0.0,
            word_space: 0.0,
            leading: 0.0,
            hscale: 1.0,
        }
    }
}

struct TextCtx {
    in_bt: bool,
    /// Text line matrix the glyphs start from (after the T* of ' and ").
    line: Mat,
    /// Tm equals `line` at the show — no earlier glyphs moved it.
    at_line_start: bool,
    /// A later show in the same BT relies on this one's advance.
    chained: bool,
    gs: GState,
}

struct Painted {
    kind: Kind,
    /// The painting operator.
    op: usize,
    /// First op of the path construction (== `op` for everything else).
    first: usize,
    /// A path that also sets a clip (W/W*).
    clip: bool,
    ctm: Mat,
    text: Option<TextCtx>,
}

struct Walk {
    objects: Vec<Painted>,
    /// Graphics state at every show operator (Tj TJ ' "), by op index.
    shows: std::collections::HashMap<usize, GState>,
    /// Unbalanced `q` left open at the end of the content.
    open_q: usize,
}

fn is_path_construction(name: &[u8]) -> bool {
    matches!(name, b"m" | b"l" | b"c" | b"v" | b"y" | b"re" | b"h")
}

fn is_text_positioning(name: &[u8]) -> bool {
    matches!(name, b"Td" | b"TD" | b"Tm" | b"T*" | b"'" | b"\"")
}

fn walk(ops: &[Op], xobject_kind: &dyn Fn(&[u8]) -> Option<Kind>) -> Walk {
    let mut gs = GState::default();
    let mut stack: Vec<GState> = Vec::new();
    let mut objects = Vec::new();
    let mut shows = std::collections::HashMap::new();

    // Path under construction.
    let mut path_first: Option<usize> = None;
    let mut points = 0usize;
    let mut last_open_move = false;
    let mut closed = false;
    let mut clip = false;

    // Text.
    let mut in_bt = false;
    let mut tlm = IDENTITY;
    let mut shown = false;

    for (k, op) in ops.iter().enumerate() {
        let name = op.name.as_slice();
        match name {
            b"q" => stack.push(gs.clone()),
            b"Q" => {
                if let Some(prev) = stack.pop() {
                    gs = prev;
                }
            }
            b"cm" => {
                if let Some(m) = op.nums::<6>() {
                    gs.ctm = mul(m, gs.ctm);
                }
            }
            b"J" => {
                if let Some(v) = op.num(0) {
                    gs.line_cap = v as i64;
                }
            }
            b"Tf" => {
                if let (Some(Operand::Name(n)), Some(size)) = (op.operands.first(), op.num(1)) {
                    gs.font = Some(n.clone());
                    gs.font_size = size;
                }
            }
            b"Tc" => gs.char_space = op.num(0).unwrap_or(gs.char_space),
            b"Tw" => gs.word_space = op.num(0).unwrap_or(gs.word_space),
            b"Tz" => gs.hscale = op.num(0).map_or(gs.hscale, |v| v / 100.0),
            b"TL" => gs.leading = op.num(0).unwrap_or(gs.leading),
            b"Tr" => gs.text_mode = op.num(0).map_or(gs.text_mode, |v| v as i64),
            b"BT" => {
                in_bt = true;
                tlm = IDENTITY;
                shown = false;
            }
            b"ET" => in_bt = false,
            b"Td" | b"TD" => {
                if let Some([tx, ty]) = op.nums::<2>() {
                    if name == b"TD" {
                        gs.leading = -ty;
                    }
                    tlm = mul([1.0, 0.0, 0.0, 1.0, tx, ty], tlm);
                    shown = false;
                }
            }
            b"Tm" => {
                if let Some(m) = op.nums::<6>() {
                    tlm = m;
                    shown = false;
                }
            }
            b"T*" => {
                tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                shown = false;
            }
            b"Tj" | b"TJ" | b"'" | b"\"" => {
                let n = op.operands.len();
                if name == b"\"" && n >= 3 {
                    if let (Some(aw), Some(ac)) = (op.num(n - 3), op.num(n - 2)) {
                        gs.word_space = aw;
                        gs.char_space = ac;
                    }
                }
                shows.insert(k, gs.clone());
                let at_line_start = if name == b"'" || name == b"\"" {
                    tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                    true
                } else {
                    !shown
                };
                let creates = match op.operands.last() {
                    Some(Operand::Str(s)) => !s.is_empty(),
                    Some(Operand::Array(items)) if name == b"TJ" => {
                        items.iter().any(|o| matches!(o, Operand::Str(_)))
                    }
                    _ => false,
                };
                let moves = match op.operands.last() {
                    Some(Operand::Str(s)) => !s.is_empty(),
                    Some(Operand::Array(items)) => !items.is_empty(),
                    _ => false,
                };
                if creates {
                    objects.push(Painted {
                        kind: Kind::Text,
                        op: k,
                        first: k,
                        clip: false,
                        ctm: gs.ctm,
                        text: Some(TextCtx {
                            in_bt,
                            line: tlm,
                            at_line_start,
                            chained: false,
                            gs: gs.clone(),
                        }),
                    });
                }
                if moves {
                    shown = true;
                } else if name == b"'" || name == b"\"" {
                    shown = false;
                }
            }
            b"m" => {
                path_first.get_or_insert(k);
                if !last_open_move {
                    points += 1;
                }
                last_open_move = true;
            }
            b"l" | b"c" | b"v" | b"y" => {
                path_first.get_or_insert(k);
                points += match name {
                    b"l" => 1,
                    b"c" => 3,
                    _ => 2,
                };
                last_open_move = false;
            }
            b"re" => {
                path_first.get_or_insert(k);
                points += 5;
                last_open_move = false;
            }
            b"h" => {
                if points > 0 {
                    closed = true;
                }
                last_open_move = false;
            }
            b"W" | b"W*" => clip = true,
            b"S" | b"s" | b"f" | b"F" | b"f*" | b"B" | b"B*" | b"b" | b"b*" | b"n" => {
                let closing = matches!(name, b"s" | b"b" | b"b*");
                let creates = name != b"n"
                    && (points > 1 || (points == 1 && (closed || closing) && gs.line_cap == 2));
                if creates {
                    objects.push(Painted {
                        kind: Kind::Path,
                        op: k,
                        first: path_first.unwrap_or(k),
                        clip,
                        ctm: gs.ctm,
                        text: None,
                    });
                }
                path_first = None;
                points = 0;
                last_open_move = false;
                closed = false;
                clip = false;
            }
            b"Do" => {
                if let Some(Operand::Name(n)) = op.operands.last() {
                    if let Some(kind) = xobject_kind(n) {
                        objects.push(Painted { kind, op: k, first: k, clip: false, ctm: gs.ctm, text: None });
                    }
                }
            }
            b"BI" => objects.push(Painted {
                kind: Kind::Image,
                op: k,
                first: k,
                clip: false,
                ctm: gs.ctm,
                text: None,
            }),
            b"sh" => objects.push(Painted {
                kind: Kind::Shading,
                op: k,
                first: k,
                clip: false,
                ctm: gs.ctm,
                text: None,
            }),
            _ => {}
        }
    }

    // A show whose advance a later show in the same BT relies on.
    for obj in objects.iter_mut() {
        let Some(t) = obj.text.as_mut() else { continue };
        for later in &ops[obj.op + 1..] {
            let n = later.name.as_slice();
            if n == b"ET" || n == b"BT" || is_text_positioning(n) {
                break;
            }
            if n == b"Tj" || n == b"TJ" {
                t.chained = true;
                break;
            }
        }
    }

    Walk { objects, shows, open_q: stack.len() }
}

// ── Page plumbing ────────────────────────────────────────────────────────

fn page_id(doc: &Document, page_index: u32) -> Result<ObjectId, DocError> {
    doc.get_pages()
        .get(&(page_index + 1))
        .copied()
        .ok_or(DocError::PageOutOfRange(page_index + 1))
}

fn resolve<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

/// The page's resource dictionary, following /Parent inheritance.
fn page_resources(doc: &Document, page: ObjectId) -> Option<&Dictionary> {
    let mut node = doc.get_dictionary(page).ok()?;
    for _ in 0..32 {
        if let Ok(res) = node.get(b"Resources") {
            return resolve(doc, res)?.as_dict().ok();
        }
        let parent = node.get(b"Parent").ok()?.as_reference().ok()?;
        node = doc.get_dictionary(parent).ok()?;
    }
    None
}

fn xobject_kind(doc: &Document, resources: Option<&Dictionary>, name: &[u8]) -> Option<Kind> {
    let xobjects = resolve(doc, resources?.get(b"XObject").ok()?)?.as_dict().ok()?;
    let stream = resolve(doc, xobjects.get(name).ok()?)?.as_stream().ok()?;
    match stream.dict.get(b"Subtype").ok()?.as_name().ok()? {
        b"Image" => Some(Kind::Image),
        b"Form" => Some(Kind::Form),
        _ => None,
    }
}

fn content_ids(doc: &Document, page: ObjectId) -> Result<Vec<ObjectId>, DocError> {
    let dict = doc.get_dictionary(page)?;
    let Ok(contents) = dict.get(b"Contents") else { return Ok(Vec::new()) };
    match resolve(doc, contents).ok_or_else(|| fail("unreadable page contents"))? {
        Object::Array(items) => items
            .iter()
            .map(|o| o.as_reference().map_err(|_| fail("inline content stream")))
            .collect(),
        Object::Stream(_) => match contents {
            Object::Reference(id) => Ok(vec![*id]),
            _ => Err(fail("inline content stream")),
        },
        _ => Err(fail("unreadable page contents")),
    }
}

/// The page's content streams, decoded and joined.
fn page_content(doc: &Document, page: ObjectId) -> Result<(Vec<ObjectId>, Vec<u8>), DocError> {
    let ids = content_ids(doc, page)?;
    let mut bytes = Vec::new();
    for id in &ids {
        let stream = doc.get_object(*id)?.as_stream()?;
        let data = if stream.dict.get(b"Filter").is_ok() {
            stream
                .decompressed_content()
                .map_err(|e| fail(format!("content stream filter not supported: {e}")))?
        } else {
            stream.content.clone()
        };
        bytes.extend_from_slice(&data);
        bytes.push(b'\n');
    }
    Ok((ids, bytes))
}

fn flate(data: &[u8]) -> Vec<u8> {
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    let _ = enc.write_all(data);
    enc.finish().unwrap_or_default()
}

fn compressed_stream(dict: Dictionary, data: &[u8]) -> Stream {
    let mut dict = dict;
    dict.set("Filter", Object::Name(b"FlateDecode".to_vec()));
    let mut stream = Stream::new(dict, flate(data));
    stream.allows_compression = false;
    stream
}

/// True if anything other than `skip`'s /Contents points at `id`.
fn referenced_elsewhere(doc: &Document, id: ObjectId, skip: ObjectId) -> bool {
    fn refers(obj: &Object, id: ObjectId) -> bool {
        match obj {
            Object::Reference(r) => *r == id,
            Object::Array(a) => a.iter().any(|o| refers(o, id)),
            Object::Dictionary(d) => d.iter().any(|(_, o)| refers(o, id)),
            Object::Stream(s) => s.dict.iter().any(|(_, o)| refers(o, id)),
            _ => false,
        }
    }
    doc.objects.iter().any(|(oid, obj)| {
        if *oid == skip {
            // The page itself: only its other keys count.
            return match obj {
                Object::Dictionary(d) => d.iter().any(|(k, o)| k != b"Contents" && refers(o, id)),
                _ => false,
            };
        }
        refers(obj, id)
    }) || doc.trailer.iter().any(|(_, o)| refers(o, id))
}

/// Replace the page's content with one new stream; drop the old streams
/// nothing else uses.
fn replace_content(doc: &mut Document, page: ObjectId, old: &[ObjectId], bytes: &[u8]) -> Result<(), DocError> {
    let new_id = doc.add_object(compressed_stream(Dictionary::new(), bytes));
    doc.get_dictionary_mut(page)?.set("Contents", Object::Reference(new_id));
    for id in old {
        if !referenced_elsewhere(doc, *id, page) {
            doc.objects.remove(id);
        }
    }
    Ok(())
}

// ── Text advance (for removing one show out of a chained run) ────────────

/// How far a show operator moves the pen, in text space units before
/// horizontal scaling (Tz). A `[-units * 1000 / size] TJ` moves it the same.
fn show_units(doc: &Document, resources: Option<&Dictionary>, op: &Op, gs: &GState) -> Option<f64> {
    let font_name = gs.font.as_ref()?;
    let fonts = resolve(doc, resources?.get(b"Font").ok()?)?.as_dict().ok()?;
    let font = resolve(doc, fonts.get(font_name).ok()?)?.as_dict().ok()?;
    let size = gs.font_size;
    if size.abs() < 1e-9 {
        return None;
    }
    let subtype = font.get(b"Subtype").ok()?.as_name().ok()?;

    // Width (glyph units) per code, and code length.
    enum Metrics<'a> {
        Simple { first: i64, widths: Vec<f64>, missing: f64 },
        Cid { w: &'a [Object], dw: f64 },
    }
    let num = |o: &Object| match o {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    };
    let metrics = if subtype == b"Type0" {
        let enc = font.get(b"Encoding").ok()?.as_name().ok()?;
        if enc != b"Identity-H" {
            return None;
        }
        let desc = resolve(doc, font.get(b"DescendantFonts").ok()?)?.as_array().ok()?;
        let cid = resolve(doc, desc.first()?)?.as_dict().ok()?;
        let dw = cid.get(b"DW").ok().and_then(num).unwrap_or(1000.0);
        let w = match cid.get(b"W").ok() {
            Some(o) => resolve(doc, o)?.as_array().ok()?.as_slice(),
            None => &[],
        };
        Metrics::Cid { w, dw }
    } else if subtype == b"Type3" {
        return None;
    } else {
        let widths = resolve(doc, font.get(b"Widths").ok()?)?.as_array().ok()?;
        let widths = widths.iter().map(|o| resolve(doc, o).and_then(num).unwrap_or(0.0)).collect();
        let first = font.get(b"FirstChar").ok().and_then(num).unwrap_or(0.0) as i64;
        let missing = font
            .get(b"FontDescriptor")
            .ok()
            .and_then(|d| resolve(doc, d))
            .and_then(|d| d.as_dict().ok())
            .and_then(|d| d.get(b"MissingWidth").ok().and_then(num))
            .unwrap_or(0.0);
        Metrics::Simple { first, widths, missing }
    };

    let cid_width = |w: &[Object], dw: f64, cid: i64| -> f64 {
        let mut i = 0;
        while i < w.len() {
            let Some(c0) = resolve(doc, &w[i]).and_then(num) else { break };
            match w.get(i + 1).and_then(|o| resolve(doc, o)) {
                Some(Object::Array(list)) => {
                    let idx = cid - c0 as i64;
                    if idx >= 0 && (idx as usize) < list.len() {
                        return resolve(doc, &list[idx as usize]).and_then(num).unwrap_or(dw);
                    }
                    i += 2;
                }
                Some(o) => {
                    let c1 = num(o).unwrap_or(-1.0) as i64;
                    let width = w.get(i + 2).and_then(|o| resolve(doc, o)).and_then(num).unwrap_or(dw);
                    if cid >= c0 as i64 && cid <= c1 {
                        return width;
                    }
                    i += 3;
                }
                None => break,
            }
        }
        dw
    };

    // Sum in text-space units (before Tz, which cancels out), then convert.
    let string_advance = |s: &[u8]| -> f64 {
        let mut total = 0.0;
        match &metrics {
            Metrics::Simple { first, widths, missing } => {
                for &b in s {
                    let idx = b as i64 - first;
                    let w = if idx >= 0 && (idx as usize) < widths.len() { widths[idx as usize] } else { *missing };
                    total += w / 1000.0 * size + gs.char_space + if b == 32 { gs.word_space } else { 0.0 };
                }
            }
            Metrics::Cid { w, dw } => {
                for pair in s.chunks(2) {
                    let cid = if pair.len() == 2 { (pair[0] as i64) << 8 | pair[1] as i64 } else { pair[0] as i64 };
                    total += cid_width(w, *dw, cid) / 1000.0 * size + gs.char_space;
                }
            }
        }
        total
    };

    let mut text_units = 0.0;
    match op.operands.last()? {
        Operand::Str(s) => text_units += string_advance(s),
        Operand::Array(items) => {
            for item in items {
                match item {
                    Operand::Str(s) => text_units += string_advance(s),
                    Operand::Num(n) => text_units -= n / 1000.0 * size,
                    _ => {}
                }
            }
        }
        _ => return None,
    }
    Some(text_units)
}

// ── Public edits ─────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug)]
pub enum ObjectEdit {
    /// Remove the object; everything else keeps its exact bytes.
    Delete,
    /// Move by (dx, dy) PDF points in page space.
    Translate { dx: f64, dy: f64 },
}

/// Delete or move page object `object_index` (PDFium's numbering) in place.
pub(crate) fn edit_object(
    doc: &mut Document,
    page_index: u32,
    object_index: usize,
    edit: ObjectEdit,
) -> Result<(), DocError> {
    let page = page_id(doc, page_index)?;
    let (old_ids, content) = page_content(doc, page)?;
    let ops = tokenize(&content);
    let resources = page_resources(doc, page);
    let lookup = |n: &[u8]| xobject_kind(doc, resources, n);
    let walked = walk(&ops, &lookup);
    let obj = walked
        .objects
        .get(object_index)
        .ok_or_else(|| fail(format!("object {object_index} not found in page content")))?;
    let op = &ops[obj.op];
    // Numeric operands only — strings must be copied as bytes (fonts use
    // non-UTF-8 codes, e.g. 0xD2 for a curly quote in MacRoman).
    let ascii = |a: usize, b: usize| String::from_utf8_lossy(&content[a..b]).into_owned();
    let bytes = |a: usize, b: usize| content[a..b].to_vec();
    // Pen displacement (text space, after Tz) a show op produces.
    let shift_of = |k: usize| -> Option<f64> {
        let gs = walked.shows.get(&k)?;
        Some(show_units(doc, resources, &ops[k], gs)? * gs.hscale)
    };
    // Displacement from the start of the line to show op `k`: the sum of
    // every show since the last positioning operator in this BT.
    let pen_before = |k: usize| -> Option<f64> {
        let mut total = 0.0;
        for j in (0..k).rev() {
            match ops[j].name.as_slice() {
                b"BT" | b"Td" | b"TD" | b"Tm" | b"T*" => return Some(total),
                b"Tj" | b"TJ" => total += shift_of(j)?,
                b"'" | b"\"" => return Some(total + shift_of(j)?),
                b"ET" => return None,
                _ => {}
            }
        }
        None
    };

    // (start, end, replacement), non-overlapping.
    let mut splices: Vec<(usize, usize, Vec<u8>)> = Vec::new();
    match (edit, obj.kind) {
        (ObjectEdit::Delete, Kind::Path) => {
            // Keep the path (and any clip it sets); just don't paint it.
            splices.push((op.kw, op.end, b"n".to_vec()));
        }
        (ObjectEdit::Delete, Kind::Image | Kind::Form | Kind::Shading) => {
            splices.push((op.start, op.end, b" ".to_vec()));
        }
        (ObjectEdit::Delete, Kind::Text) => {
            let t = obj.text.as_ref().expect("text ctx");
            let keep_pen = if t.chained {
                let units = show_units(doc, resources, op, &t.gs)
                    .filter(|_| t.gs.font_size.abs() > 1e-9)
                    .ok_or_else(|| fail("can't measure this text run's width"))?;
                format!(" [{}] TJ", fmt_num(-units * 1000.0 / t.gs.font_size))
            } else {
                String::new()
            };
            let lead = if op.is("'") {
                "T*".to_string()
            } else if op.is("\"") {
                let n = op.operands.len();
                if n < 3 {
                    return Err(fail("malformed \" operator"));
                }
                format!(
                    "{} Tw {} Tc T*",
                    ascii(op.spans[n - 3].0, op.spans[n - 3].1),
                    ascii(op.spans[n - 2].0, op.spans[n - 2].1)
                )
            } else {
                String::new()
            };
            splices.push((op.start, op.end, format!(" {lead}{keep_pen} ").into_bytes()));
        }
        (ObjectEdit::Translate { dx, dy }, kind) => {
            let inv = invert(obj.ctm).ok_or_else(|| fail("degenerate transform"))?;
            let shift = mul(mul(obj.ctm, [1.0, 0.0, 0.0, 1.0, dx, dy]), inv);
            let push = format!("q {} cm ", fmt_mat(shift)).into_bytes();
            match kind {
                Kind::Path => {
                    if obj.clip {
                        return Err(fail("this shape also clips other content"));
                    }
                    let first = &ops[obj.first];
                    if ops[obj.first..obj.op]
                        .iter()
                        .any(|o| !is_path_construction(&o.name))
                    {
                        return Err(fail("unexpected operator inside a path"));
                    }
                    splices.push((first.start, first.start, push));
                    splices.push((op.end, op.end, b" Q".to_vec()));
                }
                Kind::Image | Kind::Form | Kind::Shading => {
                    if obj.text.is_some() {
                        return Err(fail("object inside a text block"));
                    }
                    splices.push((op.start, op.start, push));
                    splices.push((op.end, op.end, b" Q".to_vec()));
                }
                Kind::Text => {
                    let t = obj.text.as_ref().expect("text ctx");
                    if !t.in_bt || t.gs.text_mode >= 4 {
                        return Err(fail("text that clips other content"));
                    }
                    let joined = || fail("can't measure the text run it is joined to");
                    // Where the glyphs start, and where the pen must be left
                    // for a following show that relies on it.
                    let before = if t.at_line_start { 0.0 } else { pen_before(obj.op).ok_or_else(joined)? };
                    let start = mul([1.0, 0.0, 0.0, 1.0, before, 0.0], t.line);
                    let resume = if t.chained {
                        let after = before + shift_of(obj.op).ok_or_else(joined)?;
                        if t.gs.font_size.abs() < 1e-9 || t.gs.hscale.abs() < 1e-9 {
                            return Err(joined());
                        }
                        format!(" [{}] TJ", fmt_num(-after / t.gs.hscale * 1000.0 / t.gs.font_size))
                    } else {
                        String::new()
                    };
                    let mut rep: Vec<u8> = b" ".to_vec();
                    let show = if op.is("Tj") || op.is("TJ") {
                        bytes(op.start, op.end)
                    } else {
                        let n = op.operands.len();
                        let s = *op.spans.last().ok_or_else(|| fail("malformed text operator"))?;
                        if op.is("\"") && n >= 3 {
                            rep.extend(
                                format!(
                                    "{} Tw {} Tc ",
                                    ascii(op.spans[n - 3].0, op.spans[n - 3].1),
                                    ascii(op.spans[n - 2].0, op.spans[n - 2].1)
                                )
                                .into_bytes(),
                            );
                        }
                        let mut show = bytes(s.0, s.1);
                        show.extend_from_slice(b" Tj");
                        show
                    };
                    let line = fmt_mat(t.line);
                    rep.extend(format!("ET q {} cm BT {} Tm ", fmt_mat(shift), fmt_mat(start)).into_bytes());
                    rep.extend(show);
                    rep.extend(format!(" ET Q BT {line} Tm{resume} ").into_bytes());
                    splices.push((op.start, op.end, rep));
                }
            }
        }
    }

    splices.sort_by_key(|s| std::cmp::Reverse((s.0, s.1)));
    let mut out = content.clone();
    for (a, b, rep) in splices {
        out.splice(a..b, rep);
    }
    replace_content(doc, page, &old_ids, &out)
}

// ── Images ───────────────────────────────────────────────────────────────

/// Width, height and component count from a baseline/progressive JPEG's
/// SOF marker.
fn jpeg_info(bytes: &[u8]) -> Option<(u32, u32, u8, u8)> {
    if !bytes.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let mut i = 2;
    while i + 4 <= bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = bytes[i + 1];
        if marker == 0xFF {
            i += 1;
            continue;
        }
        if matches!(marker, 0xD8 | 0x01 | 0xD0..=0xD7) {
            i += 2;
            continue;
        }
        let len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
        if matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF) {
            let seg = bytes.get(i + 4..i + 4 + 6)?;
            let precision = seg[0];
            let h = u16::from_be_bytes([seg[1], seg[2]]) as u32;
            let w = u16::from_be_bytes([seg[3], seg[4]]) as u32;
            return Some((w, h, seg[5], precision));
        }
        i += 2 + len;
    }
    None
}

/// Build an image XObject (JPEG kept as-is; everything else Flate, with a
/// soft mask when it has transparency). Returns (id, pixel w, pixel h).
fn image_xobject(doc: &mut Document, bytes: &[u8]) -> Result<(ObjectId, u32, u32), DocError> {
    let bad = |e: String| DocError::Image("image".into(), e);
    if let Some((w, h, comps, 8)) = jpeg_info(bytes) {
        if comps == 1 || comps == 3 {
            let dict = dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w as i64,
                "Height" => h as i64,
                "ColorSpace" => if comps == 1 { "DeviceGray" } else { "DeviceRGB" },
                "BitsPerComponent" => 8,
                "Filter" => "DCTDecode",
            };
            let mut stream = Stream::new(dict, bytes.to_vec());
            stream.allows_compression = false;
            return Ok((doc.add_object(stream), w, h));
        }
    }
    let img = image::load_from_memory(bytes).map_err(|e| bad(e.to_string()))?.to_rgba8();
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err(bad("empty image".into()));
    }
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    let mut alpha = Vec::with_capacity((w * h) as usize);
    for p in img.pixels() {
        rgb.extend_from_slice(&p.0[..3]);
        alpha.push(p.0[3]);
    }
    let mut dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Image",
        "Width" => w as i64,
        "Height" => h as i64,
        "ColorSpace" => "DeviceRGB",
        "BitsPerComponent" => 8,
    };
    if alpha.iter().any(|a| *a < 255) {
        let mask = compressed_stream(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w as i64,
                "Height" => h as i64,
                "ColorSpace" => "DeviceGray",
                "BitsPerComponent" => 8,
            },
            &alpha,
        );
        let mask_id = doc.add_object(mask);
        dict.set("SMask", Object::Reference(mask_id));
    }
    Ok((doc.add_object(compressed_stream(dict, &rgb)), w, h))
}

/// Register `xobject` under a fresh name in the page's resources.
fn add_xobject_resource(doc: &mut Document, page: ObjectId, xobject: ObjectId) -> Result<Vec<u8>, DocError> {
    // Give the page its own resource dictionary if it inherits one, so the
    // new entry never leaks onto sibling pages.
    let page_dict = doc.get_dictionary(page)?;
    let res_obj = match page_dict.get(b"Resources") {
        Ok(o) => o.clone(),
        Err(_) => Object::Dictionary(page_resources(doc, page).cloned().unwrap_or_default()),
    };
    let mut res = match &res_obj {
        Object::Reference(id) => doc.get_dictionary(*id)?.clone(),
        Object::Dictionary(d) => d.clone(),
        _ => Dictionary::new(),
    };
    let mut xobjects = match res.get(b"XObject") {
        Ok(Object::Reference(id)) => doc.get_dictionary(*id)?.clone(),
        Ok(Object::Dictionary(d)) => d.clone(),
        _ => Dictionary::new(),
    };
    let mut n = 1;
    let name = loop {
        let candidate = format!("TelosIm{n}").into_bytes();
        if !xobjects.has(&candidate) {
            break candidate;
        }
        n += 1;
    };
    xobjects.set(name.clone(), Object::Reference(xobject));
    res.set("XObject", Object::Dictionary(xobjects));
    // Shared resource dicts stay shared: the page gets a private copy.
    doc.get_dictionary_mut(page)?.set("Resources", Object::Dictionary(res));
    Ok(name)
}

/// Draw an image (PNG/JPEG/… bytes) into the rectangle (x, y, w, h) — PDF
/// points, bottom-left origin — on top of the existing page content, turned
/// `rotation_deg` clockwise (as seen on screen) about the rectangle's centre.
pub(crate) fn insert_image(
    doc: &mut Document,
    page_index: u32,
    rect: (f64, f64, f64, f64),
    bytes: &[u8],
    rotation_deg: f64,
) -> Result<(), DocError> {
    let page = page_id(doc, page_index)?;
    let (old_ids, content) = page_content(doc, page)?;
    let resources = page_resources(doc, page);
    let lookup = |n: &[u8]| xobject_kind(doc, resources, n);
    let open_q = walk(&tokenize(&content), &lookup).open_q;

    let (xobject, _, _) = image_xobject(doc, bytes)?;
    let name = add_xobject_resource(doc, page, xobject)?;
    let (x, y, w, h) = rect;
    // Unit square → w×h box centred on the origin → rotate (PDF angles run
    // counter-clockwise, so negate) → move the centre into place.
    let t = -rotation_deg.to_radians();
    let (sin, cos) = (t.sin(), t.cos());
    let (cx, cy) = (x + w / 2.0, y + h / 2.0);
    let placement = [
        w * cos,
        w * sin,
        -h * sin,
        h * cos,
        cx - w / 2.0 * cos + h / 2.0 * sin,
        cy - w / 2.0 * sin - h / 2.0 * cos,
    ];

    // [q] + existing streams (untouched) + [Q… + the image], so whatever
    // state the page leaves behind (CTM, clip, colours) can't reach it.
    let open = doc.add_object(compressed_stream(Dictionary::new(), b"q\n"));
    let mut tail = "Q\n".repeat(open_q + 1);
    tail.push_str(&format!(
        "q {} cm /{} Do Q\n",
        fmt_mat(placement),
        String::from_utf8_lossy(&name)
    ));
    let close = doc.add_object(compressed_stream(Dictionary::new(), tail.as_bytes()));
    let mut contents = vec![Object::Reference(open)];
    contents.extend(old_ids.iter().map(|id| Object::Reference(*id)));
    contents.push(Object::Reference(close));
    doc.get_dictionary_mut(page)?.set("Contents", Object::Array(contents));
    Ok(())
}

/// Point image object `object_index` at a new image XObject: same place,
/// same size, nothing else on the page touched. Inline images (BI…EI) are
/// refused.
pub(crate) fn replace_image(
    doc: &mut Document,
    page_index: u32,
    object_index: usize,
    bytes: &[u8],
) -> Result<(), DocError> {
    let page = page_id(doc, page_index)?;
    let (old_ids, content) = page_content(doc, page)?;
    let ops = tokenize(&content);
    let resources = page_resources(doc, page);
    let lookup = |n: &[u8]| xobject_kind(doc, resources, n);
    let walked = walk(&ops, &lookup);
    let obj = walked
        .objects
        .get(object_index)
        .ok_or_else(|| fail(format!("object {object_index} not found in page content")))?;
    let op = &ops[obj.op];
    if obj.kind != Kind::Image || !op.is("Do") {
        return Err(fail("only image XObjects can be replaced in place"));
    }
    let span = *op.spans.last().ok_or_else(|| fail("malformed Do"))?;
    let (xobject, _, _) = image_xobject(doc, bytes)?;
    let name = add_xobject_resource(doc, page, xobject)?;
    let mut out = content.clone();
    let mut rep = b"/".to_vec();
    rep.extend_from_slice(&name);
    out.splice(span.0..span.1, rep);
    replace_content(doc, page, &old_ids, &out)
}

/// Pixel size of encoded image bytes (for aspect-ratio placement).
pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if let Some((w, h, _, _)) = jpeg_info(bytes) {
        return Some((w, h));
    }
    image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_objects_like_pdfium() {
        let src = b"q 1 0 0 1 10 10 cm 0 0 m 5 5 l S Q 0.1 0.04 0 0 k 1 1 2 2 re f \
            BT /F1 9 Tf 1 0 0 1 50 50 Tm (A) Tj (B) Tj 0 -10 Td [(C) 5 (D)] TJ ET \
            /Im1 Do 0 0 m n BI /W 2 /H 1 /BPC 8 /CS /G ID \x00EI\n EI Q";
        let ops = tokenize(src);
        let w = walk(&ops, &|_| Some(Kind::Image));
        let kinds: Vec<_> = w.objects.iter().map(|o| o.kind).collect();
        assert_eq!(
            kinds,
            vec![Kind::Path, Kind::Path, Kind::Text, Kind::Text, Kind::Text, Kind::Image, Kind::Image]
        );
        // (A) is followed by (B) without repositioning: chained.
        assert!(w.objects[2].text.as_ref().unwrap().chained);
        assert!(!w.objects[3].text.as_ref().unwrap().chained);
        assert!(w.objects[4].text.as_ref().unwrap().at_line_start);
        // The inline image's binary "EI" inside the data didn't end it early.
        assert!(ops.iter().any(|o| o.is("BI") && src[o.start..o.end].ends_with(b"EI")));
        assert_eq!(ops.last().unwrap().name, b"Q");
    }

    #[test]
    fn literal_strings_decode() {
        let ops = tokenize(b"(a\\(b\\)c\\101) Tj <41 42> Tj");
        assert!(matches!(&ops[0].operands[0], Operand::Str(s) if s == b"a(b)cA"));
        assert!(matches!(&ops[1].operands[0], Operand::Str(s) if s == b"AB"));
    }
}
