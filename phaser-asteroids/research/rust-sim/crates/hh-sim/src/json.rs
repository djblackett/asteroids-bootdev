//! Minimal JSON with `JSON.parse` semantics (numbers correctly rounded, the last of duplicate keys wins at the first key's place,
//! any nesting depth) and writers that print numbers exactly as JavaScript's `Number.prototype.toString` / `JSON.stringify` do.
//!
//! The parsed document is flat: one node array in which every container's children are a contiguous range, strings borrowed from
//! the text unless they had escapes. Parsing a replay therefore costs a handful of allocations instead of one per object and key
//! (measured: 4 MB replay, native, 45 ms with a tree of `Vec`s and `String`s, see the report).
use std::borrow::Cow;
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
enum Node<'a> {
    Null,
    Bool(bool),
    Num(f64),
    Str(Cow<'a, str>),
    /// Children at nodes[start..start + len].
    Arr(u32, u32),
    /// Children at nodes[start..start + len], their keys at keys[start..start + len], in insertion order.
    Obj(u32, u32),
}

/// A parsed document.
pub struct Doc<'a> {
    nodes: Vec<Node<'a>>,
    keys: Vec<Cow<'a, str>>,
    root: Node<'a>,
}

impl<'a> Doc<'a> {
    pub fn root(&self) -> V<'_, 'a> {
        V { d: self, n: &self.root }
    }
}

/// What a value is, for matching.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind<'d> {
    Null,
    Bool(bool),
    Num(f64),
    Str(&'d str),
    Arr,
    Obj,
}

/// A value in a document.
#[derive(Clone, Copy)]
pub struct V<'d, 'a> {
    d: &'d Doc<'a>,
    n: &'d Node<'a>,
}

impl<'d, 'a> V<'d, 'a> {
    pub fn kind(self) -> Kind<'d> {
        match self.n {
            Node::Null => Kind::Null,
            Node::Bool(b) => Kind::Bool(*b),
            Node::Num(n) => Kind::Num(*n),
            Node::Str(s) => Kind::Str(s),
            Node::Arr(..) => Kind::Arr,
            Node::Obj(..) => Kind::Obj,
        }
    }
    /// A property of an object (the last of duplicates, as JSON.parse keeps it); None for anything else.
    pub fn get(self, key: &str) -> Option<V<'d, 'a>> {
        let Node::Obj(start, len) = *self.n else { return None };
        let (s, e) = (start as usize, (start + len) as usize);
        (s..e).rev().find(|&i| self.d.keys[i] == key).map(|i| V { d: self.d, n: &self.d.nodes[i] })
    }
    pub fn num(self) -> Option<f64> {
        match self.n {
            Node::Num(n) => Some(*n),
            _ => None,
        }
    }
    pub fn str(self) -> Option<&'d str> {
        match self.n {
            Node::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn is_bool(self) -> bool {
        matches!(self.n, Node::Bool(_))
    }
    pub fn is_null(self) -> bool {
        matches!(self.n, Node::Null)
    }
    pub fn is_obj(self) -> bool {
        matches!(self.n, Node::Obj(..))
    }
    pub fn is_arr(self) -> bool {
        matches!(self.n, Node::Arr(..))
    }
    /// Array elements (empty for anything else).
    pub fn items(self) -> impl ExactSizeIterator<Item = V<'d, 'a>> + 'd {
        let (s, e) = match *self.n {
            Node::Arr(start, len) => (start as usize, (start + len) as usize),
            _ => (0, 0),
        };
        let d = self.d;
        d.nodes[s..e].iter().map(move |n| V { d, n })
    }
    /// Object entries in insertion order, duplicates included.
    fn entries(self) -> impl Iterator<Item = (&'d str, V<'d, 'a>)> + 'd {
        let (s, e) = match *self.n {
            Node::Obj(start, len) => (start as usize, (start + len) as usize),
            _ => (0, 0),
        };
        let d = self.d;
        (s..e).map(move |i| (&*d.keys[i], V { d, n: &d.nodes[i] }))
    }
    /// JavaScript truthiness.
    pub fn truthy(self) -> bool {
        match self.n {
            Node::Null => false,
            Node::Bool(b) => *b,
            Node::Num(n) => *n != 0.0 && !n.is_nan(),
            Node::Str(s) => !s.is_empty(),
            Node::Arr(..) | Node::Obj(..) => true,
        }
    }
    /// `typeof v === 'object'`.
    pub fn is_object_like(self) -> bool {
        matches!(self.n, Node::Null | Node::Arr(..) | Node::Obj(..))
    }
}

