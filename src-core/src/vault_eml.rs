//! The app's vault file format and its one light parser (spec 2026-09-14 §5.1). Shared by the app's maildir commands and the daemon's search index.
use std::path::Path;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MaildirAddress {
    pub name: Option<String>,
    pub address: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LightAttachment {
    pub filename: Option<String>,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "contentDisposition")]
    pub content_disposition: Option<String>,
    pub size: usize,
    #[serde(rename = "contentId")]
    pub content_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LightEmail {
    pub uid: u32,
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    pub subject: String,
    pub from: MaildirAddress,
    pub to: Vec<MaildirAddress>,
    pub cc: Vec<MaildirAddress>,
    pub bcc: Vec<MaildirAddress>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<MaildirAddress>,
    pub date: Option<String>,
    pub flags: Vec<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<LightAttachment>,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
    #[serde(rename = "isArchived")]
    pub is_archived: bool,
    #[serde(flatten)]
    pub meta: HeaderMeta,
}

/// The headers the header sync row carries beyond the envelope: what the
/// sender-auth shield, the BIMI logo and Unsubscribe read. A search hit or a
/// vault read has no sync row behind it, so the message carries its own.
/// Same JSON names as `imap::EmailHeader`; absent when the message has none.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct HeaderMeta {
    #[serde(rename = "authenticationResults", default, skip_serializing_if = "Option::is_none")]
    pub authentication_results: Option<String>,
    /// `a=`, `d=`, `s=` of the DKIM-Signature (`dkim::signature_summary`).
    #[serde(rename = "dkimSignature", default, skip_serializing_if = "Option::is_none")]
    pub dkim_signature: Option<String>,
    #[serde(rename = "returnPath", default, skip_serializing_if = "Option::is_none")]
    pub return_path: Option<String>,
    #[serde(rename = "listId", default, skip_serializing_if = "Option::is_none")]
    pub list_id: Option<String>,
    #[serde(rename = "listUnsubscribe", default, skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe: Option<String>,
    #[serde(rename = "listUnsubscribePost", default, skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe_post: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precedence: Option<String>,
}

impl HeaderMeta {
    pub fn from_headers(headers: &[mailparse::MailHeader]) -> Self {
        let get = |name: &str| headers.iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value().trim().to_string())
            .filter(|v| !v.is_empty());
        HeaderMeta {
            authentication_results: get("Authentication-Results"),
            dkim_signature: get("DKIM-Signature").and_then(|v| crate::dkim::signature_summary(&v)),
            return_path: get("Return-Path"),
            list_id: get("List-Id"),
            list_unsubscribe: get("List-Unsubscribe"),
            list_unsubscribe_post: get("List-Unsubscribe-Post"),
            precedence: get("Precedence"),
        }
    }
}

pub use crate::maildir::parse_flags_from_filename;

pub use crate::maildir::find_by_uid as find_file_by_uid;

// Parse address structure before decoding encoded words: a decoded display
// name may contain a comma that is not a recipient separator.
fn address_header(headers: &[mailparse::MailHeader<'_>], name: &str) -> Vec<MaildirAddress> {
    let Some(header) = headers.iter().find(|h| h.get_key().eq_ignore_ascii_case(name)) else { return Vec::new() };
    match mailparse::addrparse_header(header) {
        Ok(addresses) => addresses.iter().flat_map(|address| match address {
            mailparse::MailAddr::Single(info) => vec![MaildirAddress { name: info.display_name.clone(), address: info.addr.clone() }],
            mailparse::MailAddr::Group(group) => group.addrs.iter().map(|info| MaildirAddress { name: info.display_name.clone(), address: info.addr.clone() }).collect(),
        }).collect(),
        Err(_) => parse_address_str(&header.get_value()),
    }
}

pub fn parse_address_str(header_value: &str) -> Vec<MaildirAddress> {
    match mailparse::addrparse(header_value) {
        Ok(addrs) => {
            addrs.iter().flat_map(|a| match a {
                mailparse::MailAddr::Single(info) => {
                    vec![MaildirAddress {
                        name: info.display_name.clone(),
                        address: info.addr.clone(),
                    }]
                }
                mailparse::MailAddr::Group(group) => {
                    group.addrs.iter().map(|info| MaildirAddress {
                        name: info.display_name.clone(),
                        address: info.addr.clone(),
                    }).collect()
                }
            }).collect()
        }
        Err(_) => {
            if !header_value.trim().is_empty() {
                vec![MaildirAddress { name: None, address: header_value.trim().to_string() }]
            } else {
                Vec::new()
            }
        }
    }
}

pub fn walk_mime_parts_light(
    part: &mailparse::ParsedMail,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<LightAttachment>,
) {
    let content_type = part.ctype.mimetype.to_lowercase();

    if !part.subparts.is_empty() {
        for sub in &part.subparts {
            walk_mime_parts_light(sub, text_body, html_body, attachments);
        }
        return;
    }

    let disposition = part.get_content_disposition();
    let is_attachment = disposition.disposition == mailparse::DispositionType::Attachment;
    let is_inline_non_text = disposition.disposition == mailparse::DispositionType::Inline
        && !content_type.starts_with("text/");

    if is_attachment || is_inline_non_text {
        let size = part.get_body_raw().map(|b| b.len()).unwrap_or(0);
        let filename = crate::mime::attachment_filename(part);
        let content_id = part.headers.iter()
            .find(|h| h.get_key().eq_ignore_ascii_case("Content-ID"))
            .map(|h| h.get_value());

        attachments.push(LightAttachment {
            filename,
            content_type: content_type.clone(),
            content_disposition: Some(format!("{:?}", disposition.disposition)),
            size,
            content_id,
        });
    } else if content_type == "text/plain" && text_body.is_none() {
        *text_body = crate::mime::body_text(part).ok();
    } else if content_type == "text/html" && html_body.is_none() {
        *html_body = crate::mime::body_text(part).ok();
    }
}

pub fn collect_attachment_parts<'a>(
    part: &'a mailparse::ParsedMail<'a>,
    out: &mut Vec<&'a mailparse::ParsedMail<'a>>,
) {
    if !part.subparts.is_empty() {
        for sub in &part.subparts {
            collect_attachment_parts(sub, out);
        }
        return;
    }
    let disposition = part.get_content_disposition();
    let ct = part.ctype.mimetype.to_lowercase();
    let is_attachment = disposition.disposition == mailparse::DispositionType::Attachment;
    let is_inline_non_text = disposition.disposition == mailparse::DispositionType::Inline
        && !ct.starts_with("text/");
    if is_attachment || is_inline_non_text {
        out.push(part);
    }
}

