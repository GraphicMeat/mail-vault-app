//! The records archive end to end: mail that is easy to damage comes from an IMAP, a JMAP and an
//! Outlook (Graph) server, and what stands on the backup drive, in the log, in an export and in an
//! account it was restored to is the same mail, byte for byte. The requirement each test proves is
//! named in `docs/records-archive-tests.md`.

mod common;
mod common_jmap;

use mailvault_core::archive::{ArchiveCtx, ArchiveSinks};
use mailvault_core::backup::{self, BackupPlan, BackupRunContext, BackupResult};
use mailvault_core::imap::ImapPool;
use mailvault_core::records::{check, drive, export, seal, Archive};
use mailvault_core::vault_registry::VaultRegistry;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

const ACCOUNT: &str = "acct";

/// Mail a careless copy changes: old charsets as raw bytes, lines past every limit, bare line
/// feeds, trailing spaces, no last line end, a large attachment, and the two German e-invoices (a
/// bare XML, and a PDF with an XML inside).
fn difficult() -> Vec<Vec<u8>> {
    let head = |n: usize, more: &str| format!("From: Ann <ann{n}@mock.test>\r\nTo: user@example.com\r\nSubject: Mail {n}\r\nDate: Thu, 01 Jan 2026 12:00:0{n} +0000\r\nMessage-ID: <difficult-{n}@mock.test>\r\n{more}\r\n").into_bytes();
    let attached = |n: usize, kind: &str, name: &str, bytes: &[u8]| {
        use base64::Engine as _;
        let mut mail = head(n, "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n");
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        mail.extend_from_slice(b"--b\r\nContent-Type: text/plain\r\n\r\nAnbei die Rechnung.\r\n");
        mail.extend_from_slice(format!("--b\r\nContent-Type: {kind}; name=\"{name}\"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=\"{name}\"\r\n\r\n").as_bytes());
        for line in b64.as_bytes().chunks(76) {
            mail.extend_from_slice(line);
            mail.extend_from_slice(b"\r\n");
        }
        mail.extend_from_slice(b"--b--\r\n");
        mail
    };
    let mut latin = head(1, "Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n");
    latin.extend_from_slice(b"Gr\xfc\xdfe aus K\xf6ln, 5 \xa7\r\n");
    let mut japanese = head(2, "Content-Type: text/plain; charset=Shift_JIS\r\n");
    japanese.extend_from_slice(b"\x93\xfa\x96{\x8c\xea\r\n");
    let mut long = head(3, "");
    long.extend_from_slice(&vec![b'x'; 70_000]);
    long.extend_from_slice(b"\r\ntrailing spaces   \r\n\r\n\r\n");
    let mut bare = head(4, "");
    bare.extend_from_slice(b"one\ntwo\r\n.\r\n.dot\r\nFrom the start of a line, and no line end");
    let xml = "\u{feff}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Invoice xmlns=\"urn:oasis:names:specification:ubl:schema:xsd:Invoice-2\"><ID>RE-2026-1</ID><Note>Käse 5 €</Note></Invoice>\n";
    let mut pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj <</Type /EmbeddedFile /Subtype /text#2Fxml>> stream\n".to_vec();
    pdf.extend_from_slice(xml.as_bytes());
    pdf.extend_from_slice(b"\nendstream endobj\n%%EOF\n");
    let large: Vec<u8> = (0..4_000_000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    vec![latin, japanese, long, bare, attached(5, "application/xml", "xrechnung.xml", xml.as_bytes()), attached(6, "application/pdf", "zugferd.pdf", &pdf), attached(7, "application/octet-stream", "large.bin", &large)]
}

struct World {
    vault: tempfile::TempDir,
    app: tempfile::TempDir,
    drive: tempfile::TempDir,
    email: String,
    code: String,
}

impl World {
    /// `email`'s archive begins on an empty drive.
    fn new(email: &str) -> World {
        static APP: OnceLock<tempfile::TempDir> = OnceLock::new();
        drive::use_app_dir(APP.get_or_init(|| tempfile::tempdir().unwrap()).path());
        let drive = tempfile::tempdir().unwrap();
        let code = seal::new_code();
        Archive::create(&drive::app_dir(), &root_of(&drive), email, &code).unwrap();
        World { vault: tempfile::tempdir().unwrap(), app: tempfile::tempdir().unwrap(), drive, email: email.into(), code }
    }

    fn root(&self) -> PathBuf {
        root_of(&self.drive)
    }

    fn archive(&self) -> Archive {
        Archive::find(&drive::app_dir(), &self.root(), &self.email).unwrap().unwrap()
    }

    fn ctx(&self, account: serde_json::Value, archive_mode: bool) -> BackupRunContext {
        BackupRunContext {
            account_id: ACCOUNT.into(),
            account_json: account.to_string(),
            account: serde_json::from_value(account).unwrap(),
            app_dir: self.app.path().to_path_buf(),
            mirror_root: Some(self.root().to_string_lossy().into_owned()),
            cancel: Arc::default(),
            watch: Default::default(),
            plan: BackupPlan { archive: archive_mode, ..Default::default() },
            custody_forget: Arc::new(|_, _| {}),
            skip_folders: 0,
            mailbox_concurrency: 1,
            message_concurrency: 5,
            archive_ctx: Arc::new(ArchiveCtx {
                root: self.vault.path().to_path_buf(),
                pool: Arc::new(ImapPool::new()),
                gate: Arc::new(|work| work()),
                sinks: ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
                registry: Arc::new(VaultRegistry::open(self.app.path(), self.vault.path())),
            }),
            on_progress: Arc::new(|_| {}),
            pulse: Arc::new(|| {}),
            apply_flags: Arc::new(|_, _| Ok(Default::default())),
            custody_behind: Arc::new(|_, _| Ok(Default::default())), follow_numbering: Arc::new(|_, _| Ok(())),
            limit: None,
        }
    }

    /// The hashes of `folder`'s mail on the drive, as a reader gets it.
    fn on_drive(&self, folder: &str) -> Vec<String> {
        let cur = mailvault_core::maildir::mirror_cur(&self.root(), &self.email, folder).unwrap();
        hashes(mailvault_core::maildir::mirror_files(&cur).into_iter().map(|(_, _, path)| {
            drive::open(std::fs::read(path).unwrap()).unwrap()
        }))
    }

    fn assert_holds(&self, folder: &str, mail: &[Vec<u8>]) {
        let there = self.on_drive(folder);
        for (i, m) in mail.iter().enumerate() {
            assert!(there.contains(&seal::sha256(m)), "mail {} was changed on its way to {folder} on the drive", i + 1);
        }
        assert_eq!(there.len(), mail.len());
        let report = check::run(&self.archive(), Some(&self.code), |_, _| true).unwrap();
        assert!(report.ok(), "{report:?}");
        assert_eq!(report.unchanged, mail.len());
        assert!(self.archive().has_password() || report.seals.unchecked == 0, "a password begins a new code");
    }
}

fn root_of(drive: &tempfile::TempDir) -> PathBuf {
    std::fs::canonicalize(drive.path()).unwrap()
}

fn hashes(mail: impl IntoIterator<Item = Vec<u8>>) -> Vec<String> {
    let mut all: Vec<String> = mail.into_iter().map(|m| seal::sha256(&m)).collect();
    all.sort();
    all
}

fn saved(result: BackupResult, n: usize) {
    assert_eq!((result.emails_backed_up, result.errors, result.success), (n, 0, true), "{:?}", result.error_message);
}

// ── IMAP ─────────────────────────────────────────────────────────────────────

fn imap_server(folders: &[(&str, Vec<Vec<u8>>)]) -> mock_imap::MockImap {
    let mut scenario = mock_imap::Scenario::new();
    for (name, mail) in folders {
        scenario = scenario.mailbox(mail.iter().fold(mock_imap::Mailbox::new(name), |mb, raw| mb.push_msg(mock_imap::Message::exact(0, raw.clone()))));
    }
    mock_imap::MockImap::start(scenario)
}

fn imap_account(server: &mock_imap::MockImap, email: &str) -> serde_json::Value {
    common::config_for(server);
    serde_json::json!({ "email": email, "password": "hunter2", "imapHost": server.host(), "imapPort": server.port(), "imapSecure": true })
}

#[tokio::test(flavor = "multi_thread")]
async fn imap_mail_is_archived_byte_for_byte() {
    for archive_mode in [true, false] {
        let mail = difficult();
        let server = imap_server(&[("INBOX", mail.clone())]);
        let w = World::new("imap@mock.test");
        saved(backup::run_imap_account(w.ctx(imap_account(&server, &w.email), archive_mode)).await.unwrap(), mail.len());
        w.assert_holds("INBOX", &mail);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_password_each_mail_is_its_own_encrypted_file_and_opens_to_the_same_bytes() {
    let mail = difficult();
    let server = imap_server(&[("INBOX", mail.clone())]);
    let mut w = World::new("password@mock.test");
    w.code = seal::new_code();
    let mut archive = w.archive();
    archive.set_password("ein langes Passwort", &w.code).unwrap();
    drive::forget(&w.email);
    saved(backup::run_imap_account(w.ctx(imap_account(&server, &w.email), true)).await.unwrap(), mail.len());

    let cur = mailvault_core::maildir::mirror_cur(&w.root(), &w.email, "INBOX").unwrap();
    let files = mailvault_core::maildir::mirror_files(&cur);
    assert_eq!(files.len(), mail.len());
    for (_, _, path) in files {
        let raw = std::fs::read(path).unwrap();
        assert!(raw.windows(27).any(|w| w == b"-----BEGIN PGP MESSAGE-----"));
        assert!(!raw.windows(8).any(|w| w == b"Subject:" ) || !raw.windows(6).any(|w| w == b"Mail 1"), "the subject is inside");
    }
    let archive = w.archive();
    drive::keep_open(&archive, archive.unlock("ein langes Passwort").unwrap());
    w.assert_holds("INBOX", &mail);
}

/// The way back: the drive, a computer with nothing on it, and an account with nothing in it.
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_account_holds_the_same_mail() {
    let mail = difficult();
    let full = imap_server(&[("INBOX", mail.clone())]);
    let w = World::new("restore@mock.test");
    saved(backup::run_imap_account(w.ctx(imap_account(&full, &w.email), false)).await.unwrap(), mail.len());

    let new = World { vault: tempfile::tempdir().unwrap(), app: tempfile::tempdir().unwrap(), ..w };
    let empty = imap_server(&[("INBOX", vec![])]);
    let account = imap_account(&empty, &new.email);
    backup::run_imap_account(new.ctx(account.clone(), false)).await.unwrap();
    let on_computer = mailvault_core::message_store::uids(new.vault.path(), ACCOUNT, "INBOX").unwrap().into_iter()
        .map(|uid| mailvault_core::message_store::read_raw(new.vault.path(), ACCOUNT, "INBOX", uid).unwrap().unwrap()).collect::<Vec<_>>();
    assert_eq!(hashes(on_computer.clone()), hashes(mail.clone()), "on the computer");

    let config = serde_json::from_value(account).unwrap();
    let mut session = mailvault_core::imap::create_imap_session(&config, &common::pool()).await.unwrap();
    for raw in &on_computer {
        mailvault_core::imap::append_email(&mut session, "INBOX", raw, "\\Seen", None).await.unwrap();
    }
    let in_account = empty.state().mailboxes.iter().find(|m| m.name == "INBOX").unwrap().messages.iter().map(|m| m.raw.clone()).collect::<Vec<_>>();
    assert_eq!(hashes(in_account), hashes(mail), "in the account");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_export_holds_the_same_mail() {
    let mail = difficult();
    let server = imap_server(&[("INBOX", mail.clone())]);
    let w = World::new("export@mock.test");
    saved(backup::run_imap_account(w.ctx(imap_account(&server, &w.email), true)).await.unwrap(), mail.len());
    let archive = w.archive();
    let filter = export::Filter::default();
    let rows = export::list(&archive, None, &filter, |_, _| true).unwrap();
    let dest = w.app.path().join("export.zip");
    export::write(&archive, None, &rows.iter().map(|r| r.line).collect::<Vec<_>>(), &filter, "report", &dest, |_, _| true).unwrap();
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&dest).unwrap()).unwrap();
    let names: Vec<String> = zip.file_names().map(|n| n.unwrap().into_owned()).filter(|n| n.ends_with(".eml")).collect();
    let mut inside = Vec::new();
    for name in names {
        let mut raw = Vec::new();
        zip.by_name(&name).unwrap().read_to_end(&mut raw).unwrap();
        inside.push(raw);
    }
    assert_eq!(hashes(inside), hashes(mail.clone()));
    let mut list = String::new();
    zip.by_name("list.csv").unwrap().read_to_string(&mut list).unwrap();
    for hash in hashes(mail) {
        assert!(list.contains(&hash), "the list names {hash}");
    }
}

// ── JMAP ─────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn jmap_mail_is_archived_byte_for_byte() {
    let mail = difficult();
    let mut scenario = common_jmap::scenario();
    let account = &mut scenario.accounts[0];
    for mailbox in &mut account.mailboxes {
        mailbox.emails.clear();
    }
    account.mailboxes[0].emails = (0..mail.len()).map(|i| common_jmap::email(&format!("d{i}"), "placeholder", &format!("2026-10-01T10:00:0{i}Z"))).collect();
    let server = mock_jmap::MockJmap::start(scenario);
    // The scenario is text; this mail is not.
    server.mutate(|state| {
        for account in state.accounts.values_mut() {
            for email in account.emails.values_mut() {
                let i: usize = email.id[1..].parse().unwrap();
                email.size = mail[i].len() as u64;
                state.blobs.insert(email.blob_id.clone(), mail[i].clone());
            }
        }
    });
    let w = World::new("alice@example.test");
    let account = serde_json::json!({ "email": w.email, "imapHost": "127.0.0.1", "password": "pw", "jmapSessionUrl": server.session_url(), "jmapAuth": "basic" });
    saved(backup::run_jmap_account(w.ctx(account, true)).await.unwrap(), mail.len());
    w.assert_holds("INBOX", &mail);
}

// ── Outlook (Graph) ──────────────────────────────────────────────────────────

/// One Inbox holding `mail`, on the endpoints a backup asks. The base address is read once per
/// process, so this binary has one such server.
fn graph_server(mail: HashMap<String, Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    std::env::set_var("MAILVAULT_GRAPH_BASE", format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port()));
    let mail = Arc::new(mail);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mail = mail.clone();
            std::thread::spawn(move || graph_answer(stream, &mail));
        }
    });
}