/// `String(v)` for a value that may be absent (`undefined`).
pub fn js_string(v: Option<V<'_, '_>>) -> String {
    match v.map(|v| (v, v.kind())) {
        None => "undefined".into(),
        Some((_, Kind::Null)) => "null".into(),
        Some((_, Kind::Bool(b))) => b.to_string(),
        Some((_, Kind::Num(n))) => js_number(n),
        Some((_, Kind::Str(s))) => s.to_string(),
        Some((a, Kind::Arr)) => a.items().map(|x| if x.is_null() { String::new() } else { js_string(Some(x)) }).collect::<Vec<_>>().join(","),
        Some((_, Kind::Obj)) => "[object Object]".into(),
    }
}

/// `Number.prototype.toString()` (ECMA-262 Number::toString, radix 10). Rust's `{:e}` gives the same shortest round-trip digits;
/// only the layout differs.
pub fn js_number(v: f64) -> String {
    let mut out = String::new();
    write_js_number(&mut out, v);
    out
}

/// A fixed buffer for `{:e}`: the longest is "-1.2345678901234567e-308" (24 bytes).
struct Buf {
    b: [u8; 40],
    n: usize,
}
impl Write for Buf {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        self.b[self.n..self.n + s.len()].copy_from_slice(s.as_bytes());
        self.n += s.len();
        Ok(())
    }
}

/// `js_number` appended to `out` with no allocation (snapshots print hundreds of numbers a tick: profiled, results/rooms-*).
pub fn write_js_number(out: &mut String, v: f64) {
    if v.is_nan() {
        return out.push_str("NaN");
    }
    if v == 0.0 {
        return out.push('0'); // -0 too
    }
    if v.is_infinite() {
        return out.push_str(if v > 0.0 { "Infinity" } else { "-Infinity" });
    }
    // Integers below 2^53 print as their exact digits (above, JS prints the shortest digits padded with zeros).
    if v.trunc() == v && v.abs() < 9007199254740992.0 {
        let _ = write!(out, "{}", v as i64);
        return;
    }
    if v < 0.0 {
        out.push('-');
    }
    let mut buf = Buf { b: [0; 40], n: 0 };
    let _ = write!(buf, "{:e}", v.abs()); // d[.ddd]e<exp>
    let e = &buf.b[..buf.n];
    let epos = e.iter().position(|&c| c == b'e').unwrap();
    let (mant, exp) = (&e[..epos], &e[epos + 1..]);
    let mut digits = [0u8; 20];
    let mut k = 0usize;
    for &c in mant {
        if c != b'.' {
            digits[k] = c;
            k += 1;
        }
    }
    let digits = std::str::from_utf8(&digits[..k]).unwrap();
    let k = k as i32;
    let n = std::str::from_utf8(exp).unwrap().parse::<i32>().unwrap() + 1; // value = 0.digits * 10^n
    if k <= n && n <= 21 {
        out.push_str(digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let x = n - 1;
        out.push(if x < 0 { '-' } else { '+' });
        let _ = write!(out, "{}", x.abs());
    }
}

/// A JSON-stringified number (`JSON.stringify`: non-finite numbers become null).
pub fn json_number(out: &mut String, v: f64) {
    if v.is_finite() {
        write_js_number(out, v);
    } else {
        out.push_str("null");
    }
}

pub fn json_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => write!(out, "\\u{:04x}", c as u32).unwrap(),
            c => out.push(c),
        }
    }
    out.push('"');
}

pub fn stringify(out: &mut String, v: V<'_, '_>) {
    match v.kind() {
        Kind::Null => out.push_str("null"),
        Kind::Bool(b) => out.push_str(if b { "true" } else { "false" }),
        Kind::Num(n) => json_number(out, n),
        Kind::Str(s) => json_string(out, s),
        Kind::Arr => {
            out.push('[');
            for (i, x) in v.items().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stringify(out, x);
            }
            out.push(']');
        }
        Kind::Obj => {
            out.push('{');
            let entries: Vec<_> = v.entries().collect();
            let mut first = true;
            // JSON.stringify prints each key once, at its first position, with the last value
            for (i, (k, _)) in entries.iter().enumerate() {
                if entries[..i].iter().any(|(k2, _)| k2 == k) {
                    continue;
                }
                if !first {
                    out.push(',');
                }
                first = false;
                json_string(out, k);
                out.push(':');
                stringify(out, v.get(k).unwrap());
            }
            out.push('}');
        }
    }
}

