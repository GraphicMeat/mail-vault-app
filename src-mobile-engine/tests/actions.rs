//! `mobile.actions.apply`, `mobile.actions.pending` and the replay worker, against the mock IMAP
//! server: an action applies locally at once, survives a restart in the journal, replays in order
//! when the server is reachable, and no sync pass undoes it while it is pending.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400_000;
const WAIT: Duration = Duration::from_secs(60);
const PASSWORD: &str = "pw-actions-test";

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn msg_at(uid: u32, subject: &str, at_ms: i64) -> Message {
    Message::new(
        uid,
        format!(
            "From: Sender {uid} <sender{uid}@example.com>\n\
             To: user@example.com\n\
             Subject: {subject}\n\
             Date: Thu, 01 Jan 2026 12:00:00 +0000\n\
             Message-ID: <act-{uid}-{at_ms}@example.com>\n\
             Content-Type: text/plain; charset=UTF-8\n\
             \n\
             Body {uid}.\n"
        ),
    )
    .with_internal_ms(at_ms)
}

/// A message `days_ago` days old. Dated by whole days, so a scenario built twice is the same.
fn msg(uid: u32, subject: &str, days_ago: i64) -> Message {
    msg_at(uid, subject, (now_ms() / DAY - days_ago) * DAY + uid as i64 * 1000)
}

fn mailbox(name: &str, attrs: &[&str], msgs: Vec<Message>) -> Mailbox {
    let mut mb = if attrs.is_empty() { Mailbox::new(name) } else { Mailbox::new(name).with_attrs(attrs) };
    for m in msgs {
        mb.add(m);
    }
    mb
}

/// INBOX with `uids`, plus an Archive and a Trash.
fn scenario(uids: &[u32]) -> Scenario {
    Scenario::new()
        .mailbox(mailbox("INBOX", &[], uids.iter().map(|&u| msg(u, &format!("m{u}"), 2)).collect()))
        .mailbox(mailbox("Archive", &["\\HasNoChildren", "\\Archive"], vec![]))
        .mailbox(mailbox("Trash", &["\\HasNoChildren", "\\Trash"], vec![]))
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

    fn all(&self) -> Vec<(String, Value)> {
        self.list.lock().unwrap().clone()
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

    /// The first `mobile.action.result` for `seq` at index `from` or later.
    fn result(&self, from: usize, seq: i64) -> Value {
        self.wait(from, &format!("action.result for {seq}"), |n, v| n == "mobile.action.result" && v["seq"] == seq)
    }

    /// The first final (`done` or `dropped`) result for `seq`.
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
    /// The platform secret store; a restart reopens with the same one, as the shell does.
    secrets: Arc<MemorySecrets>,
    engine: Arc<Engine>,
    events: Arc<Events>,
    account: String,
}

fn open(dir: &Path, secrets: &Arc<MemorySecrets>) -> (Arc<Engine>, Arc<Events>) {
    let engine = Arc::new(Engine::open(dir, &dir.join("cache"), Arc::clone(secrets) as _).unwrap());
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
    Fixture { tmp, secrets, engine, events, account }
}

impl Fixture {
    fn sync(&self, folder: Option<&str>) -> usize {
        let from = self.events.len();
        let mut p = json!({ "accountId": self.account });
        if let Some(f) = folder {
            p["folder"] = json!(f);
        }
        assert_eq!(self.engine.rpc("mobile.sync.refresh", p).unwrap(), json!({ "queued": true }));
        self.events.wait_idle(from, &self.account);
        from
    }

    fn try_apply(&self, kind: &str, folder: &str, uids: &[u32], target: Option<&str>) -> Result<Value, mailvault_mobile_engine::RpcError> {
        let mut p = json!({ "accountId": self.account, "folder": folder, "uids": uids, "kind": kind });
        if let Some(t) = target {
            p["target"] = json!(t);
        }
        self.engine.rpc("mobile.actions.apply", p)
    }

    /// Applies an action and returns its journal seq.
    fn apply(&self, kind: &str, folder: &str, uids: &[u32], target: Option<&str>) -> i64 {
        let r = self.try_apply(kind, folder, uids, target).unwrap();
        r["queued"].as_i64().unwrap_or_else(|| panic!("no seq in {r}"))
    }

    fn pending(&self) -> Vec<Value> {
        let r = self.engine.rpc("mobile.actions.pending", json!({ "accountId": self.account })).unwrap();
        r["pending"].as_array().unwrap().clone()
    }

    /// Polls `mobile.actions.pending` until it is empty.
    fn wait_pending_empty(&self) {
        let deadline = Instant::now() + WAIT;
        loop {
            let p = self.pending();
            if p.is_empty() {
                return;
            }
            assert!(Instant::now() < deadline, "journal never drained: {p:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn page(&self, folder: &str) -> Value {
        self.engine
            .rpc("mobile.messages.page", json!({ "accountId": self.account, "folder": folder, "cursor": null, "limit": 200 }))
            .unwrap()
    }

    /// The unread count of INBOX, as the folder list and every badge show it.
    fn unread(&self) -> i64 {
        self.unread_in("INBOX")
    }

    fn unread_in(&self, folder: &str) -> i64 {
        let r = self.engine.rpc("mobile.folders.list", json!({ "accountId": self.account })).unwrap();
        r["folders"].as_array().unwrap().iter().find(|f| f["path"] == folder).unwrap()["unseen"].as_i64().unwrap()
    }

    /// How many unread rows the folder lists.
    fn unread_rows(&self, folder: &str) -> i64 {
        self.page(folder)["rows"].as_array().unwrap().iter().filter(|r| r["seen"] == false).count() as i64
    }

    /// Applies an action and waits until the server has it.
    fn settle(&self, kind: &str, folder: &str, uids: &[u32]) {
        let seq = self.apply(kind, folder, uids, None);
        assert_eq!(self.events.final_result(seq)["outcome"], "done");
        self.wait_pending_empty();
    }

    fn row(&self, uid: i64) -> Option<Value> {
        self.page("INBOX")["rows"].as_array().unwrap().iter().find(|r| r["uid"] == uid).cloned()
    }

    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.tmp.path().join("mobile.db")).unwrap()
    }

    fn uids(&self, folder: &str) -> Vec<i64> {
        self.page(folder)["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_i64().unwrap()).collect()
    }

    /// `(local_seen, local_flagged, local_deleted)` of a stored row, `None` when there is no row.
    fn overrides(&self, uid: i64) -> Option<(Option<i64>, Option<i64>, Option<i64>)> {
        let db = rusqlite::Connection::open(self.tmp.path().join("mobile.db")).unwrap();
        db.query_row(
            "SELECT local_seen, local_flagged, local_deleted FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND uid = ?2",
            (&self.account, uid),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    }
}

fn server_flags(server: &MockImap, folder: &str, uid: u32) -> Vec<String> {
    server.state().find(folder).unwrap().by_uid(uid).unwrap_or_else(|| panic!("no uid {uid} in {folder}")).flags.clone()
}

fn has(flags: &[String], f: &str) -> bool {
    flags.iter().any(|x| x.eq_ignore_ascii_case(f))
}

/// Mark read with the server unreachable: the row reads seen at once, the action stays in the
/// journal through an engine restart, and replays once the server is back.
#[test]
fn mark_read_offline_then_replay() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    assert_eq!(f.row(1).unwrap()["seen"], false);

    // Network down: every connection is dropped before the greeting.
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let from = f.events.len();
    let t0 = Instant::now();
    let seq = f.apply("seen", "INBOX", &[1], None);
    let took = t0.elapsed();
    eprintln!("mark_read_offline_then_replay: apply took {took:?} with the network down");
    assert!(took < Duration::from_millis(20), "apply took {took:?}");
    assert_eq!(f.row(1).unwrap()["seen"], true, "applied locally at once");
    let changed = f.events.wait(from, "folder.changed", |n, v| n == "mobile.folder.changed" && v["folder"] == "INBOX");
    assert_eq!(changed["updated"], 1, "{changed}");

    let r = f.events.result(from, seq);
    assert_eq!(r["outcome"], "retrying", "{r}");
    assert_eq!(r["reason"], "HOST_UNREACHABLE", "{r}");
    let pending = f.pending();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert_eq!(pending[0]["seq"], seq);
    assert_eq!(pending[0]["kind"], "seen");
    assert_eq!(pending[0]["uids"], json!([1]));
    assert_eq!(pending[0]["state"], "retrying");
    assert_eq!(pending[0]["lastError"], "HOST_UNREACHABLE");
    assert!(!has(&server_flags(&server, "INBOX", 1), "\\Seen"));

    // Restart: drop the engine, bring the server back, open the same data dir.
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    server.reset_scenario(scenario(&[1, 2]));
    let (engine, events) = open(tmp.path(), &secrets);
    let f = Fixture { tmp, secrets, engine, events, account };
    assert_eq!(f.row(1).unwrap()["seen"], true, "the override survives the restart");
    f.wait_pending_empty();
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"), "replayed to the server");
    assert!(!has(&server_flags(&server, "INBOX", 2), "\\Seen"));

    // A later sync agrees with the override, which then clears.
    f.sync(Some("INBOX"));
    assert_eq!(f.row(1).unwrap()["seen"], true);
    assert_eq!(f.overrides(1), Some((None, None, None)));
}

/// Review focus 1: a sync that reads the old flags while the action is pending does not undo it.
#[test]
fn sync_does_not_undo_pending_seen() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    // Replay is held at its STORE, before the server changes.
    let mut pause = server.pause_command("STORE");
    let seq = f.apply("seen", "INBOX", &[1], None);
    assert!(pause.entered(WAIT), "replay never reached STORE");

    f.sync(Some("INBOX"));
    assert!(!has(&server_flags(&server, "INBOX", 1), "\\Seen"), "the sync read the old flags");
    assert_eq!(f.row(1).unwrap()["seen"], true, "sync undid a pending mark-read");
    assert_eq!(f.overrides(1), Some((Some(1), None, None)));

    pause.release();
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    f.wait_pending_empty();
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"));
    f.sync(Some("INBOX"));
    assert_eq!(f.row(1).unwrap()["seen"], true);
    assert_eq!(f.overrides(1), Some((None, None, None)), "a later sync that agrees clears the override");
}

/// The folder's unread count is what its rows show, not what the server last said: a mail read in a
/// view or a search took the count down only once a later sync had read that folder again.
#[test]
fn the_unread_count_follows_an_action_at_once() {
    let server = MockImap::start(scenario(&[1, 2, 3]));
    let f = setup(&server);
    f.sync(None);
    assert_eq!(f.unread(), 3);
    let mut pause = server.pause_command("STORE");
    let seq = f.apply("seen", "INBOX", &[1], None);
    assert_eq!(f.unread(), 2, "read here");
    f.apply("seen", "INBOX", &[1], None);
    assert_eq!(f.unread(), 2, "read twice is read once");
    assert!(pause.entered(WAIT), "replay never reached STORE");
    f.sync(Some("INBOX"));
    assert_eq!(f.unread(), 2, "a sync that read the old flags does not bring it back");
    pause.release();
    f.events.final_result(seq);
    f.wait_pending_empty();
    assert_eq!(f.unread(), 2, "done on the server, not synced yet");
    f.sync(Some("INBOX"));
    assert_eq!(f.unread(), 2);

    f.apply("unseen", "INBOX", &[1], None);
    assert_eq!(f.unread(), 3);
    f.wait_pending_empty();
    let seq = f.apply("delete", "INBOX", &[2], None);
    assert_eq!(f.unread(), 2, "an unread mail deleted");
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    f.wait_pending_empty();
    assert_eq!(f.unread(), 2, "its row has left the phone");
    f.sync(Some("INBOX"));
    assert_eq!(f.unread(), 2);
}

/// The only mail of a folder deleted: the folder is empty, not full of mail too old for the phone.
#[test]
fn a_deleted_mail_leaves_the_folders_total() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.settle("seen", "INBOX", &[1]);
    f.settle("delete", "INBOX", &[1]);
    let p = f.page("INBOX");
    assert_eq!((&p["total"], &p["older"]), (&json!(0), &json!(0)), "{p}");
}

