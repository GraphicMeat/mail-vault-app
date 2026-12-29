//! The phone's archive (`mobile.archive.*`): a message archived on the phone keeps its whole `.eml`
//! in the app's own storage, stays in the list and readable when the server loses it, follows a
//! move, exports, and goes only when it is unarchived, purged, or its account removed.

use base64::Engine as _;
use mailvault_mobile_engine::{Engine, MemorySecrets};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400_000;
const WAIT: Duration = Duration::from_secs(60);
const PASSWORD: &str = "pw-archive-test";
/// Uids from here up name a message only the phone holds.
const LOCAL: u64 = 0xC000_0000;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn raw(uid: u32) -> String {
    format!(
        "From: Sender {uid} <sender{uid}@example.com>\r\n\
         To: user@example.com\r\n\
         Subject: m{uid}\r\n\
         Date: Thu, 01 Jan 2026 12:00:00 +0000\r\n\
         Message-ID: <arch-{uid}@example.com>\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: multipart/mixed; boundary=\"b\"\r\n\
         \r\n\
         --b\r\n\
         Content-Type: multipart/alternative; boundary=\"c\"\r\n\
         \r\n\
         --c\r\n\
         Content-Type: text/plain; charset=UTF-8\r\n\
         \r\n\
         Body {uid}.\r\n\
         --c\r\n\
         Content-Type: text/html; charset=UTF-8\r\n\
         \r\n\
         <p>Html {uid}.</p>\r\n\
         --c--\r\n\
         --b\r\n\
         Content-Type: application/pdf; name=\"a.pdf\"\r\n\
         Content-Disposition: attachment; filename=\"a.pdf\"\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         aGVsbG8gcGRm\r\n\
         --b--\r\n"
    )
}

fn msg(uid: u32) -> Message {
    let at = (now_ms() / DAY - 2) * DAY + uid as i64 * 1000;
    Message::new(uid, raw(uid)).with_internal_ms(at)
}

fn scenario(inbox: &[u32]) -> Scenario {
    let mut mb = Mailbox::new("INBOX");
    for &u in inbox {
        mb.add(msg(u));
    }
    Scenario::new()
        .mailbox(mb)
        .mailbox(Mailbox::new("Trash").with_attrs(&["\\HasNoChildren", "\\Trash"]))
        .mailbox(Mailbox::new("Work"))
}

#[derive(Default)]
struct Events {
    list: Mutex<Vec<(String, Value)>>,
    cv: Condvar,
}

impl Events {
    fn len(&self) -> usize {
        self.list.lock().unwrap().len()
    }

