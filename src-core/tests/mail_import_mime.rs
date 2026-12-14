//! `mapi_mime::build`: a message rebuilt from MAPI-style parts, read back
//! with `mailparse`.

use mailvault_core::mail_import::mapi_mime::{build, fallback_message_id, smime_entity, Address, Attachment, AttachmentBody, MessageParts};

#[path = "support/mail_parts.rs"]
mod mail_parts;
use mail_parts::*;

fn addr(name: &str, email: &str) -> Address {
    Address { name: name.into(), email: email.into() }
}

fn basic() -> MessageParts {
    MessageParts {
        from: Some(addr("Łukasz Ćwik", "lukasz@example.test")),
        to: vec![addr("Ann", "ann@example.test"), addr("", "bob@example.test")],
        cc: vec![addr("Cé \"Q\" Dee", "cd@example.test")],
        subject: Some("Stock Łódź 林 and a rather long subject line that has to be folded somewhere".into()),
        date: Some(1_786_000_000),
        message_id: Some("<a1@example.test>".into()),
        text: Some("Birch and maple were counted.\r\nVerify the totals.".into()),
        html: Some("<p>Birch and maple — counted.</p>".into()),
        ..Default::default()
    }
}

#[test]
fn synthesized_headers_and_alternative_bodies() {
    let raw = build(&basic());
    assert_wire_clean(&raw);
    assert_eq!(header(&raw, "Subject").as_deref(), Some("Stock Łódź 林 and a rather long subject line that has to be folded somewhere"));
    assert_eq!(header(&raw, "MIME-Version").as_deref(), Some("1.0"));
    assert_eq!(header(&raw, "Message-ID").as_deref(), Some("<a1@example.test>"));
    let from = header(&raw, "From").unwrap();
    assert!(from.contains("Łukasz Ćwik") && from.contains("<lukasz@example.test>"), "{from}");
    let to = mailparse::addrparse(&header(&raw, "To").unwrap()).unwrap();
    assert_eq!(to.len(), 2);
    let cc = header(&raw, "Cc").unwrap();
    assert!(cc.contains("cd@example.test"), "{cc}");
    let date = header(&raw, "Date").unwrap();
    assert_eq!(mailparse::dateparse(&date).unwrap(), 1_786_000_000);
    assert_eq!(shape(&raw), "multipart/alternative[text/plain,text/html]");
    let parts = leaves(&raw);
    assert_eq!(parts[0].text(), "Birch and maple were counted.\r\nVerify the totals.");
    assert_eq!(parts[1].text(), "<p>Birch and maple — counted.</p>");
    // Every header line is ASCII: non-ASCII travels as encoded words.
    let head_end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    assert!(raw[..head_end].is_ascii());
}

#[test]
fn transport_headers_are_kept_but_their_stale_mime_headers_are_dropped() {
    let parts = MessageParts {
        transport_headers: Some(
            concat!(
                "Received: from relay.example.test by mx.example.test;\r\n",
                "\tMon, 3 Aug 2026 10:00:00 +0000\r\n",
                "Subject: Original subject\r\n",
                "Message-ID: <orig@example.test>\r\n",
                "Content-Type: multipart/mixed;\r\n",
                "\tboundary=\"----=_OLD_BOUNDARY\"\r\n",
                "Content-Transfer-Encoding: 7bit\r\n",
                "MIME-Version: 1.0\r\n",
                "X-Keep: yes\r\n",
                "\r\n",
            )
            .into(),
        ),
        subject: Some("Store subject".into()),
        message_id: Some("<store@example.test>".into()),
        text: Some("body".into()),
        ..Default::default()
    };
    let raw = build(&parts);
    assert_wire_clean(&raw);
    let text = String::from_utf8_lossy(&raw);
    assert!(text.contains("Received: from relay.example.test by mx.example.test;\r\n\tMon, 3 Aug 2026"), "folded line kept");
    assert!(text.contains("X-Keep: yes\r\n"));
    assert!(!text.contains("OLD_BOUNDARY"), "the old boundary went with its Content-Type");
    assert_eq!(header_count(&raw, "Content-Type"), 1);
    assert_eq!(header_count(&raw, "MIME-Version"), 1);
    assert_eq!(header_count(&raw, "Content-Transfer-Encoding"), 1);
    assert_eq!(header_count(&raw, "Message-ID"), 1);
    assert_eq!(header(&raw, "Message-ID").as_deref(), Some("<orig@example.test>"), "the original headers win");
    assert_eq!(header(&raw, "Subject").as_deref(), Some("Original subject"));
    assert_eq!(top_type(&raw), "text/plain");
    assert_eq!(leaves(&raw)[0].text(), "body");
}