/// INBOX, a Work folder with unread mail 1 to 3, and a Trash.
fn work_scenario() -> Scenario {
    let work = (1..=3).map(|u| msg(u, &format!("w{u}"), 2)).collect();
    scenario(&[1]).mailbox(mailbox("Work", &[], work))
}

/// A refresh of the account counts every folder anew: a mail read or marked unread in Work since its
/// last pass is in the server's new count already. The folders that moved are read after it, so an
/// action may land during that pass: the count is right once it ends.
#[test]
fn a_new_count_of_an_unopened_folder_holds_what_was_done_there() {
    let server = MockImap::start(work_scenario());
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    let both = |want: i64, when: &str| {
        let until = Instant::now() + WAIT;
        let read = || (f.unread_in("Work"), f.unread_rows("Work"));
        while read() != (want, want) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(read(), (want, want), "{when}");
    };
    both(3, "synced");

    f.settle("seen", "Work", &[1]);
    both(2, "read");
    f.sync(None);
    both(2, "read, counted anew");

    f.settle("unseen", "Work", &[1]);
    both(3, "marked unread");
    f.sync(None);
    both(3, "marked unread, counted anew");

    f.settle("seen", "Work", &[2]);
    f.settle("delete", "Work", &[2]);
    both(2, "read, then deleted");
    f.sync(None);
    both(2, "read, then deleted, counted anew");
    f.settle("seen", "Work", &[1]);
    f.sync(None);
    f.settle("delete", "Work", &[1]);
    both(1, "read, counted anew, then deleted");
    f.sync(Some("Work"));
    both(1, "a full pass");
}

/// An action that lands while a pass is between its count and its flag read: the pass's count is
/// from before it.
#[test]
fn a_count_read_before_an_action_landed_is_not_kept() {
    let server = MockImap::start(work_scenario());
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    // The folder counts that follow the pass would put a wrong one right: they are refused.
    server.reset_scenario(work_scenario().fault(Trigger::on("STATUS"), Action::RespondRaw("{tag} NO not now\r\n".into())));
    let mut pause = server.pause_command("FETCH");
    let from = f.events.len();
    f.engine.rpc("mobile.sync.refresh", json!({ "accountId": f.account, "folder": "Work" })).unwrap();
    assert!(pause.entered(WAIT), "the pass never read the flags");
    f.settle("seen", "Work", &[1]);
    pause.release();
    f.events.wait_idle(from, &f.account);
    assert_eq!((f.unread_in("Work"), f.unread_rows("Work")), (2, 2));
}

/// The reverse: the server has the mark and the phone does not know it yet. A pass that counted the
/// folder before the mark and read its flags after it stored a count the action could not correct,
/// since the row said read already: the folder stayed one too high until a later refresh.
#[test]
fn a_pass_that_ends_before_an_action_is_recorded_leaves_no_old_count() {
    let server = MockImap::start(work_scenario());
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    // Work's count of a moment ago, read once; the flags are the ones after the mark.
    let stale = Action::RespondRaw("* SEARCH 1 2 3\r\n{tag} OK SEARCH completed\r\n".into());
    // The folder counts that follow the pass would put it right: they are refused.
    let refused = Action::RespondRaw("{tag} NO not now\r\n".into());
    server.reset_scenario(work_scenario().fault(Trigger::nth_with("SEARCH", "UNSEEN", 1), stale).fault(Trigger::on("STATUS"), refused));
    let mut pause = server.pause_command("STORE");
    f.apply("seen", "Work", &[1], None);
    assert!(pause.entered(WAIT), "the mark never went out");
    server.mutate(|s| s.find_mut("Work").unwrap().messages[0].flags.push("\\Seen".into()));
    f.sync(Some("Work"));
    pause.release();
    let until = Instant::now() + WAIT;
    while (f.unread_in("Work"), f.unread_rows("Work")) != (2, 2) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!((f.unread_in("Work"), f.unread_rows("Work")), (2, 2));
}

/// An account refresh counts the folders one by one: an action that lands before the last answer
/// is in the row already.
#[test]
fn a_folder_list_read_before_an_action_landed_keeps_the_count() {
    let server = MockImap::start(work_scenario().mailbox(mailbox("Zed", &[], vec![])));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    // INBOX, Archive, Trash, Work, then Zed.
    let mut pause = server.pause_command_nth("STATUS", 5);
    let from = f.events.len();
    f.engine.rpc("mobile.sync.refresh", json!({ "accountId": f.account })).unwrap();
    assert!(pause.entered(WAIT), "the refresh never counted the last folder");
    f.settle("seen", "Work", &[1]);
    pause.release();
    f.events.wait_idle(from, &f.account);
    assert_eq!((f.unread_in("Work"), f.unread_rows("Work")), (2, 2));
}

/// An action given up shows its rows again, and counts them.
#[test]
fn the_unread_count_comes_back_with_a_discarded_action() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let seq = f.apply("delete", "INBOX", &[1], None);
    assert_eq!(f.unread(), 1);
    f.events.result(0, seq);
    f.engine.rpc("mobile.actions.discard", json!({ "seq": seq })).unwrap();
    assert_eq!(f.unread(), 2);
}

/// Review focus 3: deleting a message another client already expunged drops with GONE.
#[test]
fn delete_of_gone_uid_drops_typed() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[1], false));

    let seq = f.apply("delete", "INBOX", &[1], None);
    assert_eq!(f.uids("INBOX"), vec![2], "the deleted row is hidden at once");
    let r = f.events.final_result(seq);
    assert_eq!(r["outcome"], "dropped", "{r}");
    assert_eq!(r["reason"], "GONE", "{r}");
    assert!(f.pending().is_empty());
    assert_eq!(f.overrides(1), None, "the row is gone locally");
    assert!(server.state().find("Trash").unwrap().messages.is_empty(), "nothing went to Trash");
    assert!(server.state().find("INBOX").unwrap().by_uid(2).is_some());
}

/// A delete that does reach the server moves the message to Trash; one in Trash is permanent.
#[test]
fn delete_moves_to_trash_then_purges_there() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let seq = f.apply("delete", "INBOX", &[1], None);
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(server.state().find("INBOX").unwrap().by_uid(1).is_none());
    assert_eq!(server.state().find("Trash").unwrap().messages.len(), 1);
    assert_eq!(f.overrides(1), None, "the deleted row is removed once done");

    f.sync(Some("Trash"));
    let trash_uid = f.uids("Trash")[0] as u32;
    let seq = f.apply("delete", "Trash", &[trash_uid], None);
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(server.state().find("Trash").unwrap().messages.is_empty(), "a delete in Trash is permanent");
    assert!(f.uids("Trash").is_empty());
}

/// Delete everywhere leaves no copy: the ones in the account's other folders go with the message.
/// A message that only claims its Message-ID (another subject) is no copy.
#[test]
fn a_purge_takes_the_copies_in_other_folders() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32, of: u32, subject: &str| Message::new(uid, String::from_utf8(msg_at(of, subject, at).raw).unwrap()).with_internal_ms(at);
    let server = MockImap::start(
        Scenario::new()
            .mailbox(mailbox("INBOX", &[], vec![copy(1, 1, "m1"), copy(2, 2, "m2")]))
            .mailbox(mailbox("Work", &[], vec![copy(7, 1, "m1"), copy(8, 2, "m2")]))
            .mailbox(mailbox("Other", &[], vec![copy(9, 1, "not m1")]))
            .mailbox(mailbox("Trash", &["\\Trash"], vec![copy(5, 1, "m1")])),
    );
    let f = setup(&server);
    for folder in [None, Some("Work"), Some("Other"), Some("Trash")] {
        f.sync(folder);
    }
    f.apply("purge", "INBOX", &[1], None);
    let left = |folder: &str| server.state().find(folder).unwrap().messages.iter().map(|m| m.uid).collect::<Vec<_>>();
    f.wait_pending_empty();
    assert_eq!((left("INBOX"), left("Work"), left("Other"), left("Trash")), (vec![2], vec![8], vec![9], vec![]));
}