    fn wait(&self, from: usize, what: &str, pred: impl Fn(&str, &Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        let mut list = self.list.lock().unwrap();
        loop {
            if let Some((_, v)) = list.iter().skip(from).find(|(n, v)| pred(n, v)) {
                return v.clone();
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "no {what} event; got {:?}", &list[from.min(list.len())..]);
            list = self.cv.wait_timeout(list, left).unwrap().0;
        }
    }

    /// The first `done`, `dropped` or `discarded` result for `seq`.
    fn final_result(&self, seq: i64) -> Value {
        self.wait(0, &format!("final action.result for {seq}"), |n, v| {
            n == "mobile.action.result" && v["seq"] == seq && v["outcome"] != "retrying"
        })
    }

    fn wait_idle(&self, from: usize, account: &str) {
        let end = self.wait(from, "sync end", |n, v| {
            n == "mobile.sync.state" && v["accountId"] == account && (v["state"] == "idle" || v["state"] == "error")
        });
        assert_eq!(end["state"], "idle", "sync ended in error: {end}");
    }
}

struct Fixture {
    tmp: tempfile::TempDir,
    engine: Arc<Engine>,
    events: Arc<Events>,
    account: String,
    secrets: Arc<MemorySecrets>,
}

fn open(dir: &Path, secrets: &Arc<MemorySecrets>) -> (Arc<Engine>, Arc<Events>) {
    let engine = Arc::new(Engine::open(dir, &dir.join("cache"), Arc::clone(secrets) as _).unwrap());
    engine.set_action_backoff(Duration::from_millis(50), Duration::from_millis(200));
    let events = Arc::new(Events::default());
    let sink = Arc::clone(&events);
    assert!(engine.set_event_sink(move |name, payload| {
        sink.list.lock().unwrap().push((name.to_string(), payload));
        sink.cv.notify_all();
    }));
    (engine, events)
}

fn add_account(engine: &Engine, server: &MockImap) -> String {
    let added = engine
        .rpc(
            "mobile.accounts.add",
            json!({ "email": "u@example.test", "password": PASSWORD, "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
        )
        .unwrap();
    assert_eq!(added["ok"], true, "{added}");
    added["account"]["id"].as_str().unwrap().to_string()
}

fn setup(server: &MockImap) -> Fixture {
    std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
    let tmp = tempfile::tempdir().unwrap();
    let secrets = Arc::new(MemorySecrets::default());
    let (engine, events) = open(tmp.path(), &secrets);
    let account = add_account(&engine, server);
    Fixture { tmp, engine, events, account, secrets }
}

impl Fixture {
    fn call(&self, method: &str, params: Value) -> Value {
        let out = self.engine.rpc(method, params);
        assert!(out.is_ok(), "{method}: {:?}", out.err());
        out.unwrap()
    }

    fn sync(&self, folder: Option<&str>) {
        let from = self.events.len();
        let mut p = json!({ "accountId": self.account });
        if let Some(f) = folder {
            p["folder"] = json!(f);
        }
        self.call("mobile.sync.refresh", p);
        self.events.wait_idle(from, &self.account);
    }

    fn at(&self, folder: &str, uids: &[u64]) -> Value {
        json!({ "accountId": self.account, "folder": folder, "uids": uids })
    }

    fn archive(&self, uids: &[u64]) {
        assert_eq!(self.call("mobile.archive.add", self.at("INBOX", uids)), json!({ "archived": uids, "queued": [], "failed": [] }));
    }

    fn archived(&self, folder: &str) -> Vec<u64> {
        let r = self.call("mobile.archive.list", json!({ "accountId": self.account, "folder": folder }));
        r["uids"].as_array().unwrap().iter().map(|u| u.as_u64().unwrap()).collect()
    }

    fn apply(&self, folder: &str, uids: &[u64], kind: &str, target: Option<&str>) -> Value {
        let mut p = self.at(folder, uids);
        p["kind"] = json!(kind);
        if let Some(t) = target {
            p["target"] = json!(t);
        }
        let r = self.call("mobile.actions.apply", p);
        if let Some(seq) = r["queued"].as_i64() {
            let done = self.events.final_result(seq);
            assert_eq!(done["outcome"], "done", "{done}");
        }
        r
    }

    fn rows(&self, folder: &str) -> Vec<Value> {
        let r = self.call("mobile.messages.page", json!({ "accountId": self.account, "folder": folder, "limit": 50 }));
        r["rows"].as_array().unwrap().clone()
    }

    fn uids(&self, folder: &str) -> Vec<u64> {
        self.rows(folder).iter().map(|r| r["uid"].as_u64().unwrap()).collect()
    }

    fn files(&self) -> Vec<PathBuf> {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                if e.path().is_dir() && e.path().extension().is_none_or(|x| x != "eml") {
                    walk(&e.path(), out);
                } else {
                    out.push(e.path());
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.tmp.path().join("archive"), &mut out);
        out
    }

    /// The kept files as `<folder dir>/<name>` under the account's address.
    fn tree(&self) -> Vec<PathBuf> {
        let root = self.tmp.path().join("archive").join("u@example.test");
        let mut out: Vec<PathBuf> = self.files().iter().map(|p| p.strip_prefix(&root).unwrap_or(p).to_path_buf()).collect();
        out.sort();
        out
    }

    /// The engine closes, `between` runs on its data directory, and it opens again.
    fn reopen(self, between: impl FnOnce(&Path)) -> Fixture {
        let Fixture { tmp, engine, events, account, secrets } = self;
        drop(engine);
        drop(events);
        between(tmp.path());
        let (engine, events) = open(tmp.path(), &secrets);
        Fixture { tmp, engine, events, account, secrets }
    }

    /// `mobile.db` is lost: the app opens an empty one and the user adds the account again.
    fn lose_db(self, server: &MockImap) -> Fixture {
        let mut f = self.reopen(|dir| {
            for name in ["mobile.db", "mobile.db-wal", "mobile.db-shm"] {
                let _ = std::fs::remove_file(dir.join(name));
            }
        });
        f.account = add_account(&f.engine, server);
        f
    }

    fn bin(&self) -> Vec<Value> {
        self.call("mobile.deleted.list", json!({}))["rows"].as_array().unwrap().clone()
    }

    /// The one row of `folder`, held by the phone alone, still reads whole.
    fn assert_only_copy(&self, folder: &str, n: u32) -> u64 {
        let rows = self.rows(folder);
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["subject"], json!(format!("m{n}")));
        let uid = rows[0]["uid"].as_u64().unwrap();
        assert!(uid >= LOCAL, "a uid no server gives: {uid}");
        assert_eq!(self.archived(folder), vec![uid]);
        let body = self.call("mobile.message.body", json!({ "accountId": self.account, "folder": folder, "uid": uid }));
        assert!(body["html"].as_str().unwrap_or("").contains(&format!("Html {n}.")), "{body}");
        assert_eq!(body["attachments"][0]["filename"], "a.pdf", "{body}");
        uid
    }
}

#[test]
fn archiving_keeps_the_whole_message_in_the_apps_storage() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    assert_eq!(f.archived("INBOX"), Vec::<u64>::new());
    f.archive(&[1]);
    assert_eq!(f.archived("INBOX"), vec![1]);
    let files = f.files();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].extension().unwrap(), "eml");
    assert_eq!(std::fs::read_to_string(&files[0]).unwrap(), raw(1));
    // Again changes nothing; one the server lost says so and the rest go on.
    f.archive(&[1]);
    assert_eq!(f.files().len(), 1);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[2], false));
    let r = f.call("mobile.archive.add", f.at("INBOX", &[2, 1]));
    assert_eq!(r["archived"], json!([1]));
    assert_eq!(r["failed"][0]["uid"], 2, "{r}");
    let stored = f.call("mobile.storage.get", json!({}));
    assert!(stored["accounts"][0]["archiveBytes"].as_u64().unwrap() >= raw(1).len() as u64, "{stored}");
}

