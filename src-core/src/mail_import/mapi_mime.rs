//! MAPI-style message parts -> RFC 822 bytes, shared by the PST/OST and OLM
//! readers. A small writer of its own: `smtp::build_mime` (lettre) cannot
//! keep a stored header block verbatim or set Date and Message-ID freely.
//!
//! When the store kept the original headers (`PR_TRANSPORT_MESSAGE_HEADERS`)
//! they are kept as they were, minus every `Content-*` field and
//! `MIME-Version`: the body is rebuilt here, so the old boundary,
//! disposition or ID would be a lie. Otherwise the headers are synthesized.
//! A raw value a store hands over (an address, a Message-ID, a Content-ID,
//! a stored header line) never carries a control character into a header:
//! a CR or LF in it cannot start a header of its own (`header_safe`).
//! Non-ASCII header text is RFC 2047 encoded, non-ASCII file names RFC 2231,
//! every body base64, every line CRLF. The output is deterministic: the same
//! parts always build the same bytes, so a re-run dedupes.

use base64::Engine as _;
use sha2::{Digest, Sha256};

use crate::mime_types::mime_of_name;

/// Embedded messages (`message/rfc822` parts) nest at most this deep.
pub const MAX_EMBED_DEPTH: usize = 8;

/// A mailbox: display name (may be empty) and address (may be empty when the store had none).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Address {
    pub name: String,
    pub email: String,
}

/// An attachment's content: bytes, or a message to embed as `message/rfc822`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentBody {
    Bytes(Vec<u8>),
    Message(Box<MessageParts>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attachment {
    pub filename: String,
    pub mime_type: Option<String>,
    pub content_id: Option<String>,
    pub body: AttachmentBody,
}

/// What a message is made of, as a non-MIME store holds it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MessageParts {
    /// `PR_TRANSPORT_MESSAGE_HEADERS`: the original header block, when the store kept it.
    pub transport_headers: Option<String>,
    pub from: Option<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub subject: Option<String>,
    /// Unix seconds.
    pub date: Option<i64>,
    pub message_id: Option<String>,
    /// Stable bytes (`PR_SEARCH_KEY`, record key) a Message-ID is derived from when there is none.
    pub id_key: Option<Vec<u8>>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    /// The decompressed RTF body, attached as `body.rtf` when it is the only rich body.
    pub rtf: Option<Vec<u8>>,
    pub attachments: Vec<Attachment>,
    /// A complete MIME entity (its own `Content-Type` header, blank line,
    /// body) that is the message body as it is: an S/MIME message's signed or
    /// encrypted content. When set, the bodies and attachments above are not used.
    pub mime_body: Option<Vec<u8>>,
}

/// Build the RFC 822 bytes.
pub fn build(parts: &MessageParts) -> Vec<u8> {
    let mut boundaries = 0u32;
    build_at(parts, 0, &mut boundaries)
}

/// The deterministic Message-ID for a message the store kept none for:
/// `<pst.{hex key}@mailvault.import>`.
pub fn fallback_message_id(key: &[u8]) -> String {
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    format!("<pst.{hex}@mailvault.import>")
}

/// The opaque S/MIME entity of an encrypted or opaque-signed message:
/// `application/pkcs7-mime` holding `bytes` (the `smime.p7m` attachment).
/// `smime-type` comes from the PKCS #7 ContentInfo's content type OID
/// (signedData or envelopedData), and is left out when neither is found.
pub fn smime_entity(filename: &str, bytes: &[u8]) -> Vec<u8> {
    let name = filename.trim();
    let name = if name.is_empty() { "smime.p7m" } else { name };
    let smime_type = match pkcs7_content_type(bytes) {
        Some(2) => "; smime-type=signed-data",
        Some(3) => "; smime-type=enveloped-data",
        _ => "",
    };
    let mut entity = format!(
        "Content-Type: application/pkcs7-mime{smime_type};\r\n {}\r\nContent-Disposition: attachment;\r\n {}\r\nContent-Transfer-Encoding: base64\r\n\r\n",
        name_param(name),
        filename_param(name)
    )
    .into_bytes();
    entity.extend_from_slice(&base64_lines(bytes));
    entity
}