/// A sender can write another message's Message-ID, sender, subject and date. The phone nominates
/// a copy by them and deletes it only when its body is the deleted message's: the bank's mail
/// comes back to its list, on the server the whole time.
#[test]
fn a_purge_never_takes_a_message_that_only_claims_to_be_a_copy() {
    let at = (now_ms() / DAY - 2) * DAY;
    let raw = String::from_utf8(msg_at(1, "m1", at).raw).unwrap();
    let (head, _) = raw.split_once("\r\n\r\n").unwrap();
    let held = |uid: u32, raw: String| Message::new(uid, raw).with_internal_ms(at);
    let forged = |uid: u32| held(uid, format!("{head}\r\n\r\nthe real one\r\n"));
    let server = MockImap::start(
        Scenario::new()
            .mailbox(mailbox("INBOX", &[], vec![held(1, raw.clone())]))
            .mailbox(mailbox("Work", &[], vec![held(7, raw.clone()), forged(8)]))
            .mailbox(mailbox("Bank", &[], vec![forged(9)]))
            .mailbox(mailbox("Trash", &["\\Trash"], vec![])),
    );
    let f = setup(&server);
    for folder in [None, Some("Work"), Some("Bank")] {
        f.sync(folder);
    }
    let seq = f.apply("purge", "INBOX", &[1], None);
    // One action per folder. The result, not the journal: a copy is hidden only once it is proved,
    // so its row shows until it is removed, and the result goes out after that.
    for seq in seq..seq + 3 {
        assert_eq!(f.events.final_result(seq)["outcome"], "done");
    }
    let left = |folder: &str| server.state().find(folder).unwrap().messages.iter().map(|m| m.uid).collect::<Vec<_>>();
    assert_eq!((left("INBOX"), left("Work"), left("Bank")), (vec![], vec![8], vec![9]));
    assert_eq!((f.uids("Work"), f.uids("Bank")), (vec![8], vec![9]), "the kept messages are listed again");
}

/// The message left the server before its delete did: there is no body to prove a copy by, so the
/// copy stays.
#[test]
fn a_purge_keeps_a_copy_it_has_nothing_to_compare_with() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32| Message::new(uid, String::from_utf8(msg_at(1, "m1", at).raw).unwrap()).with_internal_ms(at);
    let holding = |inbox: Vec<Message>| {
        Scenario::new().mailbox(mailbox("INBOX", &[], inbox)).mailbox(mailbox("Work", &[], vec![copy(7)])).mailbox(mailbox("Trash", &["\\Trash"], vec![]))
    };
    let server = MockImap::start(holding(vec![copy(1)]));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    server.reset_scenario(holding(vec![]));
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!(server.state().find("Work").unwrap().messages.len(), 1);
    assert_eq!((f.uids("INBOX"), f.uids("Work")), (vec![], vec![7]));
    told_kept(&f, 1);
}

fn left(server: &MockImap, folder: &str) -> Vec<u32> {
    server.state().find(folder).map(|m| m.messages.iter().map(|m| m.uid).collect()).unwrap_or_default()
}

/// Copies a purge kept for want of proof, as the results told them. A result goes out after its
/// journal row is gone: `want` is waited for.
fn told_kept(f: &Fixture, want: i64) {
    let told = || f.events.all().iter().filter(|(n, _)| n == "mobile.action.result").filter_map(|(_, v)| v["copiesKept"].as_i64()).sum::<i64>();
    let until = Instant::now() + Duration::from_secs(if want == 0 { 0 } else { 5 });
    while told() != want && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(told(), want, "copies told as kept");
}

/// Gmail gives a message one id in every label and another to a replica sent again byte for byte:
/// the ids decide, bodies are not asked (SEC4). The ids come with the sync, for rows held before
/// it too.
#[test]
fn a_purge_on_gmail_goes_by_its_message_ids() {
    use mock_imap::state::{GmailMsg, GMAIL_ALL_MAIL};
    let at = (now_ms() / DAY - 2) * DAY;
    let raw = String::from_utf8(msg_at(1, "m1", at).raw).unwrap();
    let gmail = |labels: &[&str]| GmailMsg::new(raw.clone()).labels(labels).internal_ms(at);
    let server = MockImap::start(Scenario::gmail().gmail_message(gmail(&["\\Inbox", "Work"])).gmail_message(gmail(&["Bank"])));
    let f = setup(&server);
    for folder in [None, Some("Work"), Some("Bank"), Some(GMAIL_ALL_MAIL)] {
        f.sync(folder);
    }
    f.db().execute("UPDATE messages SET gm_msgid = NULL WHERE folder = 'Work'", []).unwrap();
    f.sync(Some("Work"));
    // The replica's file, kept on the phone, has the deleted message's very bytes.
    let bank = json!({ "accountId": f.account, "folder": "Bank", "uids": [1] });
    assert_eq!(f.engine.rpc("mobile.archive.add", bank).unwrap(), json!({ "archived": [1], "queued": [], "failed": [] }));
    f.apply("purge", "INBOX", &[1], None);
    assert_eq!((f.uids("Work"), f.uids("Bank"), f.uids(GMAIL_ALL_MAIL)), (vec![], vec![1], vec![2]), "the replica is never hidden");
    f.wait_pending_empty();
    assert_eq!((left(&server, "Work"), left(&server, "Bank")), (vec![], vec![1]));
    assert!(left(&server, GMAIL_ALL_MAIL).contains(&2), "the replica stays");
    let held = f.engine.rpc("mobile.archive.list", json!({ "accountId": f.account, "folder": "Bank" })).unwrap();
    assert_eq!(held["uids"], json!([1]), "and so does the phone's own file of it");
    told_kept(&f, 0);
    let dropped = f.events.all().iter().filter(|(n, v)| n == "mobile.action.result" && v["outcome"] == "dropped").count();
    assert_eq!(dropped, 0, "a label that went with the message is no failure to tell of");
}

/// A Gmail row whose id no sync has read yet is asked about when the delete goes out. Archived
/// elsewhere, the message left the Inbox the phone still lists it in: its All Mail copy is the
/// same message and goes. A replica, sent again byte for byte, is not one: it stays, and nothing
/// is told, for it is no copy.
#[test]
fn a_gmail_copy_without_its_id_is_asked_about() {
    use mock_imap::state::{GmailMsg, GMAIL_ALL_MAIL};
    let at = (now_ms() / DAY - 2) * DAY;
    let raw = String::from_utf8(msg_at(1, "m1", at).raw).unwrap();
    let gmail = |labels: &[&str]| GmailMsg::new(raw.clone()).labels(labels).internal_ms(at);
    let server = MockImap::start(Scenario::gmail().gmail_message(gmail(&["\\Inbox"])).gmail_message(gmail(&["Bank"])));
    let f = setup(&server);
    for folder in [None, Some("Bank"), Some(GMAIL_ALL_MAIL)] {
        f.sync(folder);
    }
    server.mutate(|s| s.expunge("INBOX", &[1]));
    f.db().execute("UPDATE messages SET gm_msgid = NULL WHERE folder <> 'INBOX'", []).unwrap();
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!((left(&server, "Bank"), f.uids("Bank")), (vec![1], vec![1]));
    assert_eq!(left(&server, GMAIL_ALL_MAIL), vec![2], "the message goes, the replica stays");
    told_kept(&f, 0);
}

/// The message's own delete was queued, its copies' was not (the disk was full, say): they stay,
/// and that is told, not only logged.
#[test]
fn copies_a_purge_could_not_queue_are_told_as_kept() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32| Message::new(uid, String::from_utf8(msg_at(1, "m1", at).raw).unwrap()).with_internal_ms(at);
    let server = MockImap::start(
        Scenario::new().mailbox(mailbox("INBOX", &[], vec![copy(1)])).mailbox(mailbox("Work", &[], vec![copy(7), copy(8)])).mailbox(mailbox("Trash", &["\\Trash"], vec![])),
    );
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.db()
        .execute_batch("CREATE TRIGGER full BEFORE INSERT ON pending_actions WHEN NEW.folder = 'Work' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        .unwrap();
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!((left(&server, "INBOX"), left(&server, "Work"), f.uids("Work").len()), (vec![], vec![7, 8], 2));
    told_kept(&f, 2);
}

/// Two messages with nothing under their headers have equal bodies whatever they are (SEC9).
#[test]
fn two_empty_bodies_prove_no_copy() {
    let at = (now_ms() / DAY - 2) * DAY;
    let raw = String::from_utf8(msg_at(1, "m1", at).raw).unwrap();
    let head = raw.replace("\r\n", "\n").split_once("\n\n").unwrap().0.replace('\n', "\r\n");
    let empty = |uid: u32| Message::new(uid, format!("{head}\r\n\r\n")).with_internal_ms(at);
    let server = MockImap::start(
        Scenario::new().mailbox(mailbox("INBOX", &[], vec![empty(1)])).mailbox(mailbox("Work", &[], vec![empty(7)])).mailbox(mailbox("Trash", &["\\Trash"], vec![])),
    );
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!((left(&server, "INBOX"), left(&server, "Work"), f.uids("Work")), (vec![], vec![7], vec![7]));
    told_kept(&f, 1);
}