fn graph_answer(mut stream: TcpStream, mail: &HashMap<String, Vec<u8>>) {
    let (mut asked, mut buf) = (Vec::new(), [0u8; 4096]);
    let text = loop {
        let n = stream.read(&mut buf).unwrap_or(0);
        asked.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&asked).into_owned();
        let body = text.split_once("\r\n\r\n").map(|(head, body)| (head.to_ascii_lowercase(), body.len()));
        let whole = body.is_some_and(|(head, len)| len >= head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok()).unwrap_or(0));
        if whole || n == 0 {
            break text;
        }
    };
    let target = text.split(' ').nth(1).unwrap_or_default().to_string();
    let path = target.split('?').next().unwrap_or_default();
    let body = if path.ends_with("batch") {
        let responses: Vec<_> = ["inbox", "drafts", "sentitems", "deleteditems", "junkemail", "archive"].iter().map(|name| match *name {
            "inbox" => serde_json::json!({"id": name, "status": 200, "body": {"id": "in"}}),
            _ => serde_json::json!({"id": name, "status": 404, "body": {"error": {"code": "ErrorItemNotFound"}}}),
        }).collect();
        serde_json::json!({ "responses": responses }).to_string().into_bytes()
    } else if path.ends_with("/mailFolders") {
        serde_json::json!({"value": [{"id": "in", "displayName": "Posteingang", "totalItemCount": mail.len(), "unreadItemCount": 0, "childFolderCount": 0}]}).to_string().into_bytes()
    } else if path.ends_with("/messages") {
        let mut ids: Vec<_> = mail.keys().collect();
        ids.sort();
        let rows: Vec<_> = ids.iter().map(|id| serde_json::json!({"id": id, "receivedDateTime": "2026-01-01T12:00:00Z", "isRead": true, "internetMessageId": format!("<{id}@mock.test>")})).collect();
        serde_json::json!({ "value": rows }).to_string().into_bytes()
    } else {
        path.trim_end_matches("/$value").trim_end_matches("/%24value").rsplit('/').next().and_then(|id| mail.get(id)).cloned().unwrap_or_default()
    };
    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
    let _ = stream.write_all(&body);
}

#[tokio::test(flavor = "multi_thread")]
async fn outlook_mail_is_archived_byte_for_byte() {
    let mail = difficult();
    graph_server(mail.iter().enumerate().map(|(i, raw)| (format!("g{i}"), raw.clone())).collect());
    let w = World::new("user@outlook.test");
    let account = serde_json::json!({ "email": w.email, "imapHost": "outlook.office365.com", "authType": "oauth2", "oauth2AccessToken": "tok", "oauth2Transport": "graph" });
    saved(backup::run_graph_account(w.ctx(account, true)).await.unwrap(), mail.len());
    w.assert_holds("INBOX", &mail);
}