/// The last arc of a PKCS #7 content type OID (`1.2.840.113549.1.7.N`)
/// near the start of a ContentInfo: 2 signedData, 3 envelopedData.
fn pkcs7_content_type(bytes: &[u8]) -> Option<u8> {
    const OID: [u8; 10] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07];
    let head = &bytes[..bytes.len().min(32)];
    head.windows(OID.len() + 1).find(|w| w[..OID.len()] == OID).map(|w| w[OID.len()])
}

/// A raw value from a store (an address, a Message-ID, a Content-ID) made
/// safe to write inside one header line: control characters (CR, LF, NUL,
/// ...) are dropped, so the value can never end its line and start a
/// header of its own. Clean values come back unchanged.
pub fn header_safe(value: &str) -> std::borrow::Cow<'_, str> {
    if value.chars().any(char::is_control) {
        std::borrow::Cow::Owned(value.chars().filter(|c| !c.is_control()).collect())
    } else {
        std::borrow::Cow::Borrowed(value)
    }
}

/// A MIME entity: its header lines (each without CRLF) and its body.
struct Entity {
    headers: Vec<String>,
    body: Vec<u8>,
}

impl Entity {
    fn write(&self, out: &mut Vec<u8>) {
        for h in &self.headers {
            out.extend_from_slice(h.as_bytes());
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(b"\r\n");
        out.extend_from_slice(&self.body);
    }
}

fn build_at(parts: &MessageParts, depth: usize, boundaries: &mut u32) -> Vec<u8> {
    let mut out = Vec::new();
    write_headers(parts, &mut out);
    out.extend_from_slice(b"MIME-Version: 1.0\r\n");
    if let Some(entity) = parts.mime_body.as_deref() {
        out.extend_from_slice(&crlf_bytes(entity));
        return out;
    }
    let entity = body_entity(parts, depth, boundaries);
    entity.write(&mut out);
    out
}

// ---- headers ---------------------------------------------------------------

fn write_headers(parts: &MessageParts, out: &mut Vec<u8>) {
    let mut present: Vec<String> = Vec::new();
    if let Some(block) = parts.transport_headers.as_deref() {
        for field in kept_transport_fields(block) {
            if let Some((name, _)) = field.split_once(':') {
                present.push(name.trim().to_ascii_lowercase());
            }
            out.extend_from_slice(field.as_bytes());
            out.extend_from_slice(b"\r\n");
        }
    }
    let missing = |name: &str| !present.iter().any(|p| p == name);
    let mut put = |line: String| {
        out.extend_from_slice(line.as_bytes());
        out.extend_from_slice(b"\r\n");
    };
    if missing("date") {
        if let Some(date) = parts.date.and_then(|d| chrono::DateTime::from_timestamp(d, 0)) {
            put(format!("Date: {}", date.to_rfc2822()));
        }
    }
    if missing("from") {
        if let Some(line) = parts.from.as_ref().and_then(|a| address_list("From", std::slice::from_ref(a))) {
            put(line);
        }
    }
    for (name, list) in [("To", &parts.to), ("Cc", &parts.cc), ("Bcc", &parts.bcc)] {
        if missing(&name.to_ascii_lowercase()) {
            if let Some(line) = address_list(name, list) {
                put(line);
            }
        }
    }
    if missing("subject") {
        if let Some(subject) = parts.subject.as_deref() {
            put(unstructured("Subject", subject));
        }
    }
    if missing("message-id") {
        put(format!("Message-ID: {}", message_id(parts)));
    }
    if missing("in-reply-to") {
        if let Some(v) = parts.in_reply_to.as_deref().filter(|v| !v.trim().is_empty()) {
            put(unstructured("In-Reply-To", v.trim()));
        }
    }
    if missing("references") {
        if let Some(v) = parts.references.as_deref().filter(|v| !v.trim().is_empty()) {
            put(unstructured("References", v.trim()));
        }
    }
}

/// The header fields of a stored header block, folded lines kept with their
/// field, minus the MIME fields the rebuilt body replaces. CRLF-normalised,
/// stops at the first blank line.
fn kept_transport_fields(block: &str) -> Vec<String> {
    let mut fields: Vec<String> = Vec::new();
    for line in block.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            if fields.is_empty() {
                continue;
            }
            break;
        }
        if line.starts_with([' ', '\t']) {
            if let Some(last) = fields.last_mut() {
                last.push_str("\r\n");
                last.push_str(&line_safe(line));
            }
            continue;
        }
        if !line.contains(':') {
            continue;
        }
        fields.push(line_safe(line));
    }
    // Every Content-* field describes the old body, which is rebuilt here.
    fields.retain(|f| {
        let name = f.split_once(':').map(|(n, _)| n.trim().to_ascii_lowercase()).unwrap_or_default();
        !(name.starts_with("content-") || name == "mime-version")
    });
    fields
}

