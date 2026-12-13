//! Reading a built message back for the mail import tests: its leaf parts,
//! decoded, through `mailparse` (an independent parser, not our writer).
#![allow(dead_code)]

use sha2::{Digest, Sha256};

/// One leaf part of a parsed message.
#[derive(Debug, Clone)]
pub struct Leaf {
    pub ctype: String,
    pub filename: Option<String>,
    pub content_id: Option<String>,
    pub body: Vec<u8>,
}

impl Leaf {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    pub fn sha256(&self) -> String {
        hex(&Sha256::digest(&self.body))
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// A top-level header, decoded (RFC 2047), `None` when absent.
pub fn header(raw: &[u8], name: &str) -> Option<String> {
    let parsed = mailparse::parse_mail(raw).expect("parse");
    parsed.headers.iter().find(|h| h.get_key().eq_ignore_ascii_case(name)).map(|h| h.get_value())
}

/// How many top-level headers are named `name`.
pub fn header_count(raw: &[u8], name: &str) -> usize {
    let parsed = mailparse::parse_mail(raw).expect("parse");
    parsed.headers.iter().filter(|h| h.get_key().eq_ignore_ascii_case(name)).count()
}

/// The top-level content type (lowercase mime type only).
pub fn top_type(raw: &[u8]) -> String {
    mailparse::parse_mail(raw).expect("parse").ctype.mimetype.to_ascii_lowercase()
}

/// Every leaf part in document order. A `message/rfc822` part is a leaf
/// (its body is the embedded message's bytes).
pub fn leaves(raw: &[u8]) -> Vec<Leaf> {
    let parsed = mailparse::parse_mail(raw).expect("parse");
    let mut out = Vec::new();
    walk(&parsed, &mut out);
    out
}

fn walk(part: &mailparse::ParsedMail, out: &mut Vec<Leaf>) {
    if part.ctype.mimetype.to_ascii_lowercase().starts_with("multipart/") {
        for sub in &part.subparts {
            walk(sub, out);
        }
        return;
    }
    let disposition = part.get_content_disposition();
    let filename = disposition.params.get("filename").cloned().or_else(|| part.ctype.params.get("name").cloned());
    let content_id = part
        .headers
        .iter()
        .find(|h| h.get_key().eq_ignore_ascii_case("content-id"))
        .map(|h| h.get_value().trim().trim_start_matches('<').trim_end_matches('>').to_string());
    let body = if part.ctype.mimetype.eq_ignore_ascii_case("message/rfc822") {
        part.get_body_raw().expect("body")
    } else {
        part.get_body_raw().expect("body")
    };
    out.push(Leaf { ctype: part.ctype.mimetype.to_ascii_lowercase(), filename, content_id, body });
}

/// The structure as nested content types, e.g. `multipart/mixed[text/plain,application/rtf]`.
pub fn shape(raw: &[u8]) -> String {
    fn go(part: &mailparse::ParsedMail) -> String {
        let t = part.ctype.mimetype.to_ascii_lowercase();
        if t.starts_with("multipart/") {
            let inner: Vec<String> = part.subparts.iter().map(go).collect();
            format!("{t}[{}]", inner.join(","))
        } else {
            t
        }
    }
    go(&mailparse::parse_mail(raw).expect("parse"))
}

/// Every line ends in CRLF and none is longer than 998 octets (RFC 5322 2.1.1).
pub fn assert_wire_clean(raw: &[u8]) {
    let mut start = 0;
    for (i, &b) in raw.iter().enumerate() {
        if b == b'\n' {
            assert!(i > 0 && raw[i - 1] == b'\r', "bare LF at byte {i}");
            assert!(i - start <= 1000, "line longer than 998 octets at byte {start}");
            start = i + 1;
        }
    }
    assert!(raw.len() - start <= 998, "last line too long");
}
