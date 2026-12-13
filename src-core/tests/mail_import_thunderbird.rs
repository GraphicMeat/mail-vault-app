//! Thunderbird profiles, built in a temporary directory the way Thunderbird
//! lays them out: mbox files with `.msf` siblings, subfolders in `<Name>.sbd`,
//! a maildir-store folder, and the bookkeeping files that are not folders.

use std::path::Path;

use mailvault_core::mail_import::thunderbird::mozilla_status;
use mailvault_core::mail_import::{detect, for_each_message, scan, ImportedMessage, SourceKind};
use mailvault_core::takeout::Role;

fn msg(status: &str, subject: &str, body: &str) -> String {
    format!("From - Mon Jan  1 00:00:00 2024\r\nX-Mozilla-Status: {status}\r\nX-Mozilla-Status2: 00000000\r\nFrom: a@example.test\r\nSubject: {subject}\r\nMessage-ID: <{subject}@example.test>\r\n\r\n{body}\r\n\r\n")
}

fn write(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

/// The profile, and the exact bytes each importable message must come back as.
fn profile(root: &Path) {
    write(
        &root.join("prefs.js"),
        concat!(
            "// Mozilla User Preferences\n",
            "user_pref(\"mail.server.server1.directory-rel\", \"[ProfD]Mail/Local Folders\");\n",
            "user_pref(\"mail.server.server1.hostname\", \"Local Folders\");\n",
            "user_pref(\"mail.server.server1.name\", \"Local Folders\");\n",
            "user_pref(\"mail.server.server1.type\", \"none\");\n",
            "user_pref(\"mail.server.server2.directory-rel\", \"[ProfD]ImapMail/imap.example.test\");\n",
            "user_pref(\"mail.server.server2.hostname\", \"imap.example.test\");\n",
            "user_pref(\"mail.server.server2.name\", \"Work Mail\");\n",
            "user_pref(\"mail.server.server2.userName\", \"ann@example.test\");\n",
        )
        .as_bytes(),
    );
    let local = root.join("Mail/Local Folders");
    let inbox = format!("{}{}{}", msg("0001", "seen", "one"), msg("0005", "flagged", "two"), msg("0009", "expunged", "gone"));
    write(&local.join("Inbox"), inbox.as_bytes());
    write(&local.join("Inbox.msf"), b"// mork");
    write(&local.join("Trash"), b"");
    write(&local.join("Trash.msf"), b"// mork");
    write(&local.join("Archives"), b"");
    write(&local.join("Archives.msf"), b"// mork");
    write(&local.join("Archives.sbd/2025"), msg("0000", "archived", "old").as_bytes());
    write(&local.join("Archives.sbd/2025.msf"), b"// mork");
    write(&local.join("msgFilterRules.dat"), b"version=\"9\"\n");
    write(&local.join("popstate.dat"), b"# POP3 State File\n");
    write(&local.join("filterlog.html"), b"<html></html>");
    write(&local.join("folderTree.json"), b"{}");

    let imap = root.join("ImapMail/imap.example.test");
    write(&imap.join("INBOX"), msg("0000", "escaped", "line\r\n>From me with love").as_bytes());
    write(&imap.join("INBOX.msf"), b"// mork");
    write(&imap.join("Sent/cur/1700000000.M1P1.host"), b"X-Mozilla-Status: 0001\r\nSubject: sent one\r\n\r\nhi\r\n");
    write(&imap.join("Sent/new/1700000001.M2P1.host"), b"Subject: sent two\r\n\r\nhi again\r\n");
    std::fs::create_dir_all(imap.join("Sent/tmp")).unwrap();
    write(&imap.join("Sent.msf"), b"// mork");
    std::fs::create_dir_all(imap.join("Drafts.mozmsgs")).unwrap();
}

fn subject(m: &ImportedMessage) -> String {
    let parsed = mailparse::parse_mail(&m.raw).unwrap();
    parsed.headers.iter().find(|h| h.get_key().eq_ignore_ascii_case("subject")).map(|h| h.get_value()).unwrap_or_default()
}

fn read(path: &Path, filter: Option<&[String]>) -> (Vec<ImportedMessage>, mailvault_core::mail_import::Summary) {
    let mut out = Vec::new();
    let summary = for_each_message(path, filter, |m, _| {
        out.push(m);
        true
    })
    .expect("read");
    (out, summary)
}

#[test]
fn mozilla_status_is_read_from_the_header_block_only() {
    assert_eq!(mozilla_status(b"Subject: a\r\nX-Mozilla-Status: 0009\r\n\r\nbody"), Some(0x0009));
    assert_eq!(mozilla_status(b"x-mozilla-status:8005\n\nbody"), Some(0x8005));
    assert_eq!(mozilla_status(b"Subject: a\r\n\r\nX-Mozilla-Status: 0009\r\n"), None, "a body line is not a header");
}

#[test]
fn scan_finds_the_accounts_and_their_folders() {
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    assert_eq!(detect(dir.path()).ok(), Some(SourceKind::ThunderbirdProfile));
    let s = scan(dir.path()).expect("scan");
    assert_eq!(s.kind, SourceKind::ThunderbirdProfile);
    let accounts: Vec<(&str, &str)> = s.accounts.iter().map(|a| (a.id.as_str(), a.label.as_str())).collect();
    assert_eq!(accounts, vec![("ImapMail/imap.example.test", "Work Mail"), ("Mail/Local Folders", "Local Folders")]);

    let mut folders: Vec<(String, String, Option<Role>, Option<u32>)> =
        s.folders.iter().map(|f| (f.account.clone().unwrap_or_default(), f.path.join("/"), f.role, f.count)).collect();
    folders.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    assert_eq!(
        folders,
        vec![
            ("ImapMail/imap.example.test".into(), "INBOX".into(), Some(Role::Inbox), None),
            ("ImapMail/imap.example.test".into(), "Sent".into(), Some(Role::Sent), Some(2)),
            ("Mail/Local Folders".into(), "Archives".into(), None, Some(0)),
            ("Mail/Local Folders".into(), "Archives/2025".into(), None, None),
            ("Mail/Local Folders".into(), "Inbox".into(), Some(Role::Inbox), None),
            ("Mail/Local Folders".into(), "Trash".into(), Some(Role::Trash), Some(0)),
        ]
    );
    assert_eq!(s.total, None, "mbox folders are not counted");
}

#[test]
fn messages_keep_their_bytes_flags_and_skip_expunged_ones() {
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    let (messages, summary) = read(dir.path(), None);
    let mut got: Vec<(String, String, bool, bool)> =
        messages.iter().map(|m| (m.folder.join("/"), subject(m), m.seen, m.flagged)).collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            ("Archives/2025".into(), "archived".into(), false, false),
            ("INBOX".into(), "escaped".into(), false, false),
            ("Inbox".into(), "flagged".into(), true, true),
            ("Inbox".into(), "seen".into(), true, false),
            ("Sent".into(), "sent one".into(), true, false),
            ("Sent".into(), "sent two".into(), false, false),
        ]
    );
    assert_eq!(summary.messages, 6);
    assert_eq!(summary.expunged, 1);
    assert_eq!(summary.failed, 0);
    assert!(messages.iter().all(|m| !m.converted));

    let seen = messages.iter().find(|m| subject(m) == "seen").unwrap();
    assert_eq!(seen.account.as_deref(), Some("Mail/Local Folders"));
    assert_eq!(seen.role, Some(Role::Inbox));
    assert_eq!(
        String::from_utf8(seen.raw.clone()).unwrap(),
        "X-Mozilla-Status: 0001\r\nX-Mozilla-Status2: 00000000\r\nFrom: a@example.test\r\nSubject: seen\r\nMessage-ID: <seen@example.test>\r\n\r\none",
        "the original bytes, envelope line dropped, no header removed"
    );
    let escaped = messages.iter().find(|m| subject(m) == "escaped").unwrap();
    assert!(String::from_utf8_lossy(&escaped.raw).contains("\r\nFrom me with love"), "mbox From-escaping undone");
    let sent = messages.iter().find(|m| subject(m) == "sent two").unwrap();
    assert_eq!(sent.raw, b"Subject: sent two\r\n\r\nhi again\r\n".to_vec());
}

#[test]
fn the_account_filter_reads_only_the_chosen_accounts() {
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    let (messages, _) = read(dir.path(), Some(&["Mail/Local Folders".to_string()]));
    assert_eq!(messages.len(), 3);
    assert!(messages.iter().all(|m| m.account.as_deref() == Some("Mail/Local Folders")));
}

#[test]
fn one_account_directory_reads_as_a_folder_store() {
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    let local = dir.path().join("Mail/Local Folders");
    assert_eq!(detect(&local).ok(), Some(SourceKind::ThunderbirdFolder));
    let s = scan(&local).expect("scan");
    assert_eq!(s.kind, SourceKind::ThunderbirdFolder);
    assert_eq!(s.accounts.len(), 1);
    assert_eq!(s.accounts[0].label, "Local Folders");
    let (messages, _) = read(&local, None);
    assert_eq!(messages.len(), 3);
}