/// One stored header line with every control character but a tab made a
/// space: a bare CR inside it cannot split it in two.
fn line_safe(line: &str) -> String {
    line.chars().map(|c| if c.is_control() && c != '\t' { ' ' } else { c }).collect()
}

fn message_id(parts: &MessageParts) -> String {
    let id = parts.message_id.as_deref().map(header_safe);
    if let Some(id) = id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
        return if id.starts_with('<') { id.to_string() } else { format!("<{id}>") };
    }
    if let Some(key) = parts.id_key.as_deref().filter(|k| !k.is_empty()) {
        return fallback_message_id(key);
    }
    // No key at all: derive one from what the message says, still deterministic.
    let mut h = Sha256::new();
    for piece in [
        parts.subject.as_deref().unwrap_or(""),
        parts.from.as_ref().map(|a| a.email.as_str()).unwrap_or(""),
        parts.text.as_deref().unwrap_or(""),
        parts.html.as_deref().unwrap_or(""),
    ] {
        h.update(piece.as_bytes());
        h.update([0]);
    }
    h.update(parts.date.unwrap_or(0).to_le_bytes());
    let hex: String = h.finalize()[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("<import.{hex}@mailvault.import>")
}

fn needs_encoding(s: &str) -> bool {
    s.chars().any(|c| !(c == ' ' || c == '\t' || c.is_ascii_graphic()))
}

/// RFC 2047 encoded words (base64, UTF-8), at most 45 bytes of text each,
/// joined by folding white space.
fn encoded_words(s: &str) -> String {
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in s.chars() {
        if chunk.len() + c.len_utf8() > 45 {
            words.push(std::mem::take(&mut chunk));
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(chunk);
    }
    words
        .iter()
        .map(|w| format!("=?UTF-8?B?{}?=", base64::engine::general_purpose::STANDARD.encode(w.as_bytes())))
        .collect::<Vec<_>>()
        .join("\r\n ")
}

/// An unstructured header: encoded words when it is not plain ASCII, else
/// folded at spaces so no line runs past 78 characters where avoidable.
fn unstructured(name: &str, value: &str) -> String {
    let value: String = value.chars().map(|c| if c == '\r' || c == '\n' { ' ' } else { c }).collect();
    if needs_encoding(&value) {
        return format!("{name}: {}", encoded_words(&value));
    }
    let mut out = format!("{name}:");
    let mut line_len = out.len();
    for word in value.split(' ').filter(|w| !w.is_empty()) {
        if line_len + 1 + word.len() > 78 && line_len > name.len() + 1 {
            out.push_str("\r\n");
            line_len = 0;
        }
        out.push(' ');
        out.push_str(word);
        line_len += 1 + word.len();
    }
    out
}

fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn mailbox(a: &Address) -> Option<String> {
    let email = header_safe(&a.email);
    let email = email.trim();
    let name = a.name.trim();
    let bare_name = header_safe(name);
    let email = if email.is_empty() && name.contains('@') && !name.contains(' ') { bare_name.trim() } else { email };
    if email.is_empty() {
        return None;
    }
    if name.is_empty() || name.eq_ignore_ascii_case(email) {
        return Some(format!("<{email}>"));
    }
    let display = if needs_encoding(name) { encoded_words(name) } else { quoted(name) };
    Some(format!("{display} <{email}>"))
}

fn address_list(name: &str, list: &[Address]) -> Option<String> {
    let boxes: Vec<String> = list.iter().filter_map(mailbox).collect();
    if boxes.is_empty() {
        return None;
    }
    Some(format!("{name}: {}", boxes.join(",\r\n ")))
}

// ---- body --------------------------------------------------------------------

fn next_boundary(boundaries: &mut u32) -> String {
    *boundaries += 1;
    format!("----=_MailVaultImport_{:04}", *boundaries)
}

/// Base64 in 76-character lines, each ending in CRLF.
fn base64_lines(bytes: &[u8]) -> Vec<u8> {
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let mut out = Vec::with_capacity(encoded.len() + encoded.len() / 76 * 2 + 2);
    for chunk in encoded.as_bytes().chunks(76) {
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\r\n");
    }
    out
}

/// Text with every line ending made CRLF.
fn crlf(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    let mut prev_cr = false;
    for c in text.chars() {
        if c == '\n' && !prev_cr {
            out.push('\r');
        }
        out.push(c);
        prev_cr = c == '\r';
    }
    out
}

/// Bytes with every bare LF made CRLF.
fn crlf_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 64);
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' && (i == 0 || bytes[i - 1] != b'\r') {
            out.push(b'\r');
        }
        out.push(b);
    }
    out
}