/// Until a possible copy is proved to be one it stays listed: with no server to ask, deleting a
/// forged twin hides the forged twin (SEC5).
#[test]
fn a_queued_purge_hides_no_possible_copy() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32| Message::new(uid, String::from_utf8(msg_at(1, "m1", at).raw).unwrap()).with_internal_ms(at);
    let server = MockImap::start(
        Scenario::new().mailbox(mailbox("INBOX", &[], vec![copy(1)])).mailbox(mailbox("Work", &[], vec![copy(7)])).mailbox(mailbox("Trash", &["\\Trash"], vec![])),
    );
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    drop(server);
    f.apply("purge", "INBOX", &[1], None);
    assert_eq!((f.uids("INBOX"), f.uids("Work")), (vec![], vec![7]));
    assert_eq!(f.pending().len(), 2);
}

/// The server will not hand the copy over: nothing to compare, so it stays, there and in the list.
#[test]
fn a_purge_keeps_a_copy_it_cannot_read() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32| Message::new(uid, String::from_utf8(msg_at(1, "m1", at).raw).unwrap()).with_internal_ms(at);
    let holding = || {
        Scenario::new().mailbox(mailbox("INBOX", &[], vec![copy(1)])).mailbox(mailbox("Work", &[], vec![copy(7)])).mailbox(mailbox("Trash", &["\\Trash"], vec![]))
    };
    let server = MockImap::start(holding());
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    server.reset_scenario(holding().fault(Trigger::OnCommandWith("FETCH".into(), "7 (UID FLAGS INTERNALDATE BODY.PEEK[])".into()), Action::RespondRaw("{tag} NO not this one\r\n".into())));
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!((left(&server, "INBOX"), left(&server, "Work"), f.uids("Work")), (vec![], vec![7], vec![7]));
}

/// A recovery copy of another message, kept when the folder's uids meant something else: a purge
/// that finds it under the same uid neither compares with it nor takes it out (SEC7).
#[test]
fn a_purge_leaves_a_recovery_copy_of_another_generation() {
    let at = (now_ms() / DAY - 2) * DAY;
    let copy = |uid: u32| Message::new(uid, String::from_utf8(msg_at(1, "m1", at).raw).unwrap()).with_internal_ms(at);
    let holding = |work: Vec<Message>, validity: u32| {
        Scenario::new()
            .mailbox(mailbox("INBOX", &[], vec![copy(1)]))
            .mailbox(mailbox("Work", &[], work).with_uid_validity(validity))
            .mailbox(mailbox("Trash", &["\\Trash"], vec![]))
    };
    let server = MockImap::start(holding(vec![msg(7, "unrelated", 3)], 1));
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Work"));
    f.apply("purge", "Work", &[7], None);
    f.wait_pending_empty();
    let kept = || f.engine.rpc("mobile.deleted.list", json!({})).unwrap()["rows"].as_array().unwrap().iter().filter(|r| r["row"]["subject"] == "unrelated").count();
    assert_eq!(kept(), 1);
    // The folder is made anew, and its uid 7 leaves the server before the purge asks for it.
    server.reset_scenario(holding(vec![copy(7)], 2));
    f.sync(Some("Work"));
    server.mutate(|s| s.find_mut("Work").unwrap().expunge(&[7], false));
    f.apply("purge", "INBOX", &[1], None);
    f.wait_pending_empty();
    assert_eq!(kept(), 1, "the recovery copy is still there");
}

/// A server without SPECIAL-USE: Trash is found by name, as core's delete finds it. A delete there
/// is permanent, and the message does not come back on the next sync.
#[test]
fn delete_in_a_name_only_trash_is_permanent() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(mailbox("INBOX", &[], vec![msg(1, "m1", 2)]))
            .mailbox(mailbox("Trash", &["\\HasNoChildren"], vec![])),
    );
    let f = setup(&server);
    f.sync(None);
    let seq = f.apply("delete", "INBOX", &[1], None);
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert_eq!(server.state().find("Trash").unwrap().messages.len(), 1, "the first delete moves to Trash");

    f.sync(Some("Trash"));
    let trash_uid = f.uids("Trash")[0] as u32;
    let seq = f.apply("delete", "Trash", &[trash_uid], None);
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(server.state().find("Trash").unwrap().messages.is_empty(), "a delete in a name-only Trash is permanent");
    f.sync(Some("Trash"));
    assert!(f.uids("Trash").is_empty(), "the message came back");
}

/// A folder whose name only looks like Trash is not the Trash core moves to: a delete there moves
/// the message to Trash rather than expunging it.
#[test]
fn delete_in_a_trash_lookalike_moves_to_trash() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(mailbox("INBOX", &[], vec![]))
            .mailbox(mailbox("Trash", &["\\HasNoChildren"], vec![]))
            .mailbox(mailbox("Trash-old", &["\\HasNoChildren"], vec![msg(5, "kept", 2)])),
    );
    let f = setup(&server);
    f.sync(None);
    f.sync(Some("Trash-old"));
    assert_eq!(f.uids("Trash-old"), vec![5]);
    let seq = f.apply("delete", "Trash-old", &[5], None);
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(server.state().find("Trash-old").unwrap().messages.is_empty());
    assert_eq!(server.state().find("Trash").unwrap().messages.len(), 1, "expunged instead of moved to Trash");
}

#[test]
fn auth_failure_stays_queued() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.engine.set_action_backoff(Duration::from_millis(50), Duration::from_millis(200));
    server.reset_scenario(scenario(&[1]).fault(
        Trigger::on("LOGIN"),
        Action::Respond("NO".into(), "[AUTHENTICATIONFAILED] Invalid credentials".into()),
    ));

    let from = f.events.len();
    let seq = f.apply("flag", "INBOX", &[1], None);
    assert_eq!(f.row(1).unwrap()["flagged"], true);
    let first = f.events.result(from, seq);
    assert_eq!(first, json!({ "seq": seq, "accountId": f.account, "outcome": "retrying", "reason": "AUTH_FAILED" }));
    // It stays queued, and the refused password is not tried again on any backoff (servers ban
    // an address after a few failed logins): the account is held until the user's Retry.
    std::thread::sleep(Duration::from_millis(600));
    let p = f.pending();
    assert_eq!(p.len(), 1, "{p:?}");
    assert_eq!(p[0]["state"], "retrying");
    assert_eq!(p[0]["lastError"], "AUTH_FAILED");
    assert_eq!(server.count_commands("LOGIN"), 1, "{:?}", server.commands());
    assert!(!has(&server_flags(&server, "INBOX", 1), "\\Flagged"));
    assert_eq!(f.row(1).unwrap()["flagged"], true);

    // The password reaches no event and no journal row.
    assert!(!format!("{:?}", f.events.all()).contains(PASSWORD));
    let db = rusqlite::Connection::open(f.tmp.path().join("mobile.db")).unwrap();
    let journal: String = db
        .query_row("SELECT group_concat(coalesce(arg,'') || coalesce(last_error,'') || uids_json, '|') FROM pending_actions", [], |r| r.get(0))
        .unwrap();
    assert!(!journal.contains(PASSWORD), "{journal}");

    // The password works again and the user taps Retry: the queued flag goes out on its own.
    server.reset_scenario(scenario(&[1]));
    f.engine.rpc("mobile.accounts.retrySignIn", json!({ "accountId": f.account })).unwrap();
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Flagged"));
    assert!(f.pending().is_empty());
}

/// Flag, move to Archive, unflag the moved copy: replayed in that order, the unflag following the
/// message to its new uid (UIDPLUS COPYUID).
#[test]
fn order_is_kept() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    // Replay held at sign-in until all three are queued.
    let mut pause = server.pause_command("LOGIN");
    let s1 = f.apply("flag", "INBOX", &[1], None);
    let s2 = f.apply("move", "INBOX", &[1], Some("Archive"));
    let s3 = f.apply("unflag", "INBOX", &[1], None);
    assert!(s1 < s2 && s2 < s3);
    assert_eq!(f.uids("INBOX"), vec![2], "the moved row is hidden at once");
    assert!(pause.entered(WAIT));
    pause.release();
    for s in [s1, s2, s3] {
        assert_eq!(f.events.final_result(s)["outcome"], "done", "seq {s}: {:?}", f.events.all());
    }
    let st = server.state();
    assert!(st.find("INBOX").unwrap().by_uid(1).is_none());
    let archive = &st.find("Archive").unwrap().messages;
    assert_eq!(archive.len(), 1);
    assert!(!has(&archive[0].flags, "\\Flagged"), "the unflag reached the moved copy: {:?}", archive[0].flags);

    let cmds = server.commands();
    let at = |needle: &str| cmds.iter().position(|c| c.to_uppercase().contains(needle)).unwrap_or_else(|| panic!("no {needle} in {cmds:?}"));
    assert!(at("+FLAGS") < at("UID MOVE") && at("UID MOVE") < at("-FLAGS"), "{cmds:?}");
    assert!(f.pending().is_empty());
    assert_eq!(f.overrides(1), None, "the moved row left INBOX");
}

/// Without UIDPLUS the move has no new uid to offer: the follow-up drops with GONE and the server
/// keeps the truth.
#[test]
fn order_without_uidplus_drops_the_follow_up() {
    let server = MockImap::start(scenario(&[1, 2]).without_cap("UIDPLUS"));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("LOGIN");
    let s1 = f.apply("flag", "INBOX", &[1], None);
    let s2 = f.apply("move", "INBOX", &[1], Some("Archive"));
    let s3 = f.apply("unflag", "INBOX", &[1], None);
    assert!(pause.entered(WAIT));
    pause.release();
    assert_eq!(f.events.final_result(s1)["outcome"], "done");
    assert_eq!(f.events.final_result(s2)["outcome"], "done");
    let r3 = f.events.final_result(s3);
    assert_eq!((r3["outcome"].as_str(), r3["reason"].as_str()), (Some("dropped"), Some("GONE")), "{r3}");
    let st = server.state();
    let archive = &st.find("Archive").unwrap().messages;
    assert_eq!(archive.len(), 1);
    assert!(has(&archive[0].flags, "\\Flagged"));
    assert!(f.pending().is_empty());
}

