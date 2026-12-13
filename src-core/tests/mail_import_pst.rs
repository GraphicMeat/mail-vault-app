//! Reading Outlook PST files. Expected values for `workshop.pst` are what
//! classic Outlook reported for each item (OfficeIMO's
//! `native-outlook-windows_observations.json`, see the fixtures' SOURCES.md).

use std::path::{Path, PathBuf};

use mailvault_core::mail_import::{for_each_message, scan, ImportedMessage, SourceKind};
use mailvault_core::takeout::Role;

#[path = "support/mail_parts.rs"]
mod mail_parts;
use mail_parts::*;

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mail_import").join(name)
}

fn all_messages(path: &Path) -> (Vec<ImportedMessage>, mailvault_core::mail_import::Summary) {
    let mut out = Vec::new();
    let summary = for_each_message(path, None, |m, _| {
        out.push(m);
        true
    })
    .expect("read");
    (out, summary)
}

fn by_subject<'a>(messages: &'a [ImportedMessage], subject: &str) -> &'a ImportedMessage {
    messages
        .iter()
        .find(|m| header(&m.raw, "Subject").as_deref() == Some(subject))
        .unwrap_or_else(|| panic!("no message {subject:?}"))
}

const WORKSHOP_MAIL: [&str; 8] = [
    "Stock Łódź 林",
    "Workshop inline and attached",
    "Workshop rich text",
    "Workshop nested 3",
    "Workshop nested 2",
    "Workshop nested 1",
    "Workshop nested 0",
    "Workshop meeting request",
];

#[test]
fn scan_lists_the_mail_folders_with_their_counts() {
    let s = scan(&fixture("workshop.pst")).expect("scan");
    assert_eq!(s.kind, SourceKind::Pst);
    assert!(s.accounts.is_empty());
    let messages = s.folders.iter().find(|f| f.path.last().map(String::as_str) == Some("Workshop Messages")).expect("Workshop Messages listed");
    assert_eq!(messages.count, Some(8));
    for non_mail in ["Workshop Calendar", "Workshop Contacts", "Workshop Tasks"] {
        assert!(!s.folders.iter().any(|f| f.path.last().map(String::as_str) == Some(non_mail)), "{non_mail} is not a mail folder");
    }
}

#[test]
fn every_mail_item_is_read_and_the_rest_counted() {
    let (messages, summary) = all_messages(&fixture("workshop.pst"));
    let mut subjects: Vec<String> = messages.iter().map(|m| header(&m.raw, "Subject").unwrap_or_default()).collect();
    subjects.sort();
    let mut expected: Vec<String> = WORKSHOP_MAIL.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(subjects, expected);
    assert_eq!(summary.messages, 8);
    assert_eq!(summary.skipped_non_mail, 3, "appointment, contact and task");
    assert_eq!(summary.failed, 0);
    for m in &messages {
        assert!(m.converted);
        assert_eq!(m.folder.last().map(String::as_str), Some("Workshop Messages"));
        assert_wire_clean(&m.raw);
        assert!(header(&m.raw, "Message-ID").is_some_and(|id| id.starts_with('<') && id.ends_with('>')));
        assert!(header(&m.raw, "Date").is_some());
    }
}

#[test]
fn flags_and_plain_body() {
    let (messages, _) = all_messages(&fixture("workshop.pst"));
    let plain = by_subject(&messages, "Stock Łódź 林");
    assert!(plain.flagged, "FlagStatus 2");
    assert!(!plain.seen, "UnRead");
    assert!(plain.draft, "MSGFLAG_UNSENT: the generator saved the item without sending it");
    let text = leaves(&plain.raw).into_iter().find(|l| l.ctype == "text/plain").expect("text part");
    assert!(text.text().contains("Birch and maple were counted.\r\nVerify the totals."), "{}", text.text());

    let nested = by_subject(&messages, "Workshop nested 3");
    assert!(nested.seen && !nested.flagged);
}

#[test]
fn html_with_inline_and_attached_files() {
    let (messages, _) = all_messages(&fixture("workshop.pst"));
    let m = by_subject(&messages, "Workshop inline and attached");
    let parts = leaves(&m.raw);
    assert!(parts.iter().any(|l| l.ctype == "text/html" && l.text().contains("Workshop stock")));
    let badges: Vec<_> = parts.iter().filter(|l| l.filename.as_deref() == Some("badge.png")).collect();
    assert_eq!(badges.len(), 2);
    for b in &badges {
        assert_eq!(b.body.len(), 130);
        assert_eq!(b.sha256(), "6ed001fadfcbdcac7e2752bad50c21e9a362f3069fbab1d70ab15002976bd65c");
    }
    assert!(badges.iter().any(|b| b.content_id.as_deref() == Some("workshop-badge@fixtures.invalid")));
    let inventory = parts.iter().find(|l| l.filename.as_deref() == Some("inventory.bin")).expect("inventory.bin");
    assert_eq!(inventory.body.len(), 2_097_152);
    assert_eq!(inventory.sha256(), "338f86ef6fa0b8112f9e0ae593a04d546ccc124e47846ad86f0e529d0105895a");
}