/// Export .eml: the kept file, whole, with the server out of reach, and no Premium asked.
#[test]
fn an_archived_message_exports_as_its_eml() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    drop(server);
    let kept = f.call("mobile.message.raw", json!({ "accountId": f.account, "folder": "INBOX", "uid": 1 }));
    assert_eq!(kept["b64"], json!(base64::engine::general_purpose::STANDARD.encode(raw(1))));
    let r = f.call("mobile.export.file", json!({ "name": "m1.eml", "mime": "message/rfc822", "base64": kept["b64"] }));
    assert_eq!(std::fs::read_to_string(r["path"].as_str().unwrap()).unwrap(), raw(1));
}

#[test]
fn a_deleted_message_stays_as_the_phones_only_copy() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    f.apply("INBOX", &[1], "delete", None);
    assert!(server.state().find("INBOX").unwrap().messages.is_empty());
    let uid = f.assert_only_copy("INBOX", 1);
    // A pass that does not list it leaves it, and it is still an attachment's source.
    f.sync(None);
    assert_eq!(f.uids("INBOX"), vec![uid]);
    let raw_b64 = f.call("mobile.message.raw", json!({ "accountId": f.account, "folder": "INBOX", "uid": uid }));
    assert_eq!(raw_b64["b64"], json!(base64::engine::general_purpose::STANDARD.encode(raw(1))));
    // Its flags are the phone's own: nothing goes to a server.
    let r = f.apply("INBOX", &[uid], "seen", None);
    assert_eq!(r, json!({ "queued": null, "skipped": [] }));
    assert_eq!(f.rows("INBOX")[0]["seen"], true);
    // Unarchiving the only copy keeps it in the deleted bin.
    let before = f.bin().len();
    assert_eq!(f.call("mobile.archive.remove", f.at("INBOX", &[uid])), json!({ "removed": 1 }));
    assert!(f.uids("INBOX").is_empty());
    assert!(f.files().is_empty());
    let bin = f.bin();
    assert_eq!(bin.len(), before + 1, "{bin:?}");
    assert!(bin.iter().any(|b| b["hasEml"] == true), "{bin:?}");
}