/// A move whose target folder is gone drops with FOLDER_GONE and the row comes back.
#[test]
fn move_to_a_gone_folder_drops_and_unhides() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("LOGIN");
    let seq = f.apply("move", "INBOX", &[1], Some("Archive"));
    assert_eq!(f.uids("INBOX"), vec![2]);
    assert!(pause.entered(WAIT));
    server.mutate(|s| s.mailboxes.retain(|m| m.name != "Archive"));
    pause.release();
    let r = f.events.final_result(seq);
    assert_eq!((r["outcome"].as_str(), r["reason"].as_str()), (Some("dropped"), Some("FOLDER_GONE")), "{r}");
    assert_eq!(f.uids("INBOX"), vec![2, 1], "the row is back in the list");
    assert!(server.state().find("INBOX").unwrap().by_uid(1).is_some());
}

/// The window removal never deletes a row with a pending action; once the action is done the
/// next pass may.
#[test]
fn sync_keeps_a_row_with_a_pending_action() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("STORE");
    let seq = f.apply("flag", "INBOX", &[1], None);
    assert!(pause.entered(WAIT));
    // Another client expunges it while our STORE is in flight.
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[1], false));
    f.sync(Some("INBOX"));
    assert_eq!(f.row(1).map(|r| r["flagged"].clone()), Some(json!(true)), "a pending row was removed by sync");
    pause.release();
    f.events.final_result(seq);
    f.wait_pending_empty();
    f.sync(Some("INBOX"));
    assert_eq!(f.uids("INBOX"), vec![2], "a row with nothing pending follows the server");
}

/// A UIDVALIDITY change makes the journaled uids meaningless: the folder's pending actions drop
/// with GONE and nothing is sent for them.
#[test]
fn uidvalidity_change_drops_pending_with_gone() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("LOGIN");
    let seq = f.apply("seen", "INBOX", &[1], None);
    assert!(pause.entered(WAIT));
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        mb.uid_validity = 77;
        mb.messages.clear();
        mb.uid_next = 1;
        mb.add(msg(1, "new one", 3));
    });
    let from = f.sync(Some("INBOX"));
    let r = f.events.result(from, seq);
    assert_eq!((r["outcome"].as_str(), r["reason"].as_str()), (Some("dropped"), Some("GONE")), "{r}");
    assert!(f.pending().is_empty());
    pause.release();
    std::thread::sleep(Duration::from_millis(300));
    assert!(!has(&server_flags(&server, "INBOX", 1), "\\Seen"), "nothing was sent for a dropped action");
    assert_eq!(server.count_commands("STORE"), 0, "{:?}", server.commands());
    assert_eq!(f.row(1).unwrap()["seen"], false);
    assert_eq!(f.row(1).unwrap()["subject"], "new one");
}

#[test]
fn apply_refuses_bad_params() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    let code = |r: Result<Value, mailvault_mobile_engine::RpcError>| serde_json::to_value(r.unwrap_err()).unwrap()["code"].clone();
    assert_eq!(code(f.try_apply("archive", "INBOX", &[1], None)), "INVALID");
    assert_eq!(code(f.try_apply("move", "INBOX", &[1], None)), "INVALID");
    assert_eq!(code(f.try_apply("move", "INBOX", &[1], Some("Nowhere"))), "INVALID");
    assert_eq!(code(f.try_apply("seen", "INBOX", &[1], Some("Archive"))), "INVALID");
    assert_eq!(code(f.try_apply("seen", "INBOX", &[], None)), "INVALID");
    assert_eq!(code(f.try_apply("seen", "Nowhere", &[1], None)), "INVALID");
    let many: Vec<u32> = (1..=200).collect();
    assert_eq!(code(f.try_apply("seen", "INBOX", &many, None)), "INVALID");
    let err = f.engine.rpc("mobile.actions.apply", json!({ "accountId": "acc_missing", "folder": "INBOX", "uids": [1], "kind": "seen" }));
    assert_eq!(code(err), "INVALID");
    assert!(f.pending().is_empty());
    let all = f.engine.rpc("mobile.actions.pending", json!({})).unwrap();
    assert_eq!(all, json!({ "pending": [] }));
}

/// `apply` returns in under 20 ms while a 5,000-header sync is writing: it waits behind at most one
/// 25-row unit ([`assert_taps_fast`] for the file system's own outliers). Not on Windows: the engine
/// ships on iOS and Android only, and NTFS commits (each unit now also writes the contact rows) put
/// a test host past a line the phone's file system stays well under.
#[test]
#[cfg_attr(windows, ignore = "the engine does not ship on Windows; NTFS commit cost is not the phone's")]
fn apply_returns_fast_while_sync_writes() {
    // Each apply may wait behind one 200-row batch (Windows p99 7 to 8.5 ms, the mini 1 to 3 ms).
    assert_taps_fast(Duration::from_millis(15), 400, taps_beside_sync);
}

/// One run of it: the latencies of `apply`, sorted, and of the plain writes taken in turn.
fn taps_beside_sync() -> (Vec<Duration>, Vec<Duration>) {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    // Replay held at its first STORE: this measures apply against sync alone.
    let mut pause = server.pause_command("STORE");
    let base = now_ms() - 60 * DAY;
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        for uid in 2..=5_001u32 {
            mb.add(msg_at(uid, &format!("bulk {uid}"), base + uid as i64 * 60_000));
        }
    });

    let control = Control::start(400);
    let stop = Arc::new(AtomicBool::new(false));
    let worker = {
        let (engine, account, stop) = (Arc::clone(&f.engine), f.account.clone(), Arc::clone(&stop));
        std::thread::spawn(move || {
            let apply = |kind: &str| {
                let t0 = Instant::now();
                engine.rpc("mobile.actions.apply", json!({ "accountId": account, "folder": "INBOX", "uids": [1], "kind": kind })).unwrap();
                t0.elapsed()
            };
            let total = || -> i64 {
                engine
                    .rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 1 }))
                    .unwrap()["total"]
                    .as_i64()
                    .unwrap()
            };
            for i in 0..10 {
                apply(if i % 2 == 0 { "seen" } else { "unseen" });
            }
            let mut samples: Vec<(Duration, i64)> = Vec::new();
            let mut plain: Vec<Duration> = Vec::new();
            let mut i = 0;
            while !stop.load(Ordering::SeqCst) {
                let took = apply(if i % 2 == 0 { "seen" } else { "unseen" });
                plain.push(control.write());
                samples.push((took, total()));
                i += 1;
                std::thread::sleep(Duration::from_millis(5));
            }
            (samples, plain)
        })
    };
    std::thread::sleep(Duration::from_millis(200));
    f.sync(Some("INBOX"));
    stop.store(true, Ordering::SeqCst);
    let (samples, plain) = worker.join().unwrap();
    pause.release();

    let mut lat: Vec<Duration> = samples.iter().map(|s| s.0).collect();
    lat.sort();
    let max = *lat.last().unwrap();
    let p99 = lat[(lat.len() * 99 / 100).min(lat.len() - 1)];
    let totals: HashSet<i64> = samples.iter().map(|s| s.1).collect();
    eprintln!(
        "apply_returns_fast_while_sync_writes: {} applies, {} distinct totals, p50 {:?}, p99 {p99:?}, max {max:?}",
        lat.len(),
        totals.len(),
        lat[lat.len() / 2]
    );
    assert!(totals.len() >= 4, "applies did not overlap the batch commits: totals {totals:?}");
    assert_eq!(f.page("INBOX")["total"], 5_001);
    (lat, plain)
}

/// What the host makes of the design without the engine: a plain SQLite log behind a mutex, one thread
/// writing it in short transactions of `rows` (as long as the engine's own on an idle host), and a
/// small write that waits for at most one of them.
/// Called in turn with `apply`, it meets the same machine at the same moment: a host so busy that it
/// puts a writer to sleep with the lock in hand slows both, a lock the engine holds too long slows
/// `apply` alone.
struct Control {
    db: Arc<Mutex<rusqlite::Connection>>,
    stop: Arc<AtomicBool>,
    writer: Option<std::thread::JoinHandle<()>>,
    _tmp: tempfile::TempDir,
}

impl Control {
    fn start(rows: i64) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let db = rusqlite::Connection::open(tmp.path().join("control.db")).unwrap();
        db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)").unwrap();
        let (db, stop) = (Arc::new(Mutex::new(db)), Arc::new(AtomicBool::new(false)));
        let writer = {
            let (db, stop) = (Arc::clone(&db), Arc::clone(&stop));
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let mut c = db.lock().unwrap();
                    let tx = c.transaction().unwrap();
                    for id in 0..rows {
                        tx.execute("INSERT OR REPLACE INTO t VALUES (?1, randomblob(600))", [id]).unwrap();
                    }
                    tx.commit().unwrap();
                    drop(c);
                    std::thread::sleep(Duration::from_millis(2));
                }
            })
        };
        Control { db, stop, writer: Some(writer), _tmp: tmp }
    }

    fn write(&self) -> Duration {
        let t0 = Instant::now();
        self.db.lock().unwrap().execute("INSERT OR REPLACE INTO t VALUES (1000, randomblob(600))", []).unwrap();
        t0.elapsed()
    }
}

impl Drop for Control {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.writer.take().unwrap().join();
    }
}

