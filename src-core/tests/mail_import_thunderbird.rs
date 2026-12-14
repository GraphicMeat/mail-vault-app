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

/// A message Thunderbird downloaded only in part (`X-Mozilla-Status`
/// 0x0400: POP "download headers only", or an IMAP body never fetched) has
/// no body on disk: it is not imported, and counted as `partial`.
#[test]
fn a_partly_downloaded_message_is_left_out_and_counted() {
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("Local Folders");
    write(&local.join("Inbox"), format!("{}{}", msg("0401", "partial", "headers only"), msg("0001", "whole", "all of it")).as_bytes());
    write(&local.join("Inbox.msf"), b"// mork");
    let (messages, summary) = read(&local, None);
    assert_eq!(messages.iter().map(subject).collect::<Vec<_>>(), vec!["whole".to_string()]);
    assert_eq!((summary.messages, summary.partial, summary.failed), (1, 1, 0));
}

/// A symlink is never followed inside a store: a `.sbd` pointing back at
/// its own directory would walk the same folders again level after level,
/// and a folder file linking elsewhere reads what the user never picked.
#[cfg(unix)]
#[test]
fn symlinks_inside_a_store_are_not_followed() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let local = dir.path().join("Local Folders");
    write(&local.join("Inbox"), msg("0000", "inbox", "one").as_bytes());
    write(&local.join("Inbox.msf"), b"// mork");
    std::os::unix::fs::symlink(&local, local.join("Inbox.sbd")).unwrap();
    write(&outside.path().join("Secret"), msg("0000", "secret", "elsewhere").as_bytes());
    std::os::unix::fs::symlink(outside.path().join("Secret"), local.join("Linked")).unwrap();
    write(&local.join("Linked.msf"), b"// mork");
    let s = scan(&local).expect("scan");
    let paths: Vec<String> = s.folders.iter().map(|f| f.path.join("/")).collect();
    assert_eq!(paths, vec!["Inbox".to_string()]);
    let (messages, _) = read(&local, None);
    assert_eq!(messages.iter().map(subject).collect::<Vec<_>>(), vec!["inbox".to_string()]);
}

/// Gives a path its mode back when the test ends, pass or fail, so the
/// temporary directory can be removed.
#[cfg(unix)]
struct Mode(std::path::PathBuf, u32);

#[cfg(unix)]
impl Mode {
    fn set(path: &Path, mode: u32) -> Option<Mode> {
        use std::os::unix::fs::PermissionsExt;
        let old = std::fs::metadata(path).unwrap().permissions().mode();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        let guard = Mode(path.to_path_buf(), old);
        // Root reads through any mode: nothing to test there.
        let denied = if path.is_dir() { std::fs::read_dir(path).is_err() } else { std::fs::File::open(path).is_err() };
        denied.then_some(guard)
    }
}

#[cfg(unix)]
impl Drop for Mode {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
    }
}

/// A store the OS will not let MailVault read (a sandbox, snap confinement,
/// permissions) is ACCESS_DENIED, so the app offers the picker: never
/// "unknown format", never a "success" with nothing in it.
#[cfg(unix)]
#[test]
fn a_store_the_os_will_not_let_us_read_is_access_denied() {
    let denied = |r: Result<mailvault_core::mail_import::Scan, String>| r.err().is_some_and(|e| e.starts_with(mailvault_core::mail_import::E_MAIL_IMPORT_ACCESS_DENIED));

    // The picked directory itself.
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    if let Some(_m) = Mode::set(dir.path(), 0o000) {
        assert!(detect(dir.path()).err().is_some_and(|e| e.starts_with(mailvault_core::mail_import::E_MAIL_IMPORT_ACCESS_DENIED)), "{:?}", detect(dir.path()));
        assert!(denied(scan(dir.path())), "{:?}", scan(dir.path()));
    }

    // A profile whose Mail directory may not be listed.
    let dir = tempfile::tempdir().unwrap();
    profile(dir.path());
    std::fs::remove_dir_all(dir.path().join("ImapMail")).unwrap();
    if let Some(_m) = Mode::set(&dir.path().join("Mail"), 0o000) {
        assert!(denied(scan(dir.path())), "{:?}", scan(dir.path()));
    }

    // A store whose folder files may be listed but not opened.
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("Local Folders");
    write(&local.join("Inbox"), msg("0000", "inbox", "one").as_bytes());
    write(&local.join("Inbox.msf"), b"// mork");
    if let Some(_m) = Mode::set(&local.join("Inbox"), 0o000) {
        assert!(denied(scan(&local)), "{:?}", scan(&local));
        let read = for_each_message(&local, None, |_, _| true);
        assert!(read.as_ref().err().is_some_and(|e| e.starts_with(mailvault_core::mail_import::E_MAIL_IMPORT_ACCESS_DENIED)), "{read:?}");
    }
}
