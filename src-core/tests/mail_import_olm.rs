//! Mac Outlook `.olm` exports. The fixture is Outlook for Mac 16.112's own
//! export of one synthetic message; attachment hashes are from OfficeIMO's
//! manifest (see the fixtures' SOURCES.md).

use std::path::{Path, PathBuf};

use mailvault_core::mail_import::olm::decode_zip_name;
use mailvault_core::mail_import::{for_each_message, scan, ImportedMessage, SourceKind};
use mailvault_core::takeout::Role;

#[path = "support/mail_parts.rs"]
mod mail_parts;
use mail_parts::*;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mail_import/officeimo-native.olm")
}

fn path(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

#[test]
fn zip_names_decode_as_utf8_or_fall_back_to_mac_roman() {
    assert_eq!(decode_zip_name("Elementy wysłane/".as_bytes()), "Elementy wysłane/");
    // A lone 0x8E is not UTF-8; in Mac Roman it is "é".
    assert_eq!(decode_zip_name(b"Caf\x8e/message_00000.xml"), "Café/message_00000.xml");
}

#[test]
fn scan_lists_the_folder_tree_of_the_local_account() {
    let s = scan(&fixture()).expect("scan");
    assert_eq!(s.kind, SourceKind::Olm);
    assert_eq!(s.accounts.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["Local"]);
    let paths: Vec<&Vec<String>> = s.folders.iter().map(|f| &f.path).collect();
    for expected in [
        path(&["Elementy wysłane"]),
        path(&["Wiadomości-śmieci"]),
        path(&["Skrzynka odbiorcza"]),
        path(&["OfficeIMO native Outlook validation PST"]),
        path(&["OfficeIMO native Outlook validation PST", "OfficeIMO Mail"]),
        path(&["OfficeIMO native Outlook validation PST", "Deleted Items"]),
    ] {
        assert!(paths.contains(&&expected), "{expected:?} in {paths:?}");
    }
    assert!(s.folders.iter().all(|f| !f.path.iter().any(|p| p.starts_with("com.microsoft."))));
    assert!(s.folders.iter().all(|f| f.account.as_deref() == Some("Local")));
    let mail = s.folders.iter().find(|f| f.path == path(&["OfficeIMO native Outlook validation PST", "OfficeIMO Mail"])).unwrap();
    assert_eq!(mail.count, Some(1));
    let deleted = s.folders.iter().find(|f| f.path == path(&["OfficeIMO native Outlook validation PST", "Deleted Items"])).unwrap();
    assert_eq!(deleted.role, Some(Role::Trash), "a well-known English name");
    assert_eq!(s.total, Some(1));
}

fn read_all(filter: Option<&[String]>) -> Vec<ImportedMessage> {
    let mut out = Vec::new();
    for_each_message(&fixture(), filter, |m, _| {
        out.push(m);
        true
    })
    .expect("read");
    out
}

#[test]
fn the_message_converts_with_its_attachments() {
    let messages = read_all(None);
    assert_eq!(messages.len(), 1);
    let m = &messages[0];
    assert_eq!(m.folder, path(&["OfficeIMO native Outlook validation PST", "OfficeIMO Mail"]));
    assert_eq!(m.account.as_deref(), Some("Local"));
    assert!(m.converted);
    assert!(m.seen, "OPFMessageGetIsRead 1E0");
    assert!(!m.flagged && !m.draft);
    assert_wire_clean(&m.raw);
    assert_eq!(header(&m.raw, "Subject").as_deref(), Some("OfficeIMO validation — Zażółć 日本語"));
    assert_eq!(header(&m.raw, "Message-ID").as_deref(), Some("<0E6A6136-1050-4252-91CC-3280DB8783C4@example.test>"));
    assert!(header(&m.raw, "From").unwrap().contains("synthetic@example.test"));
    assert!(header(&m.raw, "To").unwrap().contains("recipient@example.test"));
    assert!(header(&m.raw, "Date").unwrap().contains("3 Oct 2026"));
    let parts = leaves(&m.raw);
    let html = parts.iter().find(|l| l.ctype == "text/html").expect("html body");
    assert!(html.text().contains("<p>Zażółć 日本語</p>") && html.text().contains("cid:synthetic-pixel"), "{}", html.text());
    let pixel = parts.iter().find(|l| l.filename.as_deref() == Some("pixel.png")).expect("pixel.png");
    assert_eq!(pixel.content_id.as_deref(), Some("synthetic-pixel"));
    assert_eq!(pixel.sha256(), "a31bc9e0d54f843f4a3c088c88f7542e3ca553a0d9f2ec5956bb1e3ae23621d5");
    let txt = parts.iter().find(|l| l.filename.as_deref() == Some("zażółć.txt")).expect("zażółć.txt");
    assert_eq!(txt.sha256(), "3d5b3a5d3cbfe3b002f15d1b73331b9ab4f528831c9631cc09e41e032d8ceb2f");
}

#[test]
fn an_account_filter_leaves_other_accounts_out() {
    assert!(read_all(Some(&["Accounts/someone@example.test".to_string()])).is_empty());
    assert_eq!(read_all(Some(&["Local".to_string()])).len(), 1);
}

/// A message XML that stops parsing part way (truncated, or broken by
/// whoever wrote it) keeps the messages before the break and counts what it
/// could not read as failed, never as a clean success.
#[test]
fn a_message_file_that_breaks_mid_way_counts_as_failed() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.olm");
    let mut w = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    w.start_file("Local/com.microsoft.__Messages/Inbox/message_00000.xml", zip::write::SimpleFileOptions::default()).unwrap();
    w.write_all(
        b"<emails><email><OPFMessageCopySubject>one</OPFMessageCopySubject><OPFMessageCopyMessageID>one@x</OPFMessageCopyMessageID></email><email><OPFMessageCopySubject>two</Broken></email></emails>",
    )
    .unwrap();
    w.finish().unwrap();
    let mut subjects = Vec::new();
    let summary = for_each_message(&path, None, |m, _| {
        subjects.push(header(&m.raw, "Subject").unwrap_or_default());
        true
    })
    .expect("read");
    assert_eq!(subjects, vec!["one".to_string()]);
    assert!(summary.failed >= 1, "{summary:?}");
}