/// Check if any attachment is a "real" attachment (not an inline embedded image
/// or tracking pixel). Mirrors the JS-side `hasRealAttachments` logic.
pub fn is_real_attachment(
    content_type: &str,
    content_id: &Option<String>,
    filename: &Option<String>,
    size: usize,
    html: Option<&str>,
) -> bool {
    let ct = content_type.to_lowercase();
    // An S/MIME signature: the reader says who signed (`crate::smime`).
    if ct.starts_with(crate::smime::SIGNATURE_MIME) || ct.starts_with("application/x-pkcs7-signature") {
        return false;
    }
    // Non-image types are always real attachments
    if !ct.starts_with("image/") {
        return true;
    }
    // Inline image with Content-ID referenced in the HTML body → embedded, not real
    if let Some(ref cid) = content_id {
        if let Some(html_body) = html {
            let bare_cid = cid.trim_start_matches('<').trim_end_matches('>');
            if html_body.contains(&format!("cid:{}", bare_cid)) {
                return false;
            }
        }
    }
    // Tiny unnamed image → tracking pixel
    if filename.is_none() && size < 5000 {
        return false;
    }
    true
}

pub fn has_real_attachments(attachments: &[LightAttachment], html: Option<&str>) -> bool {
    attachments.iter().any(|att| {
        is_real_attachment(&att.content_type, &att.content_id, &att.filename, att.size, html)
    })
}

pub fn parse_eml_bytes_light(raw: &[u8], uid: u32, flags: Vec<String>) -> Result<LightEmail, String> {
    let parsed = mailparse::parse_mail(raw)
        .map_err(|e| format!("Failed to parse email: {}", e))?;

    let headers = &parsed.headers;
    let get_header = |name: &str| -> Option<String> {
        headers.iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
    };

    let subject = get_header("Subject").unwrap_or_else(|| "(No Subject)".to_string());
    let message_id = get_header("Message-ID");
    let date = get_header("Date");

    let from_addrs = address_header(headers, "From");
    let from = from_addrs.into_iter().next().unwrap_or(MaildirAddress {
        name: Some("Unknown".to_string()),
        address: crate::imap::NO_SENDER.to_string(),
    });

    let to = address_header(headers, "To");
    let cc = address_header(headers, "Cc");
    let bcc = address_header(headers, "Bcc");
    let reply_to = address_header(headers, "Reply-To");

    let mut text_body: Option<String> = None;
    let mut html_body: Option<String> = None;
    let mut attachments: Vec<LightAttachment> = Vec::new();

    walk_mime_parts_light(&parsed, &mut text_body, &mut html_body, &mut attachments);

    let is_archived = flags.iter().any(|f| f == "archived");
    let has_attachments = has_real_attachments(&attachments, html_body.as_deref());

    Ok(LightEmail {
        uid,
        message_id,
        subject,
        from,
        to,
        cc,
        bcc,
        reply_to,
        date,
        flags,
        text: text_body,
        html: html_body,
        attachments,
        has_attachments,
        is_archived,
        meta: HeaderMeta::from_headers(headers),
    })
}

/// The list preview of a body: its first 150 chars, line breaks flattened.
/// No text part (or a blank one): the HTML part's text, whitespace folded.
/// Shared by the archive runner's reply and the vault registry's light rows.
pub fn preview_snippet(text: Option<&str>, html: Option<&str>) -> String {
    let snippet = crate::search_index::text::text_part_text(text.unwrap_or("")).chars().take(150).collect::<String>().replace('\n', " ").replace('\r', "");
    match html {
        Some(html) if snippet.trim().is_empty() => {
            crate::search_index::text::html_to_text(html).split_whitespace().collect::<Vec<_>>().join(" ").chars().take(150).collect()
        }
        _ => snippet,
    }
}

/// The vault registry's stored row for one message: `LightEmail` without
/// `text`, `html` and `flags` (the index's `row_json` shape), plus `snippet`.
/// Flags are not stored because the file name carries them; the reader stamps
/// `flags` and `isArchived` from the current name. `None` when it is not mail.
pub fn light_row_json(raw: &[u8], uid: u32) -> Option<String> {
    let email = parse_eml_bytes_light(raw, uid, Vec::new()).ok()?;
    let snippet = preview_snippet(email.text.as_deref(), email.html.as_deref());
    let mut row = serde_json::to_value(&email).ok()?;
    let obj = row.as_object_mut()?;
    for k in ["text", "html", "flags"] {
        obj.remove(k);
    }
    obj.insert("snippet".into(), snippet.into());
    serde_json::to_string(&row).ok()
}