#[test]
fn an_rtf_body_keeps_its_text_and_its_rtf() {
    let (messages, _) = all_messages(&fixture("workshop.pst"));
    let m = by_subject(&messages, "Workshop rich text");
    let parts = leaves(&m.raw);
    let text = parts.iter().find(|l| l.ctype == "text/plain" && l.filename.is_none()).expect("text body");
    assert!(text.text().contains("Workshop count"), "{}", text.text());
    assert!(text.text().contains("Check the shelves."));
    let rtf = parts.iter().find(|l| l.filename.as_deref() == Some("body.rtf")).expect("body.rtf");
    assert!(rtf.body.starts_with(b"{\\rtf1"));
    assert!(String::from_utf8_lossy(&rtf.body).contains("\\b count"), "the bold run Outlook reported (HasRtfBold)");
    assert!(mailvault_core::mail_import::rtf::text_from_rtf(&rtf.body).contains("Workshop count"));
    assert!(!String::from_utf8_lossy(&rtf.body).contains("htmltag"), "no stale bytes past the document");
}

#[test]
fn embedded_messages_nest_three_levels() {
    let (messages, _) = all_messages(&fixture("workshop.pst"));
    let mut raw = by_subject(&messages, "Workshop nested 0").raw.clone();
    for level in 1..=3 {
        let embedded = leaves(&raw).into_iter().find(|l| l.ctype == "message/rfc822").unwrap_or_else(|| panic!("level {level} embedded"));
        raw = embedded.body;
        assert_eq!(header(&raw, "Subject"), Some(format!("Workshop nested {level}")));
        let body = leaves(&raw).into_iter().find(|l| l.ctype == "text/plain").expect("body");
        assert!(body.text().contains(&format!("Nested level {level}")), "{}", body.text());
    }
    assert!(leaves(&raw).iter().all(|l| l.ctype != "message/rfc822"), "level 3 embeds nothing");
}

#[test]
fn reading_twice_gives_the_same_bytes() {
    let (first, _) = all_messages(&fixture("workshop.pst"));
    let (second, _) = all_messages(&fixture("workshop.pst"));
    assert_eq!(first.len(), 8);
    assert_eq!(first.len(), second.len());
    for (a, b) in first.iter().zip(&second) {
        assert_eq!(a.raw, b.raw);
    }
}

#[test]
fn the_callback_can_stop_the_walk() {
    let mut seen = 0;
    let summary = for_each_message(&fixture("workshop.pst"), None, |_, progress| {
        seen += 1;
        assert_eq!(progress.completed, 1);
        assert_eq!(progress.current_folder.last().map(String::as_str), Some("Workshop Messages"));
        false
    })
    .expect("read");
    assert_eq!(seen, 1);
    assert!(summary.stopped);
}

#[test]
fn an_empty_store_has_nothing_to_import() {
    let s = scan(&fixture("empty.pst")).expect("scan");
    assert_eq!(s.kind, SourceKind::Pst);
    assert_eq!(s.total, Some(0));
    assert!(s.folders.iter().all(|f| f.count == Some(0)));
    let (messages, summary) = all_messages(&fixture("empty.pst"));
    assert!(messages.is_empty());
    assert_eq!(summary.failed, 0);
    assert!(!summary.stopped);
}

#[test]
fn special_folders_get_their_roles_from_the_store_not_their_names() {
    let s = scan(&fixture("tika-various-body-types.pst")).expect("scan");
    let deleted = s.folders.iter().find(|f| f.path.last().map(String::as_str) == Some("Deleted Items")).expect("Deleted Items");
    assert_eq!(deleted.role, Some(Role::Trash));
    let inbox = s.folders.iter().find(|f| f.path.last().map(String::as_str) == Some("Inbox")).expect("Inbox");
    assert_eq!(inbox.role, Some(Role::Inbox));
    assert!(s.folders.iter().all(|f| !f.path.is_empty()));
}

#[test]
fn various_body_types_all_convert() {
    let (messages, summary) = all_messages(&fixture("tika-various-body-types.pst"));
    // The file holds four IPM.Note items, all in Inbox/tmp.
    assert_eq!(summary.messages, 4);
    assert_eq!(summary.failed, 0);
    for m in &messages {
        assert_wire_clean(&m.raw);
        assert!(header(&m.raw, "Subject").is_some());
        let parts = leaves(&m.raw);
        assert!(parts.iter().any(|l| (l.ctype == "text/plain" || l.ctype == "text/html") && l.filename.is_none() && !l.body.is_empty()), "a body for {:?}", header(&m.raw, "Subject"));
    }
}
