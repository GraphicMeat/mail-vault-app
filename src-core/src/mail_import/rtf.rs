//! RTF bodies: the HTML an RTF body encapsulates (`\fromhtml1`, MS-OXRTFEX)
//! and the plain text of any other RTF body. A small tokenizer, not an RTF
//! renderer: groups, control words, hex and Unicode escapes, destinations.

use super::decode_codepage;

/// Destinations that hold no body text even without a `\*` in front.
const SKIPPED_DESTINATIONS: &[&str] = &[
    "fonttbl", "colortbl", "stylesheet", "info", "pict", "header", "headerl", "headerr", "headerf", "footer",
    "footerl", "footerr", "footerf", "object", "themedata", "colorschememapping", "datastore", "latentstyles",
    "listtable", "listoverridetable", "rsidtbl", "generator", "xmlnstbl", "mmathPr", "fldinst", "filetbl",
    "revtbl", "pntext", "pntxta", "pntxtb", "bkmkstart", "bkmkend", "template", "xe", "tc",
];

#[derive(Clone, Copy)]
struct Group {
    skip: bool,
    htmlrtf: bool,
    htmltag: bool,
    uc: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Html,
    Text,
}

struct Out {
    text: String,
    pending: Vec<u8>,
    codepage: u32,
}

impl Out {
    fn flush(&mut self) {
        if !self.pending.is_empty() {
            let bytes = std::mem::take(&mut self.pending);
            self.text.push_str(&decode_codepage(&bytes, Some(self.codepage)));
        }
    }
    fn push_str(&mut self, s: &str) {
        self.flush();
        self.text.push_str(s);
    }
    fn push_char(&mut self, c: char) {
        self.flush();
        self.text.push(c);
    }
}