/// Read and light-parse `uid` from `hint`, a path the caller already knows
/// (a listing, an index row). If there is no hint or it no longer reads, look
/// the uid up once in `cur_dir`. A file that reads but does not parse is `None`.
pub fn read_light_at(cur_dir: &Path, uid: u32, hint: Option<&Path>) -> Option<LightEmail> {
    let read = |path: &Path| -> Option<(Vec<u8>, String)> {
        Some((std::fs::read(path).ok()?, path.file_name()?.to_string_lossy().into_owned()))
    };
    // ponytail: a rename after the listing leaves a stale path; only a failed read pays one rescan
    let (raw, name) = match hint.and_then(read) {
        Some(hit) => hit,
        None => read(&find_file_by_uid(cur_dir, uid)?)?,
    };
    let raw = crate::pgp::readable(cur_dir, uid, raw);
    parse_eml_bytes_light(&raw, uid, parse_flags_from_filename(&name)).ok()
}

pub fn part_filename(part: &mailparse::ParsedMail) -> String {
    crate::mime::attachment_filename(part)
        .unwrap_or_else(|| "attachment".to_string())
}

// ── Full parse (base64 content, whole message) ──────────────────────────────
// Moved verbatim from src-tauri/src/main.rs:1750-1786, 2068-2187 (Task 2.2 Step
// 1). Used by `maildir_read`, whose viewer wants the full body plus attachment
// bytes; every other reader uses the light parser above.

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MaildirAttachment {
    pub filename: Option<String>,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "contentDisposition")]
    pub content_disposition: Option<String>,
    pub size: usize,
    #[serde(rename = "contentId")]
    pub content_id: Option<String>,
    pub content: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ParsedEmail {
    pub uid: u32,
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    pub subject: String,
    pub from: MaildirAddress,
    pub to: Vec<MaildirAddress>,
    pub cc: Vec<MaildirAddress>,
    pub bcc: Vec<MaildirAddress>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<MaildirAddress>,
    pub date: Option<String>,
    pub flags: Vec<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<MaildirAttachment>,
    #[serde(rename = "rawSource")]
    pub raw_source: String,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
    #[serde(rename = "isArchived")]
    pub is_archived: bool,
}

pub fn walk_mime_parts(
    part: &mailparse::ParsedMail,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<MaildirAttachment>,
) {
    let content_type = part.ctype.mimetype.to_lowercase();

    if !part.subparts.is_empty() {
        for sub in &part.subparts {
            walk_mime_parts(sub, text_body, html_body, attachments);
        }
        return;
    }

    // Leaf part
    let disposition = part.get_content_disposition();
    let is_attachment = disposition.disposition == mailparse::DispositionType::Attachment;
    let is_inline_non_text = disposition.disposition == mailparse::DispositionType::Inline
        && !content_type.starts_with("text/");

    if is_attachment || is_inline_non_text {
        if let Ok(body) = part.get_body_raw() {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&body);
            let filename = crate::mime::attachment_filename(part);
            let content_id = part.headers.iter()
                .find(|h| h.get_key().eq_ignore_ascii_case("Content-ID"))
                .map(|h| h.get_value());

            attachments.push(MaildirAttachment {
                filename,
                content_type: content_type.clone(),
                content_disposition: Some(format!("{:?}", disposition.disposition)),
                size: body.len(),
                content_id,
                content: b64,
            });
        }
    } else if content_type == "text/plain" && text_body.is_none() {
        *text_body = crate::mime::body_text(part).ok();
    } else if content_type == "text/html" && html_body.is_none() {
        *html_body = crate::mime::body_text(part).ok();
    }
}

pub fn has_real_attachments_full(attachments: &[MaildirAttachment], html: Option<&str>) -> bool {
    attachments.iter().any(|att| {
        is_real_attachment(&att.content_type, &att.content_id, &att.filename, att.size, html)
    })
}