#[test]
fn a_message_the_server_lost_stays() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[1, 2], false));
    f.sync(None);
    f.assert_only_copy("INBOX", 1);
}

#[test]
fn a_new_uidvalidity_finds_the_archived_message_again() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        mb.uid_validity += 1;
        for m in &mut mb.messages {
            m.uid += 10;
        }
        mb.uid_next += 10;
    });
    f.sync(None);
    let mut uids = f.uids("INBOX");
    uids.sort_unstable();
    assert_eq!(uids, vec![11, 12], "no second row");
    assert_eq!(f.archived("INBOX"), vec![11]);
}

#[test]
fn an_archived_message_follows_its_move() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.archive(&[1]);
    f.apply("INBOX", &[1], "move", Some("Work"));
    assert!(f.uids("INBOX").is_empty());
    f.sync(Some("Work"));
    let uids = f.uids("Work");
    assert_eq!(uids.len(), 1, "one row for the moved message: {uids:?}");
    assert!(uids[0] < LOCAL);
    assert_eq!(f.archived("Work"), uids);
}

#[test]
fn a_folder_the_server_drops_leaves_its_archived_mail_in_the_inbox() {
    let mut s = scenario(&[]);
    s = s.mailbox({
        let mut mb = Mailbox::new("Old");
        mb.add(msg(1));
        mb
    });
    let server = MockImap::start(s);
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Old"));
    let r = f.call("mobile.archive.add", f.at("Old", &[1]));
    assert_eq!(r["archived"], json!([1]));
    server.mutate(|s| s.mailboxes.retain(|m| m.name != "Old"));
    f.sync(None);
    f.assert_only_copy("INBOX", 1);
}

#[test]
fn unarchiving_a_message_the_server_has_drops_only_the_file() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    assert_eq!(f.call("mobile.archive.remove", f.at("INBOX", &[1])), json!({ "removed": 1 }));
    assert!(f.archived("INBOX").is_empty() && f.files().is_empty());
    assert_eq!(f.uids("INBOX"), vec![1]);
    assert!(f.bin().is_empty());
    assert_eq!(server.state().find("INBOX").unwrap().messages.len(), 1);
}

/// Delete everywhere: off the server for good (not to Trash) and out of the archive, its bytes in
/// the deleted bin.
#[test]
fn a_purge_leaves_the_server_and_the_archive() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    f.apply("INBOX", &[1], "purge", None);
    assert_eq!(server.state().find("INBOX").unwrap().messages.len(), 1);
    assert!(server.state().find("Trash").unwrap().messages.is_empty(), "not moved to Trash");
    assert_eq!(f.uids("INBOX"), vec![2]);
    assert!(f.archived("INBOX").is_empty() && f.files().is_empty());
    let bin = f.bin();
    assert_eq!(bin.len(), 1);
    assert_eq!(bin[0]["hasEml"], true);
}

#[test]
fn removing_the_account_removes_its_archive() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    f.call("mobile.accounts.remove", json!({ "accountId": f.account }));
    assert!(f.files().is_empty());
}

/// The kept file cannot be read just now: the only copy stays, it never goes without the bin.
#[test]
fn an_only_copy_that_cannot_be_read_is_not_dropped() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    f.apply("INBOX", &[1], "delete", None);
    let uid = f.uids("INBOX")[0];
    // A directory in the file's place: reading it fails, and not as "no such file".
    let path = f.files().remove(0);
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(f.engine.rpc("mobile.archive.remove", f.at("INBOX", &[uid])).is_err());
    assert_eq!(f.uids("INBOX"), vec![uid]);
    assert_eq!(f.archived("INBOX"), vec![uid]);
}