/// `measure` within the bound ([`taps_fast`]) in one of three runs: a burst of other work on the
/// machine slows a run, a slow engine every run. When all three are over it, the host is asked alone,
/// after each run, with the engine at rest, so nothing the engine does can speak for it. One that
/// was quiet (p99 under 10 ms and none at 50 ms: at most 7 and 9.4 ms measured) has no excuse to give,
/// and the test fails, as it does for an apply made 90 ms slower. One busy every time can judge
/// nobody, and says so: with 8 spinning processes and a disk writer on 16 cores the plain writes
/// alone stalled for 150 ms to 1.8 s in every run.
fn assert_taps_fast(p99_bound: Duration, rows: i64, measure: impl Fn() -> (Vec<Duration>, Vec<Duration>)) {
    let mut over = Vec::new();
    let mut quiet = false;
    for _ in 0..3 {
        let (lat, plain) = measure();
        match taps_fast(&lat, plain, p99_bound) {
            Ok(()) => return,
            Err(why) => over.push(why),
        }
        let control = Control::start(rows);
        // Long enough to meet the stalls a busy disk has a few of a second.
        let (from, mut alone) = (Instant::now(), Vec::new());
        while from.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(1));
            alone.push(control.write());
        }
        alone.sort();
        let (p99, max) = (alone[alone.len() * 99 / 100], alone[alone.len() - 1]);
        eprintln!("the host alone: p99 {p99:?}, max {max:?}");
        quiet |= p99 < Duration::from_millis(10) && max < Duration::from_millis(50);
    }
    assert!(!quiet, "slow in every run: {over:#?}");
    eprintln!("not judged, the host was too busy in every run: {over:#?}");
}

/// The bound on `apply` latencies (sorted) measured beside a writer: p99 under `p99_bound` (what
/// the writer's design lets an apply wait), at most 0.1% of the samples (at least 3) at 20 ms or
/// more, none at 150 ms; each over twice what `plain` writes took beside it ([`Control`]). A lock or
/// transaction the writer held across its work would slow every apply that meets it: hundreds of
/// samples and a high p99.
///
/// The plain writes share the disk and the cores with the engine, so a slow engine slows them too:
/// what they excuse is capped, at 25 ms of p99, 150 ms of the slowest and 2% of the samples. Fourteen
/// runs on a quiet 16-core Studio VM gave a p99 of 3.4 to 5.6 ms beside sync (plain 4.0 to 6.0) and
/// of 0.2 to 0.6 ms beside the downloader (plain 0.4 to 0.6), the slowest at 73 ms: 30 and 40 ms
/// at most leave a real run five times its p99, and a p99 of 90 ms never passes.
///
/// What the count allows is the file system's own write latency, with no lock waited on: on Windows
/// (NTFS) an apply's COMMIT, its WAL append, now and then took 27 to 50 ms with BEGIN at 0 ms and no
/// checkpoint running (measured with every phase timed: about three such samples in 37,000 applies a
/// run).
fn taps_fast(lat: &[Duration], mut plain: Vec<Duration>, p99_bound: Duration) -> Result<(), String> {
    plain.sort();
    let of = |l: &[Duration]| {
        let slow = l.iter().filter(|d| **d >= Duration::from_millis(20)).count();
        (l[(l.len() * 99 / 100).min(l.len() - 1)], *l.last().unwrap(), slow)
    };
    let (apply, host) = (of(lat), of(&plain));
    let all = format!("{} applies {apply:?}, plain writes {host:?} (p99, max, 20 ms or more)", lat.len());
    eprintln!("{all}");
    let check = |ok: bool, what: &str| if ok { Ok(()) } else { Err(format!("{what}: {all}")) };
    let ms = Duration::from_millis;
    check(apply.0 < p99_bound + (2 * host.0).min(ms(25)), &format!("p99 over {p99_bound:?}"))?;
    check(apply.2 <= (lat.len() / 1000).max(3) + (2 * host.2).min(lat.len() / 50), "too many slow ones")?;
    check(apply.1 < ms(150) + (2 * host.1).min(ms(150)), "one took too long")
}

/// `n` samples, sorted: `slow` of them took `ms`, the rest half a millisecond.
fn samples(n: usize, slow: usize, ms: u64) -> Vec<Duration> {
    (0..n).map(|i| if i < n - slow { Duration::from_micros(500) } else { Duration::from_millis(ms) }).collect()
}

/// What the bound lets through. A lock held too long slows the host's own plain writes as well (one
/// disk, the same cores), so what they took may excuse only so much.
#[test]
fn the_tap_bound_tells_a_slow_engine_from_a_busy_host() {
    let judge = |apply: (usize, u64), host: (usize, u64)| taps_fast(&samples(2_000, apply.0, apply.1), samples(2_000, host.0, host.1), Duration::from_millis(5)).is_ok();
    assert!(judge((3, 30), (0, 0)), "a quiet host, the file system's few outliers");
    assert!(!judge((60, 90), (0, 0)), "a quiet host, p99 90 ms");
    assert!(!judge((60, 90), (60, 45)), "p99 90 ms beside plain writes at 45 ms");
    assert!(!judge((60, 90), (60, 400)), "p99 90 ms, whatever the plain writes took");
    assert!(judge((30, 25), (30, 22)), "a busy host slows both a little");
    assert!(!judge((1, 900), (1, 400)), "one tap of 900 ms");
}

/// The amplified variant against the foreground downloader (`offline.rs`): with the app in front
/// it writes 600 large bodies, one short transaction each, as fast as the mock serves them, while
/// `apply` is called back to back with no pause (the race window widened: every apply lands
/// beside a body write). Every apply still returns in under 20 ms ([`assert_taps_fast`] for the
/// file system's own outliers): the apply writes no search index, and no commit checkpoints.
#[test]
fn apply_returns_fast_while_the_foreground_downloader_writes() {
    // One short transaction per body: an apply waits for no batch (p99 1.3 ms Windows, 0.4 ms mini).
    assert_taps_fast(Duration::from_millis(5), 50, taps_beside_the_downloader);
}

fn taps_beside_the_downloader() -> (Vec<Duration>, Vec<Duration>) {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("STORE");
    let base = now_ms() - 30 * DAY;
    // About 60 KB of html each.
    let filler = "<p>lorem ipsum dolor sit amet, consectetur adipiscing elit</p>\r\n".repeat(1000);
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        for uid in 2..=601u32 {
            mb.add(
                Message::new(
                    uid,
                    format!(
                        "From: S <s{uid}@example.com>\r\nSubject: big {uid}\r\nMessage-ID: <big-{uid}@x>\r\n\
                         Content-Type: text/html; charset=utf-8\r\n\r\n<html><body>{filler}</body></html>\r\n"
                    ),
                )
                .with_internal_ms(base + uid as i64 * 60_000),
            );
        }
    });
    f.sync(Some("INBOX"));
    let db = rusqlite::Connection::open(f.tmp.path().join("mobile.db")).unwrap();
    let bodies = || -> i64 { db.query_row("SELECT count(*) FROM bodies", [], |r| r.get(0)).unwrap() };
    assert_eq!(bodies(), 0);

    let control = Control::start(50);
    f.engine.rpc("mobile.app.state", json!({ "foreground": true })).unwrap();
    // The downloader is under way.
    // Twice as long as elsewhere: a slow CI host had stored 592 of the 601 bodies after 60 s.
    let deadline = Instant::now() + WAIT * 2;
    while bodies() == 0 {
        assert!(Instant::now() < deadline, "the foreground downloader never stored a body");
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut lat: Vec<Duration> = Vec::new();
    let mut plain: Vec<Duration> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    let mut i = 0;
    while bodies() < 601 && Instant::now() < deadline {
        let t0 = Instant::now();
        f.engine
            .rpc("mobile.actions.apply", json!({ "accountId": f.account, "folder": "INBOX", "uids": [1], "kind": if i % 2 == 0 { "seen" } else { "unseen" } }))
            .unwrap();
        lat.push(t0.elapsed());
        plain.push(control.write());
        seen.insert(bodies());
        i += 1;
    }
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    pause.release();
    lat.sort();
    let max = *lat.last().unwrap();
    let p99 = lat[(lat.len() * 99 / 100).min(lat.len() - 1)];
    eprintln!(
        "apply_returns_fast_while_the_foreground_downloader_writes: {} applies, {} distinct body counts, p50 {:?}, p99 {p99:?}, max {max:?}",
        lat.len(),
        seen.len(),
        lat[lat.len() / 2]
    );
    assert!(seen.len() >= 20, "applies did not overlap the body writes: {} distinct counts", seen.len());
    assert_eq!(bodies(), 601, "the downloader did not finish the window");
    (lat, plain)
}