#[test]
fn a_message_without_an_id_gets_one_from_its_search_key_every_time() {
    let parts = MessageParts { id_key: Some(vec![0xde, 0xad, 0xbe, 0xef]), text: Some("x".into()), ..Default::default() };
    assert_eq!(fallback_message_id(&[0xde, 0xad, 0xbe, 0xef]), "<pst.deadbeef@mailvault.import>");
    let raw = build(&parts);
    assert_eq!(header(&raw, "Message-ID").as_deref(), Some("<pst.deadbeef@mailvault.import>"));
    assert_eq!(raw, build(&parts), "the same parts build the same bytes");
}

#[test]
fn inline_images_go_related_files_mixed_and_messages_embed() {
    let inner = MessageParts {
        subject: Some("Inner".into()),
        from: Some(addr("", "inner@example.test")),
        text: Some("inner body".into()),
        ..Default::default()
    };
    let parts = MessageParts {
        subject: Some("Outer".into()),
        html: Some("<p>see <img src=\"cid:badge@x.test\"></p>".into()),
        attachments: vec![
            Attachment {
                filename: "badge.png".into(),
                mime_type: Some("image/png".into()),
                content_id: Some("badge@x.test".into()),
                body: AttachmentBody::Bytes(vec![0x89, b'P', b'N', b'G', 0, 1, 2]),
            },
            Attachment {
                filename: "zażółć.txt".into(),
                mime_type: None,
                content_id: None,
                body: AttachmentBody::Bytes("Zażółć 日本語".as_bytes().to_vec()),
            },
            Attachment {
                filename: "Inner.msg".into(),
                mime_type: None,
                content_id: None,
                body: AttachmentBody::Message(Box::new(inner)),
            },
        ],
        ..Default::default()
    };
    let raw = build(&parts);
    assert_wire_clean(&raw);
    assert_eq!(shape(&raw), "multipart/mixed[multipart/related[text/html,image/png],text/plain,message/rfc822]");
    let all = leaves(&raw);
    assert_eq!(all[1].content_id.as_deref(), Some("badge@x.test"));
    assert_eq!(all[1].body, vec![0x89, b'P', b'N', b'G', 0, 1, 2]);
    assert_eq!(all[2].filename.as_deref(), Some("zażółć.txt"));
    assert_eq!(all[2].text(), "Zażółć 日本語");
    assert!(String::from_utf8_lossy(&raw).contains("filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87.txt"));
    let embedded = &all[3].body;
    assert_eq!(header(embedded, "Subject").as_deref(), Some("Inner"));
    assert_eq!(leaves(embedded)[0].text(), "inner body");
}

#[test]
fn an_rtf_only_body_is_attached_as_body_rtf() {
    let parts = MessageParts {
        text: Some("Workshop count".into()),
        rtf: Some(b"{\\rtf1\\ansi {\\b Workshop} count}".to_vec()),
        ..Default::default()
    };
    let raw = build(&parts);
    assert_eq!(shape(&raw), "multipart/mixed[text/plain,application/rtf]");
    let all = leaves(&raw);
    assert_eq!(all[1].filename.as_deref(), Some("body.rtf"));
    assert_eq!(all[1].body, b"{\\rtf1\\ansi {\\b Workshop} count}".to_vec());
}

#[test]
fn embedding_stops_at_depth_eight() {
    let mut parts = MessageParts { subject: Some("level 10".into()), text: Some("deepest".into()), ..Default::default() };
    for level in (0..10).rev() {
        parts = MessageParts {
            subject: Some(format!("level {level}")),
            text: Some(format!("body {level}")),
            attachments: vec![Attachment { filename: "m.msg".into(), mime_type: None, content_id: None, body: AttachmentBody::Message(Box::new(parts)) }],
            ..Default::default()
        };
    }
    let raw = build(&parts);
    let text = String::from_utf8_lossy(&raw);
    assert_eq!(text.matches("Content-Type: message/rfc822").count(), 8);
}