/// The server has already lost it and no pass has noticed: its attachment comes from the file.
#[test]
fn an_archived_message_reads_from_its_file_before_the_list_notices() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.engine.set_front_downloads_for_tests(false);
    f.sync(None);
    f.archive(&[1]);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[1], false));
    let body = f.call("mobile.message.body", json!({ "accountId": f.account, "folder": "INBOX", "uid": 1 }));
    assert!(body["html"].as_str().unwrap_or("").contains("Html 1."), "{body}");
    let r = f.call("mobile.attachment.fetch", json!({ "accountId": f.account, "folder": "INBOX", "uid": 1, "section": "2" }));
    let failed = f.events.wait(0, "job end", |n, v| (n == "mobile.attachment.done" || n == "mobile.attachment.failed") && v["jobId"] == r["jobId"]);
    assert!(failed["code"].is_null() && failed["error"].is_null(), "{failed}");
}

/// Older than the offline window, a moved message is never listed again: it keeps the server's
/// uid the move answered, so Delete everywhere still reaches the server.
#[test]
fn an_old_archived_message_moves_with_its_server_uid() {
    let mut mb = Mailbox::new("INBOX");
    mb.add(Message::new(1, raw(1)).with_internal_ms((now_ms() / DAY - 60) * DAY));
    let server = MockImap::start(Scenario::new().mailbox(mb).mailbox(Mailbox::new("Trash").with_attrs(&["\\HasNoChildren", "\\Trash"])).mailbox(Mailbox::new("Work")));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.archive(&[1]);
    f.call("mobile.offline.set", json!({ "accountId": f.account, "window": "1m" }));
    f.apply("INBOX", &[1], "move", Some("Work"));
    f.sync(Some("Work"));
    let uids = f.uids("Work");
    assert_eq!(uids.len(), 1, "{uids:?}");
    assert!(uids[0] < LOCAL, "{uids:?}");
    assert_eq!(f.archived("Work"), uids);
    f.apply("Work", &uids, "purge", None);
    assert!(server.state().find("Work").unwrap().messages.is_empty());
    assert!(f.files().is_empty());
}

#[test]
fn a_snoozed_archived_message_comes_back_with_its_archive() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    let mut p = f.at("INBOX", &[1]);
    p["wakeAt"] = json!(now_ms() + DAY);
    let row = f.call("mobile.snooze.create", p)["rows"][0].clone();
    let snoozed = row["snoozedMailbox"].as_str().unwrap().to_string();
    let until = Instant::now() + WAIT;
    while f.engine.rpc("mobile.snooze.cancel", json!({ "id": row["id"] })).is_err() {
        assert!(Instant::now() < until, "never woke");
        std::thread::sleep(Duration::from_millis(100));
    }
    f.sync(None);
    assert_eq!(f.archived(&snoozed), Vec::<u64>::new());
    let uids = f.uids("INBOX");
    assert_eq!(uids.len(), 1, "{uids:?}");
    assert!(uids[0] < LOCAL, "{uids:?}");
    assert_eq!(f.archived("INBOX"), uids);
}

// ── The files alone bring the archive back ──────────────────────────────────

/// `<folder>/cur/<n>` named as the desktop names a message.
fn filed(folder: &str, n: u32, flags: &[&str]) -> PathBuf {
    let flags: Vec<String> = flags.iter().map(|f| f.to_string()).collect();
    Path::new(folder).join("cur").join(mailvault_core::maildir::build_maildir_filename(n, &flags))
}

fn row<'a>(rows: &'a [Value], subject: &str) -> &'a Value {
    rows.iter().find(|r| r["subject"] == subject).unwrap_or_else(|| panic!("no {subject} in {rows:?}"))
}

#[test]
fn a_kept_file_is_named_and_placed_as_a_maildir() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.archive(&[1]);
    assert_eq!(f.tree(), vec![filed("INBOX", 1, &[])]);
    f.apply("INBOX", &[1], "delete", None);
    let uid = f.uids("INBOX")[0];
    f.apply("INBOX", &[uid], "seen", None);
    assert_eq!(f.tree(), vec![filed("INBOX", 1, &["seen"])]);
    f.apply("INBOX", &[uid], "move", Some("Work"));
    assert_eq!(f.tree(), vec![filed("Work", 1, &["seen"])]);
}