/// Walk `rtf`, returning the output and whether the header said `\fromhtml1`.
fn walk(rtf: &[u8], mode: Mode) -> (String, bool) {
    let mut out = Out { text: String::new(), pending: Vec::new(), codepage: 1252 };
    let mut stack: Vec<Group> = Vec::new();
    let mut g = Group { skip: false, htmlrtf: false, htmltag: false, uc: 1 };
    let mut from_html = false;
    // A `\*` was just read: the next control word names an optional destination.
    let mut star = false;
    // Whether the group's first control word is still to come (for destinations named without `\*`).
    let mut group_start = false;
    // Fallback characters still to drop after a `\u`.
    let mut skip_fallback = 0usize;
    let mut i = 0;
    let emits = |g: &Group| !g.skip && (g.htmltag || mode == Mode::Text || !g.htmlrtf);

    while i < rtf.len() {
        let b = rtf[i];
        match b {
            b'{' => {
                stack.push(g);
                group_start = true;
                skip_fallback = 0;
                i += 1;
            }
            b'}' => {
                g = stack.pop().unwrap_or(g);
                if stack.is_empty() {
                    // The document group closed: anything after it is not part of the body.
                    break;
                }
                group_start = false;
                star = false;
                skip_fallback = 0;
                i += 1;
            }
            b'\r' | b'\n' => i += 1,
            b'\\' => {
                let Some(&next) = rtf.get(i + 1) else { break };
                if next.is_ascii_alphabetic() {
                    let start = i + 1;
                    let mut j = start;
                    while j < rtf.len() && rtf[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    let word = std::str::from_utf8(&rtf[start..j]).unwrap_or("");
                    let num_start = j;
                    if j < rtf.len() && rtf[j] == b'-' {
                        j += 1;
                    }
                    while j < rtf.len() && rtf[j].is_ascii_digit() {
                        j += 1;
                    }
                    let param: Option<i64> = std::str::from_utf8(&rtf[num_start..j]).ok().and_then(|s| s.parse().ok());
                    if j < rtf.len() && rtf[j] == b' ' {
                        j += 1;
                    }
                    i = j;
                    let was_star = std::mem::take(&mut star);
                    let first = std::mem::take(&mut group_start);
                    if was_star {
                        if word == "htmltag" && mode == Mode::Html {
                            g.htmltag = true;
                            g.htmlrtf = false;
                        } else {
                            g.skip = true;
                        }
                        continue;
                    }
                    if first && SKIPPED_DESTINATIONS.contains(&word) {
                        g.skip = true;
                        continue;
                    }
                    if skip_fallback > 0 && word != "u" {
                        skip_fallback -= 1;
                        continue;
                    }
                    control_word(word, param, &mut g, &mut out, &mut from_html, &mut skip_fallback, emits);
                } else {
                    group_start = false;
                    match next {
                        b'*' => {
                            star = true;
                            i += 2;
                        }
                        b'\'' => {
                            let hex = rtf.get(i + 2..i + 4).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
                            i += 4;
                            if skip_fallback > 0 {
                                skip_fallback -= 1;
                            } else if let Some(byte) = hex {
                                if emits(&g) {
                                    out.pending.push(byte);
                                }
                            }
                        }
                        b'\r' | b'\n' => {
                            i += 2;
                            if emits(&g) {
                                out.push_str("\r\n");
                            }
                        }
                        _ => {
                            i += 2;
                            if skip_fallback > 0 {
                                skip_fallback -= 1;
                                continue;
                            }
                            if !emits(&g) {
                                continue;
                            }
                            match next {
                                b'~' => out.push_char('\u{a0}'),
                                b'_' => out.push_char('-'),
                                b'-' | b':' | b'|' => {}
                                other => out.push_char(other as char),
                            }
                        }
                    }
                }
            }
            _ => {
                group_start = false;
                i += 1;
                if skip_fallback > 0 {
                    skip_fallback -= 1;
                    continue;
                }
                if emits(&g) {
                    // Text bytes are in the document code page (ASCII in practice).
                    out.pending.push(b);
                }
            }
        }
    }
    out.flush();
    (out.text, from_html)
}

fn control_word(
    word: &str,
    param: Option<i64>,
    g: &mut Group,
    out: &mut Out,
    from_html: &mut bool,
    skip_fallback: &mut usize,
    emits: impl Fn(&Group) -> bool,
) {
    match word {
        "fromhtml" => *from_html = param != Some(0),
        "ansicpg" => {
            if let Some(cp) = param.and_then(|p| u32::try_from(p).ok()) {
                out.flush();
                out.codepage = cp;
            }
        }
        "htmlrtf" => g.htmlrtf = param != Some(0),
        "uc" => g.uc = param.and_then(|p| usize::try_from(p).ok()).unwrap_or(1),
        "u" => {
            if let Some(p) = param {
                let code = if p < 0 { p + 65536 } else { p };
                if emits(g) {
                    if let Some(c) = u32::try_from(code).ok().and_then(char::from_u32) {
                        out.push_char(c);
                    }
                }
                *skip_fallback = g.uc;
            }
        }
        _ if !emits(g) => {}
        "par" | "line" | "sect" => out.push_str("\r\n"),
        "tab" => out.push_char('\t'),
        "emdash" => out.push_char('\u{2014}'),
        "endash" => out.push_char('\u{2013}'),
        "lquote" => out.push_char('\u{2018}'),
        "rquote" => out.push_char('\u{2019}'),
        "ldblquote" => out.push_char('\u{201c}'),
        "rdblquote" => out.push_char('\u{201d}'),
        "bullet" => out.push_char('\u{2022}'),
        "emspace" | "enspace" | "qmspace" => out.push_char(' '),
        _ => {}
    }
}

/// The HTML an RTF body encapsulates (`\fromhtml1`, MS-OXRTFEX), `None` when
/// the RTF does not encapsulate HTML.
pub fn html_from_rtf(rtf: &[u8]) -> Option<String> {
    let (html, from_html) = walk(rtf, Mode::Html);
    from_html.then_some(html)
}

/// The plain text of an RTF body: paragraphs end in CRLF, formatting and
/// destinations (font tables, pictures, generator stamps) are dropped.
pub fn text_from_rtf(rtf: &[u8]) -> String {
    walk(rtf, Mode::Text).0
}

/// The length of the RTF document: up to and including the `}` that closes
/// its first group. Outlook can leave stale bytes after it inside the
/// decompressed size; they are not part of the body. The whole input when
/// the group never closes.
pub fn document_len(rtf: &[u8]) -> usize {
    let mut depth = 0usize;
    let mut i = 0;
    while i < rtf.len() {
        match rtf[i] {
            b'\\' => {
                // `\bin<N>` carries N raw bytes that may hold braces.
                if rtf[i + 1..].starts_with(b"bin") {
                    let mut j = i + 4;
                    let start = j;
                    while j < rtf.len() && rtf[j].is_ascii_digit() {
                        j += 1;
                    }
                    let n: usize = std::str::from_utf8(&rtf[start..j]).ok().and_then(|d| d.parse().ok()).unwrap_or(0);
                    if j < rtf.len() && rtf[j] == b' ' {
                        j += 1;
                    }
                    i = j + n;
                    continue;
                }
                i += 2;
                continue;
            }
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    rtf.len()
}