fn text_entity(subtype: &str, text: &str) -> Entity {
    Entity {
        headers: vec![format!("Content-Type: text/{subtype}; charset=utf-8"), "Content-Transfer-Encoding: base64".into()],
        body: base64_lines(crlf(text).as_bytes()),
    }
}

fn multipart(subtype: &str, children: Vec<Entity>, boundaries: &mut u32) -> Entity {
    let boundary = next_boundary(boundaries);
    let mut body = Vec::new();
    for child in &children {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        child.write(&mut body);
        if !body.ends_with(b"\r\n") {
            body.extend_from_slice(b"\r\n");
        }
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Entity { headers: vec![format!("Content-Type: multipart/{subtype};\r\n boundary=\"{boundary}\"")], body }
}

fn is_ascii_token(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_graphic() || c == ' ')
}

/// `name="..."` for Content-Type: quoted ASCII, else RFC 2047 words.
fn name_param(filename: &str) -> String {
    if is_ascii_token(filename) {
        format!("name={}", quoted(filename))
    } else {
        format!("name=\"{}\"", encoded_words(filename))
    }
}

/// `filename=...` for Content-Disposition: quoted ASCII, else RFC 2231
/// (`filename*=UTF-8''...`, split into numbered sections when long).
fn filename_param(filename: &str) -> String {
    if is_ascii_token(filename) {
        return format!("filename={}", quoted(filename));
    }
    let mut pieces: Vec<String> = Vec::new();
    let mut cur = String::new();
    for &b in filename.as_bytes() {
        let enc = if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") };
        if cur.len() + enc.len() > 60 {
            pieces.push(std::mem::take(&mut cur));
        }
        cur.push_str(&enc);
    }
    pieces.push(cur);
    if pieces.len() == 1 {
        return format!("filename*=UTF-8''{}", pieces[0]);
    }
    pieces
        .iter()
        .enumerate()
        .map(|(i, p)| if i == 0 { format!("filename*0*=UTF-8''{p}") } else { format!("filename*{i}*={p}") })
        .collect::<Vec<_>>()
        .join(";\r\n ")
}

fn clean_mime_type(given: Option<&str>, filename: &str) -> String {
    let given = given.map(|m| m.trim().to_ascii_lowercase()).filter(|m| {
        let mut halves = m.splitn(2, '/');
        let (a, b) = (halves.next().unwrap_or(""), halves.next().unwrap_or(""));
        let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "!#$&-^_.+".contains(c));
        ok(a) && ok(b)
    });
    given.unwrap_or_else(|| mime_of_name(filename).to_string())
}