#[test]
fn a_lost_database_lists_the_kept_mail_again_from_its_files() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1, 2]);
    f.apply("INBOX", &[1], "flag", None);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[2], false));
    f.sync(None);
    let before = f.rows("INBOX");
    let f = f.lose_db(&server);
    f.sync(None);
    for _ in 0..2 {
        let rows = f.rows("INBOX");
        assert_eq!(rows.len(), 2, "no second row: {rows:?}");
        let (live, own) = (row(&rows, "m1"), row(&rows, "m2"));
        assert_eq!(live["uid"], 1, "bound to the server's copy: {rows:?}");
        assert_eq!(live["flagged"], true);
        assert!(own["uid"].as_u64().unwrap() >= LOCAL, "{rows:?}");
        assert_eq!(own["fromAddress"], row(&before, "m2")["fromAddress"]);
        assert_eq!(own["dateMs"], row(&before, "m2")["dateMs"]);
        let mut kept = f.archived("INBOX");
        kept.sort_unstable();
        assert_eq!(kept, vec![1, own["uid"].as_u64().unwrap()]);
        assert_eq!(f.files().len(), 2);
        f.sync(None);
    }
    // Deleting the restored only copy asks nothing of the server.
    let own = row(&f.rows("INBOX"), "m2")["uid"].as_u64().unwrap();
    let body = f.call("mobile.message.body", json!({ "accountId": f.account, "folder": "INBOX", "uid": own }));
    assert!(body["html"].as_str().unwrap_or("").contains("Html 2."), "{body}");
    f.apply("INBOX", &[own], "delete", None);
    assert_eq!(server.state().find("INBOX").unwrap().messages.len(), 1);
    // And it does not come back.
    let f = f.reopen(|_| {});
    f.sync(None);
    assert_eq!(f.uids("INBOX"), vec![1]);
    assert_eq!(f.files().len(), 1);
}

#[test]
fn a_moved_and_read_only_copy_comes_back_where_and_as_it_was() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.archive(&[1]);
    f.apply("INBOX", &[1], "delete", None);
    let uid = f.uids("INBOX")[0];
    f.apply("INBOX", &[uid], "seen", None);
    f.apply("INBOX", &[uid], "move", Some("Work"));
    let f = f.lose_db(&server);
    f.sync(None);
    assert!(f.uids("INBOX").is_empty());
    let uid = f.assert_only_copy("Work", 1);
    assert_eq!(f.rows("Work")[0]["seen"], true, "{uid}");
}

/// A kept file in a folder the server no longer lists is listed in the inbox.
#[test]
fn a_kept_file_of_an_unknown_folder_comes_back_in_the_inbox() {
    let server = MockImap::start(scenario(&[]));
    let f = setup(&server);
    f.sync(None);
    let dir = f.tmp.path().join("archive").join("u@example.test").join("Gone").join("cur");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(mailvault_core::maildir::build_maildir_filename(7, &[])), raw(7)).unwrap();
    f.sync(None);
    f.assert_only_copy("INBOX", 7);
    assert_eq!(f.tree(), vec![filed("INBOX", 7, &[])]);
}

#[test]
fn a_damaged_action_journal_rebuilds_the_database() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1]);
    let f = f.reopen(|dir| {
        let path = dir.join("mobile.db");
        let (page, size): (u64, u64) = {
            let c = rusqlite::Connection::open(&path).unwrap();
            c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
            let page = c.query_row("SELECT rootpage FROM sqlite_master WHERE name = 'pending_actions'", [], |r| r.get::<_, i64>(0)).unwrap();
            let size = c.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0)).unwrap();
            (page as u64, size as u64)
        };
        let mut bytes = std::fs::read(&path).unwrap();
        let at = ((page - 1) * size) as usize;
        bytes[at..at + size as usize].fill(0xFF);
        std::fs::write(&path, bytes).unwrap();
    });
    // Opened empty: the account is added again, and its archive is found.
    let mut f = f;
    f.account = add_account(&f.engine, &server);
    f.sync(None);
    assert_eq!(f.archived("INBOX"), vec![1]);
}