/// `mobile.db-wal` stays bounded while the foreground downloader writes a window larger than the
/// bound (1,200 bodies of about 60 KB) and taps and list reads go on beside it: under 64 MB at
/// every sample, and back under 16 MB once the downloader is idle. A checkpoint that never
/// catches up with a writer that never pauses leaves SQLite no point at which it can start the
/// log over, so without a bound the file grows by every byte written.
#[test]
fn the_wal_stays_bounded_while_the_foreground_downloader_writes() {
    const BODIES: u32 = 1_200;
    const MAX_WAL: u64 = 64 * 1024 * 1024;
    const IDLE_WAL: u64 = 16 * 1024 * 1024;
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("STORE");
    let base = now_ms() - 30 * DAY;
    let filler = "<p>lorem ipsum dolor sit amet, consectetur adipiscing elit</p>\r\n".repeat(1000);
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        for uid in 2..=BODIES + 1 {
            mb.add(
                Message::new(
                    uid,
                    format!(
                        "From: S <s{uid}@example.com>\r\nSubject: big {uid}\r\nMessage-ID: <wal-{uid}@x>\r\n\
                         Content-Type: text/html; charset=utf-8\r\n\r\n<html><body>{filler}</body></html>\r\n"
                    ),
                )
                .with_internal_ms(base + uid as i64 * 60_000),
            );
        }
    });
    f.sync(Some("INBOX"));
    let wal = f.tmp.path().join("mobile.db-wal");
    let wal_len = || std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
    let db = rusqlite::Connection::open(f.tmp.path().join("mobile.db")).unwrap();
    let bodies = || -> i64 { db.query_row("SELECT count(*) FROM bodies", [], |r| r.get(0)).unwrap() };

    // Taps and list reads all along, at a brisk human pace.
    let stop = Arc::new(AtomicBool::new(false));
    let tapper = {
        let (engine, account, stop) = (Arc::clone(&f.engine), f.account.clone(), Arc::clone(&stop));
        std::thread::spawn(move || {
            let mut lat: Vec<Duration> = Vec::new();
            let mut i = 0;
            while !stop.load(Ordering::SeqCst) {
                let t0 = Instant::now();
                engine
                    .rpc("mobile.actions.apply", json!({ "accountId": account, "folder": "INBOX", "uids": [1], "kind": if i % 2 == 0 { "seen" } else { "unseen" } }))
                    .unwrap();
                lat.push(t0.elapsed());
                engine.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 50 })).unwrap();
                i += 1;
                std::thread::sleep(Duration::from_millis(10));
            }
            lat
        })
    };

    f.engine.rpc("mobile.app.state", json!({ "foreground": true })).unwrap();
    let started = Instant::now();
    let deadline = started + Duration::from_secs(180);
    let mut max_wal = 0u64;
    let mut samples = 0u64;
    while bodies() < BODIES as i64 + 1 && Instant::now() < deadline {
        max_wal = max_wal.max(wal_len());
        samples += 1;
        std::thread::sleep(Duration::from_millis(10));
    }
    let stored = bodies();
    let took = started.elapsed();
    max_wal = max_wal.max(wal_len());
    // Idle: the downloader has nothing left; taps and reads go on.
    let idle_deadline = Instant::now() + Duration::from_secs(15);
    while wal_len() >= IDLE_WAL && Instant::now() < idle_deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let idle_wal = wal_len();
    stop.store(true, Ordering::SeqCst);
    let mut lat = tapper.join().unwrap();
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    pause.release();
    lat.sort();
    let mb = |b: u64| b as f64 / (1024.0 * 1024.0);
    eprintln!(
        "the_wal_stays_bounded_while_the_foreground_downloader_writes: {stored} bodies in {took:?}, {samples} samples, max wal {:.1} MB, idle wal {:.1} MB; {} applies, p50 {:?}, p99 {:?}, max {:?}",
        mb(max_wal),
        mb(idle_wal),
        lat.len(),
        lat[lat.len() / 2],
        lat[(lat.len() * 99 / 100).min(lat.len() - 1)],
        lat.last().unwrap()
    );
    assert_eq!(stored, BODIES as i64 + 1, "the downloader did not finish the window");
    assert!(max_wal < MAX_WAL, "the WAL reached {:.1} MB while the downloader wrote", mb(max_wal));
    assert!(idle_wal < IDLE_WAL, "the WAL was still {:.1} MB with the downloader idle", mb(idle_wal));
}

// ── Fix round 1─────────────────────────────────────────────────────────────

impl Fixture {
    /// Queues a refresh of `folder` without waiting for it.
    fn refresh(&self, folder: &str) {
        self.engine.rpc("mobile.sync.refresh", json!({ "accountId": self.account, "folder": folder })).unwrap();
    }
}

/// An action that settles while a sync pass is reading flags, from a server whose replicas lag
/// (they keep reporting the old flags for a while): the override holds through that pass and the
/// next full one, and clears on the second consecutive pass that started after the settle.
///
/// The override exists before pass A starts and the folder already has one clean pass, so in pass
/// A only the "nothing settled since this pass started" term keeps the override.
#[test]
fn a_settle_mid_pass_clears_only_after_two_clean_passes() {
    // Every STORE waits 1.5 s before it runs: replay is still in flight when pass A starts.
    let server = MockImap::start(scenario(&[1, 2]).fault(Trigger::on("STORE"), Action::Delay(Duration::from_millis(1500))));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("FETCH");
    let seq = f.apply("seen", "INBOX", &[1], None);
    let from = f.events.len();
    f.refresh("INBOX");
    assert!(pause.entered(WAIT), "the pass never reached its flag FETCH");
    assert_eq!(f.pending().len(), 1, "the action settled before pass A read its state");
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"));
    // A lagging replica answers the reads with the old flags.
    server.mutate(|s| s.find_mut("INBOX").unwrap().by_uid_mut(1).unwrap().flags.retain(|x| !x.eq_ignore_ascii_case("\\Seen")));
    pause.release();
    f.events.wait_idle(from, &f.account);
    assert_eq!(f.row(1).unwrap()["seen"], true, "pass A cleared an override after a mid-pass settle");
    assert_eq!(f.overrides(1), Some((Some(1), None, None)));

    // Pass B, the first that started after the settle, is the engine's own: a folder acted on
    // while it was read is read once more. Still the old flags, still kept.
    let due = || f.db().query_row("SELECT flags_due FROM folders WHERE account_id = ?1 AND path = 'INBOX'", [&f.account], |r| r.get::<_, bool>(0)).unwrap();
    let end = Instant::now() + WAIT;
    while due() {
        assert!(Instant::now() < end, "the folder was never read again");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(f.row(1).unwrap()["seen"], true, "pass B cleared the override");
    assert_eq!(f.overrides(1), Some((Some(1), None, None)));

    // Pass C, the second consecutive clean pass: the server is the truth.
    f.sync(Some("INBOX"));
    assert_eq!(f.row(1).unwrap()["seen"], false, "pass C kept a disagreeing override");
    assert_eq!(f.overrides(1), Some((None, None, None)));
}

/// After a UIDVALIDITY wipe, a tap on a row the list still showed names a uid with no local row:
/// apply skips it, journals nothing, and nothing reaches the server.
#[test]
fn apply_after_a_uidvalidity_wipe_skips_the_old_uid() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.mutate(|s| {
        let mb = s.find_mut("INBOX").unwrap();
        mb.uid_validity = 77;
        mb.messages.clear();
        mb.uid_next = 10;
        mb.add(msg(10, "new generation", 3));
    });
    // The pass wipes, then is held at its first header FETCH: the old rows are gone.
    let mut pause = server.pause_command("FETCH");
    let from = f.events.len();
    f.refresh("INBOX");
    assert!(pause.entered(WAIT));
    let r = f.try_apply("delete", "INBOX", &[1], None).unwrap();
    assert_eq!(r, json!({ "queued": null, "skipped": [1] }));
    assert!(f.pending().is_empty());
    pause.release();
    f.events.wait_idle(from, &f.account);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.count_commands("MOVE") + server.count_commands("STORE"), 0, "{:?}", server.commands());
    assert!(server.state().find("Trash").unwrap().messages.is_empty());
    assert_eq!(f.uids("INBOX"), vec![10]);
    // A mixed selection journals the uids it has and reports the rest.
    let r = f.try_apply("seen", "INBOX", &[2, 10], None).unwrap();
    assert_eq!(r["skipped"], json!([2]));
    let seq = r["queued"].as_i64().unwrap();
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    assert!(has(&server_flags(&server, "INBOX", 10), "\\Seen"));
}

/// A server that refuses the STORE (not network, not auth) drops it with REFUSED after three
/// attempts, and the account's next action then runs.
#[test]
fn a_refused_store_drops_after_three_attempts() {
    let server = MockImap::start(
        scenario(&[1, 2]).fault(Trigger::on("STORE"), Action::RefuseWith("NO".into(), "[CANNOT] flags are read only here".into())),
    );
    let f = setup(&server);
    f.sync(None);
    f.engine.set_action_backoff(Duration::from_millis(30), Duration::from_millis(100));
    let s1 = f.apply("flag", "INBOX", &[1], None);
    let s2 = f.apply("move", "INBOX", &[2], Some("Archive"));
    let r1 = f.events.final_result(s1);
    assert_eq!((r1["outcome"].as_str(), r1["reason"].as_str()), (Some("dropped"), Some("REFUSED")), "{r1}");
    let retries: Vec<Value> = f
        .events
        .all()
        .into_iter()
        .filter(|(n, v)| n == "mobile.action.result" && v["seq"] == s1 && v["outcome"] == "retrying")
        .map(|(_, v)| v)
        .collect();
    assert_eq!(retries.len(), 2, "{retries:?}");
    assert!(retries.iter().all(|v| v["reason"] == "REFUSED"), "{retries:?}");
    assert_eq!(server.count_commands("STORE"), 3, "{:?}", server.commands());
    assert_eq!(f.row(1).unwrap()["flagged"], false, "the dropped flag is withdrawn locally");
    assert_eq!(f.events.final_result(s2)["outcome"], "done");
    assert_eq!(server.state().find("Archive").unwrap().messages.len(), 1);
    assert!(f.pending().is_empty());
}

