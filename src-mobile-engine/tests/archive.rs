//! The phone's archive (`mobile.archive.*`): a message archived on the phone keeps its whole `.eml`
//! in the app's own storage, stays in the list and readable when the server loses it, follows a
//! move, exports, and goes only when it is unarchived, purged, or its account removed.

use base64::Engine as _;
use mailvault_mobile_engine::{Engine, MemorySecrets};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{MockImap, Scenario};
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

fn setup(server: &MockImap) -> Fixture {
    std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
    let tmp = tempfile::tempdir().unwrap();
    let secrets = Arc::new(MemorySecrets::default());
    let (engine, events) = open(tmp.path(), &secrets);
    let added = engine
        .rpc(
            "mobile.accounts.add",
            json!({ "email": "u@example.test", "password": PASSWORD, "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
        )
        .unwrap();
    assert_eq!(added["ok"], true, "{added}");
    let account = added["account"]["id"].as_str().unwrap().to_string();
    Fixture { tmp, engine, events, account }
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
        assert_eq!(self.call("mobile.archive.add", self.at("INBOX", uids)), json!({ "archived": uids, "failed": [] }));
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
        let mut out = Vec::new();
        for dir in std::fs::read_dir(self.tmp.path().join("archive")).into_iter().flatten().flatten() {
            out.extend(std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.path()));
        }
        out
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