#[test]
fn a_body_less_message_still_parses() {
    let raw = build(&MessageParts::default());
    assert_wire_clean(&raw);
    assert_eq!(top_type(&raw), "text/plain");
    assert!(header(&raw, "Message-ID").is_some(), "always one Message-ID");
    assert!(header(&raw, "Date").is_none(), "no invented date");
}

/// The header section of `raw`, up to its blank line.
fn head_text(raw: &[u8]) -> String {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or(raw.len());
    String::from_utf8_lossy(&raw[..end]).into_owned()
}

/// A store's raw values (Message-ID, an address, a Content-ID) never break
/// a header line: a CR or LF in them cannot start a header of its own.
#[test]
fn raw_header_values_cannot_inject_a_header() {
    let parts = MessageParts {
        from: Some(addr("Ann", "ann@example.test\r\nBcc: evil1@example.test")),
        to: vec![addr("", "bob@example.test\nX-Evil: 2")],
        message_id: Some("<id@example.test>\r\nX-Evil: 3".into()),
        text: Some("body".into()),
        attachments: vec![Attachment {
            filename: "a.bin".into(),
            mime_type: Some("application/octet-stream".into()),
            content_id: Some("pic@x\r\nX-Evil: 4".into()),
            body: AttachmentBody::Bytes(vec![1, 2, 3]),
        }],
        ..Default::default()
    };
    let raw = build(&parts);
    assert_wire_clean(&raw);
    let text = String::from_utf8_lossy(&raw);
    for evil in ["Bcc: evil1", "X-Evil: 2", "X-Evil: 3", "X-Evil: 4"] {
        assert!(!text.contains(&format!("\n{evil}")), "{evil} became a header line:\n{text}");
    }
    assert_eq!(header_count(&raw, "Bcc"), 0);
    // Clean values are written exactly as before.
    assert_eq!(build(&basic()), build(&basic()));
    assert_eq!(header(&build(&basic()), "Message-ID").as_deref(), Some("<a1@example.test>"));
}

/// Every Content-* field of the stored header block goes: the body is
/// rebuilt, so the old Disposition, ID or Description would describe
/// something else. A bare CR inside a stored line cannot split it.
#[test]
fn every_content_field_of_the_stored_headers_is_dropped() {
    let parts = MessageParts {
        transport_headers: Some(
            concat!(
                "Subject: Original\r\n",
                "Content-Disposition: attachment; filename=old.bin\r\n",
                "Content-ID: <old@example.test>\r\n",
                "Content-Description: the old body\r\n",
                "Content-Language: en-US\r\n",
                "X-Bare: one\rX-Evil: 5\r\n",
                "X-Keep: yes\r\n",
                "\r\n",
            )
            .into(),
        ),
        text: Some("body".into()),
        ..Default::default()
    };
    let raw = build(&parts);
    assert_wire_clean(&raw);
    for gone in ["Content-Disposition", "Content-ID", "Content-Description", "Content-Language"] {
        assert_eq!(header_count(&raw, gone), 0, "{gone} kept:\n{}", head_text(&raw));
    }
    assert_eq!(header(&raw, "X-Keep").as_deref(), Some("yes"));
    let head = head_text(&raw);
    assert!(!head.replace("\r\n", "").contains('\r'), "a bare CR stays in the header:\n{head:?}");
}

/// The opaque S/MIME entity quotes its file name like any other, and says
/// what the PKCS #7 content is: signed-data or enveloped-data by the
/// ContentInfo's OID, no smime-type when neither is found.
#[test]
fn an_opaque_smime_entity_quotes_its_name_and_types_itself_by_its_content() {
    let der = |last: u8| vec![0x30, 0x80, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07, last, 0xA0, 0x80, 0x00, 0x00];
    let signed = String::from_utf8(smime_entity("evil\".p7m\r\nX-Evil: 1", &der(0x02))).unwrap();
    assert!(!signed.contains("\nX-Evil"), "{signed}");
    assert!(signed.contains("smime-type=signed-data"), "{signed}");
    let enveloped = String::from_utf8(smime_entity("smime.p7m", &der(0x03))).unwrap();
    assert!(enveloped.contains("smime-type=enveloped-data"), "{enveloped}");
    let unknown = String::from_utf8(smime_entity("", b"not a pkcs7 blob")).unwrap();
    assert!(!unknown.contains("smime-type"), "{unknown}");
    assert!(unknown.contains("smime.p7m"), "{unknown}");
}