pub fn parse(text: &str) -> Result<Doc<'_>, String> {
    let mut p = Parser { s: text.as_bytes(), t: text, i: 0, nodes: Vec::new(), keys: Vec::new(), scratch: Vec::new() };
    p.ws();
    let root = p.value()?;
    p.ws();
    if p.i != p.s.len() {
        return Err(format!("Unexpected non-whitespace character after JSON at position {}", p.i));
    }
    Ok(Doc { nodes: p.nodes, keys: p.keys, root })
}

struct Parser<'a> {
    s: &'a [u8],
    t: &'a str,
    i: usize,
    nodes: Vec<Node<'a>>,
    keys: Vec<Cow<'a, str>>,
    /// The children of each open container, by depth; reused, so steady-state parsing allocates nothing per container.
    scratch: Vec<Vec<(Cow<'a, str>, Node<'a>)>>,
}

impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn err<T>(&self, what: &str) -> Result<T, String> {
        Err(format!("{what} at position {}", self.i))
    }
    /// Moves the children gathered at `depth` into the node array: the container's range.
    fn close(&mut self, depth: usize) -> (u32, u32) {
        let start = self.nodes.len() as u32;
        let kids = &mut self.scratch[depth];
        let len = kids.len() as u32;
        for (k, n) in kids.drain(..) {
            self.keys.push(k);
            self.nodes.push(n);
        }
        (start, len)
    }
    /// Iterative (an explicit stack, no recursion), so any nesting the input can hold parses, as V8's JSON.parse does.
    fn value(&mut self) -> Result<Node<'a>, String> {
        // Open containers: is it an object, and the key its next value goes under.
        let mut open: Vec<(bool, Cow<'a, str>)> = Vec::new();
        loop {
            self.ws();
            let depth = open.len();
            let mut v = match self.s.get(self.i) {
                None => return self.err("Unexpected end of JSON input"),
                Some(c @ (b'{' | b'[')) => {
                    let obj = *c == b'{';
                    self.i += 1;
                    self.ws();
                    if self.s.get(self.i) == Some(if obj { &b'}' } else { &b']' }) {
                        self.i += 1;
                        let start = self.nodes.len() as u32;
                        if obj {
                            Node::Obj(start, 0)
                        } else {
                            Node::Arr(start, 0)
                        }
                    } else {
                        if self.scratch.len() <= depth {
                            self.scratch.push(Vec::new());
                        }
                        let k = if obj { self.key()? } else { Cow::Borrowed("") };
                        open.push((obj, k));
                        continue;
                    }
                }
                Some(b'"') => Node::Str(self.string()?),
                Some(b't') if self.s[self.i..].starts_with(b"true") => {
                    self.i += 4;
                    Node::Bool(true)
                }
                Some(b'f') if self.s[self.i..].starts_with(b"false") => {
                    self.i += 5;
                    Node::Bool(false)
                }
                Some(b'n') if self.s[self.i..].starts_with(b"null") => {
                    self.i += 4;
                    Node::Null
                }
                Some(b'-' | b'0'..=b'9') => Node::Num(self.number()?),
                Some(_) => return self.err("Unexpected token"),
            };
            // Hand the value to its container; close every container that ends here.
            loop {
                let d = open.len().wrapping_sub(1);
                let Some((obj, key)) = open.last_mut() else { return Ok(v) };
                let obj = *obj;
                self.scratch[d].push((std::mem::take(key), v));
                self.ws();
                match self.s.get(self.i) {
                    Some(b',') => {
                        self.i += 1;
                        if obj {
                            self.ws();
                            let k = self.key()?;
                            open.last_mut().unwrap().1 = k;
                        }
                        break;
                    }
                    Some(b'}') if obj => {
                        self.i += 1;
                        let (s, l) = self.close(d);
                        open.pop();
                        v = Node::Obj(s, l);
                    }
                    Some(b']') if !obj => {
                        self.i += 1;
                        let (s, l) = self.close(d);
                        open.pop();
                        v = Node::Arr(s, l);
                    }
                    _ => return self.err(if obj { "Expected ',' or '}'" } else { "Expected ',' or ']'" }),
                }
            }
        }
    }
    /// A property name and its colon.
    fn key(&mut self) -> Result<Cow<'a, str>, String> {
        if self.s.get(self.i) != Some(&b'"') {
            return self.err("Expected property name");
        }
        let k = self.string()?;
        self.ws();
        if self.s.get(self.i) != Some(&b':') {
            return self.err("Expected ':'");
        }
        self.i += 1;
        Ok(k)
    }
    fn number(&mut self) -> Result<f64, String> {
        let start = self.i;
        let s = self.s;
        if s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        match s.get(self.i) {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                while matches!(s.get(self.i), Some(b'0'..=b'9')) {
                    self.i += 1;
                }
            }
            _ => return self.err("No number after minus sign"),
        }
        if s.get(self.i) == Some(&b'.') {
            self.i += 1;
            if !matches!(s.get(self.i), Some(b'0'..=b'9')) {
                return self.err("Unterminated fractional number");
            }
            while matches!(s.get(self.i), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        if matches!(s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if !matches!(s.get(self.i), Some(b'0'..=b'9')) {
                return self.err("Exponent part is missing a number");
            }
            while matches!(s.get(self.i), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        let lit = &s[start..self.i];
        // ASCII by construction; Rust's parse is correctly rounded, like JS.
        let text = std::str::from_utf8(lit).unwrap();
        text.parse::<f64>().map_err(|e| e.to_string())
    }
    fn string(&mut self) -> Result<Cow<'a, str>, String> {
        self.i += 1; // opening quote
        // Fast path: no escapes, so the string is a slice of the text (the text is valid UTF-8 and '"' is ASCII).
        let start = self.i;
        let mut j = self.i;
        while j < self.s.len() && self.s[j] != b'"' && self.s[j] != b'\\' && self.s[j] >= 0x20 {
            j += 1;
        }
        if self.s.get(j) == Some(&b'"') {
            self.i = j + 1;
            return Ok(Cow::Borrowed(&self.t[start..j]));
        }
        let mut out = String::new();
        loop {
            let run = self.i;
            while self.i < self.s.len() && self.s[self.i] != b'"' && self.s[self.i] != b'\\' && self.s[self.i] >= 0x20 {
                self.i += 1;
            }
            out.push_str(std::str::from_utf8(&self.s[run..self.i]).map_err(|_| "invalid UTF-8".to_string())?);
            match self.s.get(self.i) {
                None => return self.err("Unterminated string in JSON"),
                Some(b'"') => {
                    self.i += 1;
                    return Ok(Cow::Owned(out));
                }
                Some(b'\\') => {
                    self.i += 1;
                    let c = *self.s.get(self.i).ok_or("Unterminated string in JSON")?;
                    self.i += 1;
                    match c {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let cp = self.hex4()?;
                            if (0xD800..0xDC00).contains(&cp) && self.s.get(self.i) == Some(&b'\\') && self.s.get(self.i + 1) == Some(&b'u') {
                                let save = self.i;
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) {
                                    let c = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                                    out.push(char::from_u32(c).unwrap());
                                    continue;
                                }
                                self.i = save;
                            }
                            // lone surrogates cannot live in a Rust String; JS keeps them. Replays never contain them.
                            out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
                        }
                        _ => return self.err("Bad escaped character"),
                    }
                }
                Some(_) => return self.err("Bad control character in string literal"),
            }
        }
    }
    fn hex4(&mut self) -> Result<u32, String> {
        let h = self.s.get(self.i..self.i + 4).filter(|h| h.iter().all(u8::is_ascii_hexdigit)).ok_or("Bad Unicode escape")?;
        self.i += 4;
        Ok(u32::from_str_radix(std::str::from_utf8(h).unwrap(), 16).unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_print_like_javascript() {
        for (v, s) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-2.5, "-2.5"),
            (323.01666666666665, "323.01666666666665"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (2.7755575615628914e-17, "2.7755575615628914e-17"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (0.016666666666666666, "0.016666666666666666"),
        ] {
            assert_eq!(js_number(v), s, "{v:e}");
        }
    }
    #[test]
    fn integers_print_like_javascript() {
        for (v, t) in [(9007199254740991.0, "9007199254740991"), (-42.0, "-42"), (9007199254740992.0, "9007199254740992"), (1e20, "100000000000000000000")] {
            assert_eq!(js_number(v), t);
        }
    }

    #[test]
    fn deep_nesting_parses_like_v8() {
        let deep = "[".repeat(200_000) + &"]".repeat(200_000);
        assert!(parse(&deep).is_ok());
        let objs = "{\"a\":".repeat(100_000) + "1" + &"}".repeat(100_000);
        assert!(parse(&objs).is_ok());
        assert!(parse(&("[".repeat(10) + &"]".repeat(9))).is_err());
    }

    #[test]
    fn parses_and_reprints() {
        let t = r#"{"a":[1,2.5,-0,true,null,"xé\n"],"b":{"c":1e-7},"a":3}"#;
        let v = parse(t).unwrap();
        let mut o = String::new();
        stringify(&mut o, v.root());
        assert_eq!(o, r#"{"a":3,"b":{"c":1e-7}}"#);
    }
}