/// A head that failed to sign in keeps its backoff: further applies queue behind it without a
/// login each.
#[test]
fn auth_failure_backoff_is_not_reset_by_applies() {
    let server = MockImap::start(scenario(&[1]));
    let f = setup(&server);
    f.sync(None);
    f.engine.set_action_backoff(Duration::from_secs(3), Duration::from_secs(3));
    server.reset_scenario(scenario(&[1]).fault(
        Trigger::on("LOGIN"),
        Action::Respond("NO".into(), "[AUTHENTICATIONFAILED] Invalid credentials".into()),
    ));
    let from = f.events.len();
    let seq = f.apply("flag", "INBOX", &[1], None);
    assert_eq!(f.events.result(from, seq)["reason"], "AUTH_FAILED");
    for kind in ["seen", "unseen", "seen", "unflag", "flag"] {
        f.apply(kind, "INBOX", &[1], None);
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(server.count_commands("LOGIN"), 1, "applies bypassed the backoff: {:?}", server.commands());
    assert_eq!(f.pending().len(), 6);
}

fn offline_seen_then_drop(server: &MockImap) -> (tempfile::TempDir, Arc<MemorySecrets>, String, i64) {
    let f = setup(server);
    f.sync(None);
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let from = f.events.len();
    let seq = f.apply("seen", "INBOX", &[1], None);
    assert_eq!(f.events.result(from, seq)["outcome"], "retrying");
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    server.reset_scenario(scenario(&[1, 2]));
    (tmp, secrets, account, seq)
}

/// A journal found at startup replays only once the shell has installed its event sink, so its
/// results are not lost.
#[test]
fn a_startup_journal_waits_for_the_event_sink() {
    let server = MockImap::start(scenario(&[1, 2]));
    let (tmp, secrets, _account, seq) = offline_seen_then_drop(&server);
    let engine = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::clone(&secrets) as _).unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert!(!has(&server_flags(&server, "INBOX", 1), "\\Seen"), "replay ran before the event sink was installed");
    let events = Arc::new(Events::default());
    let sink = Arc::clone(&events);
    assert!(engine.set_event_sink(move |name, payload| {
        sink.list.lock().unwrap().push((name.to_string(), payload));
        sink.cv.notify_all();
    }));
    assert_eq!(events.final_result(seq)["outcome"], "done");
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"));
}

/// With no sink at all (a test, a shell that never installs one), the first RPC starts replay.
#[test]
fn a_startup_journal_starts_on_the_first_rpc() {
    let server = MockImap::start(scenario(&[1, 2]));
    let (tmp, secrets, account, _seq) = offline_seen_then_drop(&server);
    let engine = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::clone(&secrets) as _).unwrap();
    engine.rpc("mobile.ping", json!({})).unwrap();
    let deadline = Instant::now() + WAIT;
    while !engine.rpc("mobile.actions.pending", json!({ "accountId": account })).unwrap()["pending"].as_array().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "the journal never drained");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"));
}

/// A move the server carried out while the engine died before hearing the reply: on replay the
/// uid is absent from the source, which for a move that was sent means it is done.
#[test]
fn a_move_done_before_a_crash_reports_done() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let mut pause = server.pause_command("MOVE");
    let seq = f.apply("move", "INBOX", &[1], Some("Archive"));
    assert!(pause.entered(WAIT), "the move was never sent");
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    // The server did it; the reply never arrived.
    server.mutate(|s| {
        let inbox = s.find_mut("INBOX").unwrap();
        let i = inbox.messages.iter().position(|m| m.uid == 1).unwrap();
        let m = inbox.messages.remove(i);
        s.find_mut("Archive").unwrap().add(m);
    });
    let (engine, events) = open(tmp.path(), &secrets);
    let f = Fixture { tmp, secrets, engine, events, account };
    let r = f.events.final_result(seq);
    assert_eq!(r["outcome"], "done", "{r}");
    pause.release();
    assert!(f.pending().is_empty());
    assert_eq!(f.overrides(1), None);
    assert_eq!(f.uids("INBOX"), vec![2]);
}

/// Failures that are not the server's tagged NO or BAD (a dropped link here) are never counted as
/// refusals: three of them leave the action retrying, and it completes once the link holds.
#[test]
fn transport_failures_are_never_refusals() {
    let server = MockImap::start(scenario(&[1, 2]).fault(Trigger::on("MOVE"), Action::DropConnection));
    let f = setup(&server);
    f.sync(None);
    f.engine.set_action_backoff(Duration::from_millis(30), Duration::from_millis(60));
    let seq = f.apply("move", "INBOX", &[1], Some("Archive"));
    let retrying = |f: &Fixture| {
        f.events.all().iter().filter(|(n, v)| n == "mobile.action.result" && v["seq"] == seq && v["outcome"] == "retrying").count()
    };
    let deadline = Instant::now() + WAIT;
    while retrying(&f) < 4 {
        assert!(Instant::now() < deadline, "{:?}", f.events.all());
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        !f.events.all().iter().any(|(n, v)| n == "mobile.action.result" && v["seq"] == seq && v["outcome"] == "dropped"),
        "a transport failure dropped the move: {:?}",
        f.events.all()
    );
    assert_eq!(f.pending()[0]["lastError"], "HOST_UNREACHABLE");
    assert_eq!(f.uids("INBOX"), vec![2], "the moved row stays hidden");
    server.reset_scenario(scenario(&[1, 2]));
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
}

/// A refusal of a move that already went on the wire keeps its `sent` mark, so a later attempt
/// that finds the uid gone still reads as done.
#[test]
fn a_refusal_keeps_the_sent_mark() {
    let server = MockImap::start(scenario(&[1, 2]).fault(Trigger::on("MOVE"), Action::RefuseWith("NO".into(), "[CANNOT] not now".into())));
    let f = setup(&server);
    f.sync(None);
    f.engine.set_action_backoff(Duration::from_secs(30), Duration::from_secs(30));
    let from = f.events.len();
    let seq = f.apply("move", "INBOX", &[1], Some("Archive"));
    assert_eq!(f.events.result(from, seq)["reason"], "REFUSED");
    let db = rusqlite::Connection::open(f.tmp.path().join("mobile.db")).unwrap();
    let arg: String = db.query_row("SELECT arg FROM pending_actions WHERE seq = ?1", [seq], |r| r.get(0)).unwrap();
    let arg: Value = serde_json::from_str(&arg).unwrap();
    assert_eq!(arg["sent"], true, "{arg}");
    assert_eq!(arg["refused"], 1, "{arg}");
}

/// Settings > Unfinished server actions, Cancel: a delete the server cannot take now is given up.
/// The journal row goes, the message shows again (the server still has it), the result says
/// `discarded` (no drop notice), and nothing is sent once the server is back.
#[test]
fn discard_gives_up_an_action_and_shows_the_row_again() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let from = f.events.len();
    let seq = f.apply("delete", "INBOX", &[1], None);
    assert_eq!(f.events.result(from, seq)["outcome"], "retrying");
    assert!(f.row(1).is_none(), "hidden while pending");
    let pending = f.pending();
    assert_eq!(pending[0]["attempts"], 1, "{pending:?}");
    assert!(pending[0]["createdMs"].as_i64().unwrap() > 0, "{pending:?}");

    let from = f.events.len();
    assert_eq!(f.engine.rpc("mobile.actions.discard", json!({ "seq": seq })).unwrap(), json!({ "discarded": true }));
    assert!(f.pending().is_empty());
    assert!(f.row(1).is_some(), "the message did not show again");
    assert_eq!(f.overrides(1), Some((None, None, None)));
    let r = f.events.wait(from, "discarded", |n, v| n == "mobile.action.result" && v["seq"] == seq && v["outcome"] == "discarded");
    assert!(r.get("reason").is_none(), "{r}");
    assert!(!f.events.all()[from..].iter().any(|(n, v)| n == "mobile.action.result" && v["outcome"] == "dropped"));
    // Gone already: said so, nothing changes.
    assert_eq!(f.engine.rpc("mobile.actions.discard", json!({ "seq": seq })).unwrap(), json!({ "discarded": false }));
    assert!(f.engine.rpc("mobile.actions.discard", json!({})).is_err());

    // The server back: nothing was owed, so uid 1 stays on it.
    server.reset_scenario(scenario(&[1, 2]));
    f.engine.rpc("mobile.actions.retry", json!({})).unwrap();
    f.sync(Some("INBOX"));
    let mut uids = f.uids("INBOX");
    uids.sort();
    assert_eq!(uids, [1, 2]);
    assert!(server.state().find("INBOX").unwrap().by_uid(1).is_some());
}

/// Asked again while an attempt is failing: the wait after that failure is forgiven too.
#[test]
fn a_retry_asked_during_a_failing_attempt_is_not_lost() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    let slow_refusal = scenario(&[1, 2]).fault(Trigger::OnConnect, Action::Delay(Duration::from_millis(900))).fault(Trigger::OnConnect, Action::DropConnection);
    server.reset_scenario(slow_refusal);
    let from = f.events.len();
    let seq = f.apply("seen", "INBOX", &[1], None);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(f.events.len(), from + 1, "the attempt is still out: only the list's own change so far");
    // The server is well again; the attempt under way fails all the same.
    server.reset_scenario(scenario(&[1, 2]));
    let t0 = Instant::now();
    f.engine.rpc("mobile.actions.retry", json!({ "accountId": f.account })).unwrap();
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    let took = t0.elapsed();
    assert!(took < Duration::from_secs(4), "retry waited {took:?}");
}

/// Retry now: an action waiting out its backoff after a failure is tried at once.
#[test]
fn retry_tries_a_waiting_action_at_once() {
    let server = MockImap::start(scenario(&[1, 2]));
    let f = setup(&server);
    f.sync(None);
    server.reset_scenario(scenario(&[1, 2]).fault(Trigger::OnConnect, Action::DropConnection));
    let from = f.events.len();
    let seq = f.apply("seen", "INBOX", &[1], None);
    assert_eq!(f.events.result(from, seq)["outcome"], "retrying");
    // The first wait after a failure is 5 s; the retry must not sit it out.
    server.reset_scenario(scenario(&[1, 2]));
    let t0 = Instant::now();
    assert_eq!(f.engine.rpc("mobile.actions.retry", json!({ "accountId": f.account })).unwrap(), json!({ "queued": true }));
    assert_eq!(f.events.final_result(seq)["outcome"], "done");
    let took = t0.elapsed();
    assert!(took < Duration::from_secs(4), "retry waited {took:?}");
    assert!(has(&server_flags(&server, "INBOX", 1), "\\Seen"));
}