fn attachment_entity(att: &Attachment, inline: bool, depth: usize, boundaries: &mut u32) -> Option<Entity> {
    let disposition = if inline { "inline" } else { "attachment" };
    let filename = att.filename.trim();
    let mut headers = Vec::new();
    let body = match &att.body {
        AttachmentBody::Bytes(bytes) => {
            let mime = clean_mime_type(att.mime_type.as_deref(), filename);
            if filename.is_empty() {
                headers.push(format!("Content-Type: {mime}"));
                headers.push(format!("Content-Disposition: {disposition}"));
            } else {
                headers.push(format!("Content-Type: {mime};\r\n {}", name_param(filename)));
                headers.push(format!("Content-Disposition: {disposition};\r\n {}", filename_param(filename)));
            }
            headers.push("Content-Transfer-Encoding: base64".into());
            base64_lines(bytes)
        }
        AttachmentBody::Message(inner) => {
            if depth + 1 > MAX_EMBED_DEPTH {
                return None;
            }
            let raw = build_at(inner, depth + 1, boundaries);
            headers.push("Content-Type: message/rfc822".into());
            if filename.is_empty() {
                headers.push("Content-Disposition: attachment".into());
            } else {
                headers.push(format!("Content-Disposition: attachment;\r\n {}", filename_param(filename)));
            }
            headers.push(format!("Content-Transfer-Encoding: {}", if raw.is_ascii() { "7bit" } else { "8bit" }));
            let mut raw = raw;
            if !raw.ends_with(b"\r\n") {
                raw.extend_from_slice(b"\r\n");
            }
            raw
        }
    };
    let cid = att.content_id.as_deref().map(header_safe);
    if let Some(cid) = cid.as_deref().map(|c| c.trim().trim_start_matches('<').trim_end_matches('>')).filter(|c| !c.is_empty()) {
        headers.push(format!("Content-ID: <{cid}>"));
    }
    Some(Entity { headers, body })
}

/// Whether `html` refers to `cid` (`cid:<id>`, case-insensitive).
fn references_cid(html: &str, cid: &str) -> bool {
    let cid = cid.trim().trim_start_matches('<').trim_end_matches('>');
    !cid.is_empty() && html.to_ascii_lowercase().contains(&format!("cid:{}", cid.to_ascii_lowercase()))
}

fn body_entity(parts: &MessageParts, depth: usize, boundaries: &mut u32) -> Entity {
    let text = parts.text.as_deref().filter(|t| !t.is_empty());
    let html = parts.html.as_deref().filter(|h| !h.is_empty());
    let mut main = match (text, html) {
        (Some(t), Some(h)) => multipart("alternative", vec![text_entity("plain", t), text_entity("html", h)], boundaries),
        (None, Some(h)) => text_entity("html", h),
        (Some(t), None) => text_entity("plain", t),
        (None, None) => Entity {
            headers: vec!["Content-Type: text/plain; charset=utf-8".into(), "Content-Transfer-Encoding: 7bit".into()],
            body: Vec::new(),
        },
    };

    let mut inline = Vec::new();
    let mut regular = Vec::new();
    for att in &parts.attachments {
        let is_inline = matches!(att.body, AttachmentBody::Bytes(_))
            && html.zip(att.content_id.as_deref()).is_some_and(|(h, cid)| references_cid(h, cid));
        if is_inline {
            inline.push(att);
        } else {
            regular.push(att);
        }
    }
    if !inline.is_empty() {
        let mut children = vec![main];
        children.extend(inline.iter().filter_map(|a| attachment_entity(a, true, depth, boundaries)));
        main = multipart("related", children, boundaries);
    }
    let mut extra: Vec<Entity> = Vec::new();
    if let Some(rtf) = parts.rtf.as_deref().filter(|r| !r.is_empty()) {
        extra.push(Entity {
            headers: vec![
                "Content-Type: application/rtf;\r\n name=\"body.rtf\"".into(),
                "Content-Disposition: attachment;\r\n filename=\"body.rtf\"".into(),
                "Content-Transfer-Encoding: base64".into(),
            ],
            body: base64_lines(rtf),
        });
    }
    extra.extend(regular.iter().filter_map(|a| attachment_entity(a, false, depth, boundaries)));
    if extra.is_empty() {
        return main;
    }
    let mut children = vec![main];
    children.extend(extra);
    multipart("mixed", children, boundaries)
}