/// Real mail is not all `m1`: what the server's list says of a message and what its file says must
/// still be one message.
#[test]
fn restored_mail_with_awkward_headers_binds_to_the_servers_copy() {
    let plain = raw(1);
    let subject = "Subject: =?UTF-8?B?U8SFc2thaXRhIHXFviA=?=\r\n =?UTF-8?Q?lapkrit=C4=AF_=C5=A1iais_metais?=\r\n";
    let folded = plain.replace("Subject: m1\r\n", subject);
    let no_subject = raw(2).replace("Subject: m2\r\n", "");
    let no_from = raw(3).replace("From: Sender 3 <sender3@example.com>\r\n", "");
    let cased = raw(4).replace("sender4@example.com", "Sender4@Example.COM");
    let mut mb = Mailbox::new("INBOX");
    for (uid, raw) in [(1, folded), (2, no_subject), (3, no_from), (4, cased)] {
        mb.add(Message::new(uid, raw).with_internal_ms((now_ms() / DAY - 2) * DAY + uid as i64 * 1000));
    }
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let f = setup(&server);
    f.sync(None);
    f.archive(&[1, 2, 3, 4]);
    let f = f.lose_db(&server);
    f.sync(None);
    let mut uids = f.uids("INBOX");
    uids.sort_unstable();
    assert_eq!(uids, vec![1, 2, 3, 4], "{:?}", f.rows("INBOX"));
    let mut kept = f.archived("INBOX");
    kept.sort_unstable();
    assert_eq!(kept, vec![1, 2, 3, 4]);
}

/// Opening lists the unnamed files of an account already stored, with no sync asked.
#[test]
fn opening_lists_a_kept_file_no_row_names() {
    let server = MockImap::start(scenario(&[]));
    let f = setup(&server);
    f.sync(None);
    let f = f.reopen(|dir| {
        let cur = dir.join("archive").join("u@example.test").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(mailvault_core::maildir::build_maildir_filename(7, &[])), raw(7)).unwrap();
    });
    let until = Instant::now() + WAIT;
    while f.rows("INBOX").is_empty() {
        assert!(Instant::now() < until, "never listed");
        std::thread::sleep(Duration::from_millis(50));
    }
    f.assert_only_copy("INBOX", 7);
}

/// Archiving never ends in an error: what the connection would not give is journaled, and kept
/// once the server answers again.
#[test]
fn an_archive_the_connection_dropped_is_finished_later() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let r = f.call("mobile.archive.add", f.at("INBOX", &[1, 2]));
    assert_eq!(r, json!({ "archived": [], "queued": [1, 2], "failed": [] }));
    assert_eq!(f.call("mobile.archive.add", f.at("INBOX", &[1]))["queued"], json!([1]));
    let pending = f.call("mobile.actions.pending", json!({}));
    let rows = pending["pending"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "asked twice, owed once: {pending}");
    assert_eq!((&rows[0]["kind"], &rows[0]["uids"]), (&json!("archive"), &json!([1, 2])));

    server.reset_scenario(scenario(&[1, 2]));
    f.call("mobile.actions.retry", json!({}));
    f.events.final_result(rows[0]["seq"].as_i64().unwrap());
    assert_eq!(f.archived("INBOX"), vec![1, 2]);
    assert_eq!(f.files().len(), 2);
    assert_eq!(f.call("mobile.actions.pending", json!({})), json!({ "pending": [] }));
}

/// A message that left the server meanwhile ends the wait: nothing can bring it.
#[test]
fn an_owed_archive_of_a_message_that_is_gone_is_not_owed_for_ever() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    server.reset_scenario(scenario(&[1]).fault(Trigger::OnConnect, Action::DropConnection));
    assert_eq!(f.call("mobile.archive.add", f.at("INBOX", &[1]))["queued"], json!([1]));
    let seq = f.call("mobile.actions.pending", json!({}))["pending"][0]["seq"].as_i64().unwrap();
    server.reset_scenario(scenario(&[]));
    f.call("mobile.actions.retry", json!({}));
    f.events.final_result(seq);
    assert!(f.archived("INBOX").is_empty() && f.files().is_empty());
}