pub fn parse_eml_bytes(raw: &[u8], uid: u32, flags: Vec<String>) -> Result<ParsedEmail, String> {
    let parsed = mailparse::parse_mail(raw)
        .map_err(|e| format!("Failed to parse email: {}", e))?;

    let headers = &parsed.headers;
    let get_header = |name: &str| -> Option<String> {
        headers.iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
    };

    let subject = get_header("Subject").unwrap_or_else(|| "(No Subject)".to_string());
    let message_id = get_header("Message-ID");
    let date = get_header("Date");

    let from_addrs = address_header(headers, "From");
    let from = from_addrs.into_iter().next().unwrap_or(MaildirAddress {
        name: Some("Unknown".to_string()),
        address: crate::imap::NO_SENDER.to_string(),
    });

    let to = address_header(headers, "To");
    let cc = address_header(headers, "Cc");
    let bcc = address_header(headers, "Bcc");
    let reply_to = address_header(headers, "Reply-To");

    let mut text_body: Option<String> = None;
    let mut html_body: Option<String> = None;
    let mut attachments: Vec<MaildirAttachment> = Vec::new();

    walk_mime_parts(&parsed, &mut text_body, &mut html_body, &mut attachments);

    let is_archived = flags.iter().any(|f| f == "archived");
    let has_attachments = has_real_attachments_full(&attachments, html_body.as_deref());

    use base64::Engine;
    let raw_source = base64::engine::general_purpose::STANDARD.encode(raw);

    Ok(ParsedEmail {
        uid,
        message_id,
        subject,
        from,
        to,
        cc,
        bcc,
        reply_to,
        date,
        flags,
        text: text_body,
        html: html_body,
        attachments,
        raw_source,
        has_attachments,
        is_archived,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_smime_signature_is_no_attachment() {
        assert!(!is_real_attachment("application/pkcs7-signature", &None, &Some("smime.p7s".into()), 5000, None));
        assert!(!is_real_attachment("application/x-pkcs7-signature", &None, &Some("smime.p7s".into()), 5000, None));
        assert!(is_real_attachment("application/pkcs7-mime", &None, &Some("smime.p7m".into()), 5000, None));
    }

    #[test]
    fn a_text_part_holding_html_source_previews_as_its_text() {
        let raw = "From: EMSI <a@x.test>\r\nSubject: Priminimas nuo\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n<html>\r\n<head>\r\n<style type=\"text/css\">\r\nhtml, body { background-color: #fbfbfb; }\r\n.bg-white { background: #fff; }\r\n</style>\r\n</head>\r\n<body><p>Primename apie mokejima</p></body>\r\n</html>\r\n";
        let row: serde_json::Value = serde_json::from_str(&light_row_json(raw.as_bytes(), 1).unwrap()).unwrap();
        assert_eq!(row["snippet"], "Primename apie mokejima");
    }

    #[test]
    fn an_html_only_light_row_previews_the_html_text() {
        let raw = "From: A <a@x.test>\r\nSubject: Hi\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><head><style>p{color:red}</style></head><body><p>Hello</p>\r\n\r\n<p>  world</p></body></html>\r\n";
        let row: serde_json::Value = serde_json::from_str(&light_row_json(raw.as_bytes(), 1).unwrap()).unwrap();
        assert_eq!(row["snippet"], "Hello world");
    }

    #[test]
    fn a_light_row_has_no_body_or_flags_and_carries_the_snippet() {
        let long = "x".repeat(200);
        let raw = format!("From: A <a@x.test>\r\nSubject: Hi\r\n\r\nline one\r\nline two {long}");
        let row: serde_json::Value = serde_json::from_str(&light_row_json(raw.as_bytes(), 7).unwrap()).unwrap();
        assert_eq!(row["uid"], 7);
        assert_eq!(row["subject"], "Hi");
        for k in ["text", "html", "flags"] {
            assert!(row.get(k).is_none(), "{k} stays out of the stored row");
        }
        let snippet = row["snippet"].as_str().unwrap();
        assert!(snippet.starts_with("line one line two"), "{snippet}");
        assert!(!snippet.contains('\r') && !snippet.contains('\n'));
        assert!(snippet.chars().count() <= 150);
        // 150 chars are taken first, so the stripped `\r` counted toward them.
        let flat = preview_snippet(Some(&format!("a\r\nb{long}")), None);
        assert_eq!(flat, format!("a b{}", "x".repeat(146)));
        assert_eq!(preview_snippet(None, None), "");
    }

    // A search hit and a vault read have no header sync row behind them, so
    // the message itself has to carry what the shield, BIMI and Unsubscribe
    // read. Same names the header sync row uses.
    #[test]
    fn a_light_parse_carries_the_sender_auth_and_list_headers() {
        let raw = b"From: Brand <news@brand.test>\r\n\
Authentication-Results: mx.test; dkim=pass; dmarc=pass header.from=brand.test\r\n\
Return-Path: <bounce@brand.test>\r\n\
List-Id: Brand News <news.brand.test>\r\n\
List-Unsubscribe: <mailto:leave@brand.test>\r\n\
List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\
Precedence: bulk\r\n\
Subject: Hi\r\n\r\nbody";
        let email = serde_json::to_value(parse_eml_bytes_light(raw, 3, Vec::new()).unwrap()).unwrap();
        assert_eq!(email["authenticationResults"], "mx.test; dkim=pass; dmarc=pass header.from=brand.test");
        assert_eq!(email["returnPath"], "<bounce@brand.test>");
        assert_eq!(email["listId"], "Brand News <news.brand.test>");
        assert_eq!(email["listUnsubscribe"], "<mailto:leave@brand.test>");
        assert_eq!(email["listUnsubscribePost"], "List-Unsubscribe=One-Click");
        assert_eq!(email["precedence"], "bulk");
        let row: serde_json::Value = serde_json::from_str(&light_row_json(raw, 3).unwrap()).unwrap();
        assert_eq!(row["authenticationResults"], email["authenticationResults"], "the index row carries it too");

        let bare = serde_json::to_value(parse_eml_bytes_light(PLAIN_EMAIL, 1, Vec::new()).unwrap()).unwrap();
        for k in ["authenticationResults", "returnPath", "listId", "listUnsubscribe", "listUnsubscribePost", "precedence"] {
            assert!(bare.get(k).is_none(), "{k} absent when the message has none");
        }
        // A row stored before these fields existed still reads back.
        let old: LightEmail = serde_json::from_value(serde_json::json!({
            "uid": 1, "messageId": null, "subject": "s", "from": {"name": null, "address": "a@x.test"},
            "to": [], "cc": [], "bcc": [], "replyTo": [], "date": null, "flags": [], "text": null, "html": null,
            "attachments": [], "hasAttachments": false, "isArchived": false,
        })).unwrap();
        assert!(old.meta.authentication_results.is_none());
    }

    #[test]
    fn a_light_parse_carries_the_dkim_summary_not_the_signature() {
        let raw = b"From: Brand <news@brand.test>\r\n\
DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=k1; bh=abc=; b=zzz=\r\n\
Subject: Hi\r\n\r\nbody";
        let email = serde_json::to_value(parse_eml_bytes_light(raw, 3, Vec::new()).unwrap()).unwrap();
        assert_eq!(email["dkimSignature"], "a=rsa-sha256; d=brand.test; s=k1");
        assert!(!email.to_string().contains("zzz"), "the signature itself is not stored");
        let row: serde_json::Value = serde_json::from_str(&light_row_json(raw, 3).unwrap()).unwrap();
        assert_eq!(row["dkimSignature"], "a=rsa-sha256; d=brand.test; s=k1");
        let bare = serde_json::to_value(parse_eml_bytes_light(PLAIN_EMAIL, 1, Vec::new()).unwrap()).unwrap();
        assert!(bare.get("dkimSignature").is_none());
    }

    #[test]
    fn a_vault_file_name_reports_its_flags_by_both_names() {
        use crate::maildir::INFO_PREFIX;
        assert_eq!(parse_flags_from_filename(&format!("12{INFO_PREFIX}AS.eml")), vec!["archived", "seen", "\\Seen"]);
        assert_eq!(parse_flags_from_filename(&format!("12{INFO_PREFIX}A")), vec!["archived"]);
        assert_eq!(parse_flags_from_filename(&format!("12{INFO_PREFIX}FRS")), vec!["flagged", "replied", "seen", "\\Seen", "\\Flagged", "\\Answered"]);
    }

    // -- Fixtures --

    const PLAIN_EMAIL: &[u8] = b"From: alice@example.com\r\n\
Subject: Hello\r\n\
Date: Wed, 19 Feb 2026 10:00:00 +0000\r\n\
Content-Type: text/plain\r\n\
\r\n\
Hello, World!";

    const HTML_EMAIL: &[u8] = b"From: alice@example.com\r\n\
Subject: Hello HTML\r\n\
Content-Type: text/html\r\n\
\r\n\
<p>Hello</p>";

    fn multipart_with_attachment() -> Vec<u8> {
        b"From: bob@example.com\r\n\
Subject: With attachment\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"BOUNDARY\"\r\n\
\r\n\
--BOUNDARY\r\n\
Content-Type: text/plain\r\n\
\r\n\
Body text\r\n\
--BOUNDARY\r\n\
Content-Type: application/pdf; name=\"report.pdf\"\r\n\
Content-Disposition: attachment; filename=\"report.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
JVBERi0xLjQK\r\n\
--BOUNDARY--\r\n".to_vec()
    }

    fn multipart_with_inline_image() -> Vec<u8> {
        b"From: carol@example.com\r\n\
Subject: Inline image\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/related; boundary=\"RELBOUND\"\r\n\
\r\n\
--RELBOUND\r\n\
Content-Type: text/html\r\n\
\r\n\
<html><body><img src=\"cid:logo123\"></body></html>\r\n\
--RELBOUND\r\n\
Content-Type: image/png\r\n\
Content-ID: <logo123>\r\n\
Content-Disposition: inline\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgo=\r\n\
--RELBOUND--\r\n".to_vec()
    }

    fn multipart_mixed_and_inline() -> Vec<u8> {
        b"From: dave@example.com\r\n\
Subject: Mixed attachments\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"MIX\"\r\n\
\r\n\
--MIX\r\n\
Content-Type: text/plain\r\n\
\r\n\
See attached.\r\n\
--MIX\r\n\
Content-Type: image/jpeg\r\n\
Content-Disposition: inline\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
/9j/4AAQ\r\n\
--MIX\r\n\
Content-Type: application/zip; name=\"archive.zip\"\r\n\
Content-Disposition: attachment; filename=\"archive.zip\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
UEsFBg==\r\n\
--MIX--\r\n".to_vec()
    }

    fn multipart_two_attachments() -> Vec<u8> {
        b"From: eve@example.com\r\n\
Subject: Two attachments\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"TWO\"\r\n\
\r\n\
--TWO\r\n\
Content-Type: text/html\r\n\
\r\n\
<p>Please review</p>\r\n\
--TWO\r\n\
Content-Type: application/pdf; name=\"doc1.pdf\"\r\n\
Content-Disposition: attachment; filename=\"doc1.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
JVBERi0xLjQK\r\n\
--TWO\r\n\
Content-Type: image/png; name=\"screenshot.png\"\r\n\
Content-Disposition: attachment; filename=\"screenshot.png\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgo=\r\n\
--TWO--\r\n".to_vec()
    }

    fn eml(subject: &str) -> Vec<u8> {
        format!("From: A <a@x.test>\r\nTo: b@x.test\r\nSubject: {subject}\r\nMessage-ID: <{subject}@x.test>\r\nDate: Sat, 12 Sep 2026 10:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nbody of {subject}\r\n").into_bytes()
    }

    // -----------------------------------------------------------------------
    // parse_eml_bytes_light — basic fields
    // -----------------------------------------------------------------------

    #[test]
    fn light_parse_plain_email_fields() {
        let email = parse_eml_bytes_light(PLAIN_EMAIL, 42, vec![]).unwrap();
        assert_eq!(email.uid, 42);
        assert_eq!(email.subject, "Hello");
        assert_eq!(email.from.address, "alice@example.com");
        assert_eq!(email.text.as_deref(), Some("Hello, World!"));
        assert!(email.html.is_none());
    }

    #[test]
    fn light_parse_html_email() {
        let email = parse_eml_bytes_light(HTML_EMAIL, 1, vec![]).unwrap();
        assert!(email.html.is_some());
        assert!(email.html.unwrap().contains("<p>Hello</p>"));
    }

    // -----------------------------------------------------------------------
    // parse_eml_bytes_light — attachment detection
    // -----------------------------------------------------------------------

    #[test]
    fn light_parse_no_attachments_plain() {
        let email = parse_eml_bytes_light(PLAIN_EMAIL, 1, vec![]).unwrap();
        assert!(!email.has_attachments);
        assert!(email.attachments.is_empty());
    }

    #[test]
    fn light_parse_detects_attachment() {
        let raw = multipart_with_attachment();
        let email = parse_eml_bytes_light(&raw, 2, vec![]).unwrap();
        assert!(email.has_attachments);
        assert_eq!(email.attachments.len(), 1);
        assert_eq!(email.attachments[0].filename.as_deref(), Some("report.pdf"));
        assert_eq!(email.attachments[0].content_type, "application/pdf");
        assert!(email.attachments[0].size > 0);
    }

    #[test]
    fn light_parse_detects_inline_non_text() {
        let raw = multipart_with_inline_image();
        let email = parse_eml_bytes_light(&raw, 3, vec![]).unwrap();
        // Inline image referenced via cid: in HTML should NOT set has_attachments
        assert!(!email.has_attachments, "Embedded inline image should not count as attachment");
        // But the attachment metadata should still be present for the viewer
        assert_eq!(email.attachments.len(), 1);
        assert_eq!(email.attachments[0].content_type, "image/png");
        assert!(email.attachments[0].content_id.is_some());
    }

    #[test]
    fn light_parse_mixed_inline_and_attachment() {
        let raw = multipart_mixed_and_inline();
        let email = parse_eml_bytes_light(&raw, 4, vec![]).unwrap();
        assert!(email.has_attachments);
        assert_eq!(email.attachments.len(), 2); // inline jpeg + attached zip
        let filenames: Vec<_> = email.attachments.iter().map(|a| a.filename.as_deref()).collect();
        assert!(filenames.contains(&Some("archive.zip")));
    }

    #[test]
    fn light_parse_two_attachments() {
        let raw = multipart_two_attachments();
        let email = parse_eml_bytes_light(&raw, 5, vec![]).unwrap();
        assert!(email.has_attachments);
        assert_eq!(email.attachments.len(), 2);
        let names: Vec<_> = email.attachments.iter()
            .filter_map(|a| a.filename.as_deref())
            .collect();
        assert!(names.contains(&"doc1.pdf"));
        assert!(names.contains(&"screenshot.png"));
    }

    // -----------------------------------------------------------------------
    // Light attachment metadata — no binary content
    // -----------------------------------------------------------------------

    #[test]
    fn light_attachment_has_no_content_field() {
        // LightAttachment struct has no `content` field — this is a compile-time
        // guarantee, but we verify the JSON representation also omits it.
        let raw = multipart_with_attachment();
        let email = parse_eml_bytes_light(&raw, 6, vec![]).unwrap();
        let json = serde_json::to_value(&email.attachments[0]).unwrap();
        assert!(json.get("content").is_none(), "LightAttachment should not have content");
        assert!(json.get("contentType").is_some(), "LightAttachment should have contentType");
        assert!(json.get("filename").is_some());
        assert!(json.get("size").is_some());
    }

    // -----------------------------------------------------------------------
    // collect_attachment_parts — on-demand single attachment fetch
    // -----------------------------------------------------------------------

    #[test]
    fn collect_parts_matches_light_count() {
        let raw = multipart_two_attachments();
        let parsed = mailparse::parse_mail(&raw).unwrap();
        let mut parts = Vec::new();
        collect_attachment_parts(&parsed, &mut parts);
        // Should find same count as walk_mime_parts_light
        let email = parse_eml_bytes_light(&raw, 1, vec![]).unwrap();
        assert_eq!(parts.len(), email.attachments.len());
    }

    #[test]
    fn collect_parts_empty_for_plain() {
        let parsed = mailparse::parse_mail(PLAIN_EMAIL).unwrap();
        let mut parts = Vec::new();
        collect_attachment_parts(&parsed, &mut parts);
        assert!(parts.is_empty());
    }

    // -----------------------------------------------------------------------
    // Flags parsing
    // -----------------------------------------------------------------------

    #[test]
    fn light_parse_archived_flag() {
        let email = parse_eml_bytes_light(PLAIN_EMAIL, 1, vec!["archived".to_string()]).unwrap();
        assert!(email.is_archived);
    }

    #[test]
    fn light_parse_not_archived_by_default() {
        let email = parse_eml_bytes_light(PLAIN_EMAIL, 1, vec![]).unwrap();
        assert!(!email.is_archived);
    }

    // ── is_real_attachment tests ────────────────────────────────────────

    #[test]
    fn real_attachment_pdf() {
        assert!(is_real_attachment("application/pdf", &None, &Some("report.pdf".into()), 10000, None));
    }

    #[test]
    fn real_attachment_zip() {
        assert!(is_real_attachment("application/zip", &None, &Some("archive.zip".into()), 50000, None));
    }

    #[test]
    fn inline_image_with_cid_referenced_in_html() {
        let cid = Some("<logo123>".to_string());
        let html = Some(r#"<html><body><img src="cid:logo123"></body></html>"#);
        assert!(!is_real_attachment("image/png", &cid, &Some("logo.png".into()), 15000, html));
    }

    #[test]
    fn inline_image_with_cid_not_in_html() {
        let cid = Some("<logo123>".to_string());
        let html = Some("<html><body><p>No images</p></body></html>");
        assert!(is_real_attachment("image/png", &cid, &Some("logo.png".into()), 15000, html));
    }

    #[test]
    fn inline_image_with_cid_no_html_body() {
        let cid = Some("<logo123>".to_string());
        assert!(is_real_attachment("image/png", &cid, &Some("logo.png".into()), 15000, None));
    }

    #[test]
    fn tracking_pixel_tiny_unnamed_image() {
        assert!(!is_real_attachment("image/gif", &None, &None, 43, None));
    }

    #[test]
    fn tracking_pixel_boundary() {
        // Just under 5000 — still a tracking pixel
        assert!(!is_real_attachment("image/png", &None, &None, 4999, None));
        // At 5000 — counts as real
        assert!(is_real_attachment("image/png", &None, &None, 5000, None));
    }

    #[test]
    fn named_inline_image_no_cid() {
        // Has filename but no Content-ID → user-attached image, counts as real
        assert!(is_real_attachment("image/jpeg", &None, &Some("photo.jpg".into()), 50000, Some("<p>hello</p>")));
    }

    #[test]
    fn non_image_inline_always_real() {
        // Even with Content-ID, non-image types are always real attachments
        let cid = Some("<doc1>".to_string());
        assert!(is_real_attachment("application/pdf", &cid, &Some("doc.pdf".into()), 10000, Some("<p>hello</p>")));
    }

    // ── has_real_attachments integration tests ─────────────────────────

    #[test]
    fn has_real_attachments_mixed_inline_and_real() {
        let attachments = vec![
            LightAttachment {
                filename: Some("logo.png".into()),
                content_type: "image/png".into(),
                content_disposition: Some("Inline".into()),
                size: 15000,
                content_id: Some("<logo1>".into()),
            },
            LightAttachment {
                filename: Some("report.pdf".into()),
                content_type: "application/pdf".into(),
                content_disposition: Some("Attachment".into()),
                size: 102400,
                content_id: None,
            },
        ];
        let html = Some(r#"<img src="cid:logo1">"#);
        assert!(has_real_attachments(&attachments, html));
    }

    #[test]
    fn has_real_attachments_only_embedded_images() {
        let attachments = vec![
            LightAttachment {
                filename: Some("banner.png".into()),
                content_type: "image/png".into(),
                content_disposition: Some("Inline".into()),
                size: 20000,
                content_id: Some("<banner>".into()),
            },
        ];
        let html = Some(r#"<img src="cid:banner">"#);
        assert!(!has_real_attachments(&attachments, html));
    }

    #[test]
    fn has_real_attachments_only_tracking_pixel() {
        let attachments = vec![
            LightAttachment {
                filename: None,
                content_type: "image/gif".into(),
                content_disposition: Some("Inline".into()),
                size: 43,
                content_id: None,
            },
        ];
        assert!(!has_real_attachments(&attachments, Some("<p>hello</p>")));
    }

    #[test]
    fn eml_with_inline_image_has_attachments_false() {
        let raw = b"From: sender@test.com\r\n\
            To: rcpt@test.com\r\n\
            Subject: Inline image test\r\n\
            MIME-Version: 1.0\r\n\
            Content-Type: multipart/related; boundary=\"boundary1\"\r\n\
            \r\n\
            --boundary1\r\n\
            Content-Type: text/html; charset=\"utf-8\"\r\n\
            \r\n\
            <html><body><img src=\"cid:img1\"></body></html>\r\n\
            --boundary1\r\n\
            Content-Type: image/png\r\n\
            Content-Disposition: inline; filename=\"logo.png\"\r\n\
            Content-ID: <img1>\r\n\
            Content-Transfer-Encoding: base64\r\n\
            \r\n\
            iVBORw0KGgoAAAANSUhEUg==\r\n\
            --boundary1--\r\n";
        let email = parse_eml_bytes_light(raw, 1, vec![]).unwrap();
        assert!(!email.has_attachments, "Inline embedded image should not set has_attachments");
        assert_eq!(email.attachments.len(), 1, "Inline image should still be in attachments list");
    }

    #[test]
    fn eml_with_real_plus_inline_has_attachments_true() {
        let raw = b"From: sender@test.com\r\n\
            To: rcpt@test.com\r\n\
            Subject: Mixed attachments\r\n\
            MIME-Version: 1.0\r\n\
            Content-Type: multipart/mixed; boundary=\"outer\"\r\n\
            \r\n\
            --outer\r\n\
            Content-Type: multipart/related; boundary=\"inner\"\r\n\
            \r\n\
            --inner\r\n\
            Content-Type: text/html; charset=\"utf-8\"\r\n\
            \r\n\
            <html><body><img src=\"cid:img1\"><p>Hello</p></body></html>\r\n\
            --inner\r\n\
            Content-Type: image/png\r\n\
            Content-Disposition: inline; filename=\"logo.png\"\r\n\
            Content-ID: <img1>\r\n\
            Content-Transfer-Encoding: base64\r\n\
            \r\n\
            iVBORw0KGgoAAAANSUhEUg==\r\n\
            --inner--\r\n\
            --outer\r\n\
            Content-Type: application/pdf\r\n\
            Content-Disposition: attachment; filename=\"report.pdf\"\r\n\
            Content-Transfer-Encoding: base64\r\n\
            \r\n\
            JVBERi0xLjQK\r\n\
            --outer--\r\n";
        let email = parse_eml_bytes_light(raw, 1, vec![]).unwrap();
        assert!(email.has_attachments, "Email with real PDF attachment should set has_attachments");
    }

    // -----------------------------------------------------------------------
    // Full parse vs light parse consistency (moved from src-tauri/src/main.rs:6261-6286)
    // -----------------------------------------------------------------------

    #[test]
    fn full_and_light_parse_same_attachment_count() {
        let raw = multipart_two_attachments();
        let full = parse_eml_bytes(&raw, 1, vec![]).unwrap();
        let light = parse_eml_bytes_light(&raw, 1, vec![]).unwrap();
        assert_eq!(full.attachments.len(), light.attachments.len());
        assert_eq!(full.has_attachments, light.has_attachments);
    }

    #[test]
    fn full_and_light_parse_same_subject() {
        let raw = multipart_with_attachment();
        let full = parse_eml_bytes(&raw, 1, vec![]).unwrap();
        let light = parse_eml_bytes_light(&raw, 1, vec![]).unwrap();
        assert_eq!(full.subject, light.subject);
    }

    #[test]
    fn full_and_light_parse_same_body_text() {
        let raw = multipart_with_attachment();
        let full = parse_eml_bytes(&raw, 1, vec![]).unwrap();
        let light = parse_eml_bytes_light(&raw, 1, vec![]).unwrap();
        assert_eq!(full.text, light.text);
    }

    #[test]
    fn read_light_at_survives_a_rename_after_the_listing() {
        use crate::maildir::INFO_PREFIX;
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        std::fs::write(cur.join(format!("7{INFO_PREFIX}FS.eml")), eml("seven")).unwrap();

        let seven = read_light_at(cur, 7, Some(&cur.join(format!("7{INFO_PREFIX}S.eml")))).expect("stale hint falls back to the uid lookup");
        assert_eq!(seven.uid, 7);
        assert!(seven.flags.iter().any(|f| f == "\\Flagged"));
        assert!(seven.flags.iter().any(|f| f == "\\Seen"));

        assert!(read_light_at(cur, 8, Some(&cur.join(format!("8{INFO_PREFIX}.eml")))).is_none(), "no uid-8 file anywhere");
    }

    // Lithuanian letters reached the reader as nothing at all ("Šeimos" -> "eimos")
    // for some bodies; every charset / transfer-encoding pairing must come through whole.
    #[test]
    fn lithuanian_letters_survive_every_charset_and_transfer_encoding() {
        use base64::Engine;
        const TEXT: &str = "Šios akimirkos laukėme ilgai: čia pat žaliasis ąžuolas, įėjimas, ūkis, ęsti. ŠČŽĄĘĖĮŲŪ ščžąęėįųū";
        // windows-1257 and iso-8859-13 agree on every Lithuanian letter.
        let legacy = |c: char| -> u8 {
            match c {
                'Š' => 0xD0, 'š' => 0xF0, 'Ž' => 0xDE, 'ž' => 0xFE, 'Č' => 0xC8, 'č' => 0xE8,
                'Ą' => 0xC0, 'ą' => 0xE0, 'Ę' => 0xC6, 'ę' => 0xE6, 'Ė' => 0xCB, 'ė' => 0xEB,
                'Į' => 0xC1, 'į' => 0xE1, 'Ų' => 0xD8, 'ų' => 0xF8, 'Ū' => 0xDB, 'ū' => 0xFB,
                c => c as u8,
            }
        };
        let qp = |bytes: &[u8]| -> String {
            bytes.iter().map(|b| if b.is_ascii_alphanumeric() || *b == b' ' { (*b as char).to_string() } else { format!("={b:02X}") }).collect()
        };
        let utf8 = TEXT.as_bytes().to_vec();
        let one_byte: Vec<u8> = TEXT.chars().map(legacy).collect();
        let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

        let meta = |bytes: &[u8]| [b"<meta charset=\"windows-1257\">".to_vec(), bytes.to_vec()].concat();
        let cases: Vec<(&str, &str, Vec<u8>)> = vec![
            ("; charset=utf-8", "8bit", utf8.clone()),
            ("; charset=utf-8", "quoted-printable", qp(&utf8).into_bytes()),
            ("; charset=utf-8", "base64", b64(&utf8).into_bytes()),
            ("; charset=UTF-8", "7bit", utf8.clone()),
            ("; charset=windows-1257", "8bit", one_byte.clone()),
            ("; charset=windows-1257", "quoted-printable", qp(&one_byte).into_bytes()),
            ("; charset=windows-1257", "base64", b64(&one_byte).into_bytes()),
            ("; charset=iso-8859-13", "8bit", one_byte.clone()),
            ("; charset=iso-8859-13", "quoted-printable", qp(&one_byte).into_bytes()),
            ("; charset=ISO-8859-13", "base64", b64(&one_byte).into_bytes()),
            ("; charset=\"windows-1257\"", "8bit", one_byte.clone()),
            // No usable label: a bare U+FFFD per byte is invisible in Blitz, so the
            // letters vanish. UTF-8 bytes read as UTF-8, then the body's own <meta>.
            ("", "8bit", utf8.clone()),
            ("", "quoted-printable", qp(&utf8).into_bytes()),
            ("", "base64", b64(&utf8).into_bytes()),
            ("; charset=", "8bit", utf8.clone()),
            ("; charset=x-unknown", "8bit", utf8.clone()),
            ("; charset=x-unknown", "quoted-printable", qp(&utf8).into_bytes()),
            ("; charset=us-ascii", "8bit", utf8.clone()),
            ("; charset=us-ascii", "quoted-printable", qp(&utf8).into_bytes()),
            ("; charset=latin-7", "8bit", one_byte.clone()),
            ("; charset=win1257", "quoted-printable", qp(&one_byte).into_bytes()),
            ("", "8bit", meta(&one_byte)),
            ("; charset=x-unknown", "quoted-printable", qp(&meta(&one_byte)).into_bytes()),
        ];
        let mut failures = Vec::new();
        for (cs, cte, payload) in cases {
            for ctype in ["text/plain", "text/html"] {
                // A <meta> only means anything to an html part.
                if ctype == "text/plain" && payload.starts_with(b"<meta") {
                    continue;
                }
                let mut raw = format!("From: a@x.test\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: {ctype}{cs}\r\nContent-Transfer-Encoding: {cte}\r\n\r\n").into_bytes();
                raw.extend_from_slice(&payload);
                let parsed = parse_eml_bytes(&raw, 1, vec![]).unwrap();
                let got = if ctype == "text/plain" { parsed.text } else { parsed.html };
                if !got.as_deref().is_some_and(|g| g.contains(TEXT)) {
                    failures.push(format!("{ctype}{cs} {cte}: {got:?}"));
                }
            }
        }
        assert!(failures.is_empty(), "lost letters:\n{}", failures.join("\n"));
    }
}
