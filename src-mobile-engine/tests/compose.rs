//! Compose, the outbox and drafts against the mock IMAP server and its SMTP side: a send is
//! validated before it is journaled, goes out once through SMTP, lands in Sent, survives being
//! offline, and is never sent twice after a crash.

use mailvault_mobile_engine::{Engine, MemorySecrets, RpcError};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400_000;
const WAIT: Duration = Duration::from_secs(60);
const PASSWORD: &str = "pw-compose-test-s3cret";
const MB: u64 = 1024 * 1024;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn original(uid: u32, subject: &str) -> Message {
    Message::new(
        uid,
        format!(
            "From: Alice Example <alice@example.com>\n\
             To: u@example.test, bob@example.com\n\
             Cc: carol@example.com, U@Example.test\n\
             Subject: {subject}\n\
             Date: Thu, 01 Jan 2026 12:00:00 +0000\n\
             Message-ID: <orig-{uid}@example.com>\n\
             References: <root@example.com>\n\
             Content-Type: text/plain; charset=UTF-8\n\
             \n\
             Original body line {uid}.\n"
        ),
    )
    .with_internal_ms((now_ms() / DAY - 1) * DAY + uid as i64 * 1000)
}

fn mailbox(name: &str, attrs: &[&str], msgs: Vec<Message>) -> Mailbox {
    let mut mb = if attrs.is_empty() { Mailbox::new(name) } else { Mailbox::new(name).with_attrs(attrs) };
    for m in msgs {
        mb.add(m);
    }
    mb
}

fn scenario() -> Scenario {
    Scenario::new()
        .mailbox(mailbox("INBOX", &[], vec![original(1, "Plans"), original(2, "Re: Plans")]))
        .mailbox(mailbox("Sent", &["\\HasNoChildren", "\\Sent"], vec![]))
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

    /// The first `mobile.send.result` for outbox row `id` with `outcome`, at `from` or later.
    fn send_result(&self, from: usize, id: &str, outcome: &str) -> Value {
        self.wait(from, &format!("send.result {outcome} for {id}"), |n, v| {
            n == "mobile.send.result" && v["id"] == id && v["outcome"] == outcome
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
    secrets: Arc<MemorySecrets>,
    engine: Arc<Engine>,
    events: Arc<Events>,
    account: String,
}

fn open(dir: &Path, secrets: &Arc<MemorySecrets>) -> (Arc<Engine>, Arc<Events>) {
    let engine = Arc::new(Engine::open(dir, &dir.join("cache"), Arc::clone(secrets) as _).unwrap());
    engine.set_outbox_backoff(Duration::from_millis(50), Duration::from_millis(200));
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
    fn cache(&self) -> PathBuf {
        self.tmp.path().join("cache")
    }

    fn sync(&self) {
        let from = self.events.len();
        assert_eq!(self.engine.rpc("mobile.sync.refresh", json!({ "accountId": self.account })).unwrap(), json!({ "queued": true }));
        self.events.wait_idle(from, &self.account);
    }

    /// A file as the shell's picker leaves it: `<cache>/out/<16 hex>/<name>`; its handle.
    fn pick(&self, dir: &str, name: &str, bytes: &[u8]) -> String {
        assert_eq!(dir.len(), 16);
        let d = self.cache().join("out").join(dir);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join(name), bytes).unwrap();
        format!("out/{dir}/{name}")
    }

    /// A picked file of `len` bytes that takes no disk space.
    fn pick_sparse(&self, dir: &str, name: &str, len: u64) -> String {
        let handle = self.pick(dir, name, b"");
        let f = std::fs::OpenOptions::new().write(true).open(self.cache().join(&handle)).unwrap();
        f.set_len(len).unwrap();
        handle
    }

    fn send(&self, mut params: Value) -> Result<Value, RpcError> {
        params["accountId"] = json!(self.account);
        for k in ["cc", "bcc", "subject", "text"] {
            if params.get(k).is_none() {
                params[k] = json!("");
            }
        }
        if params.get("attachments").is_none() {
            params["attachments"] = json!([]);
        }
        self.engine.rpc("mobile.compose.send", params)
    }

    fn outbox(&self) -> Vec<Value> {
        self.engine.rpc("mobile.outbox.list", json!({})).unwrap().as_array().unwrap().clone()
    }

    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.tmp.path().join("mobile.db")).unwrap()
    }

    /// `(state, message_id)` of outbox row `id`.
    fn row(&self, id: &str) -> Option<(String, Option<String>)> {
        self.db().query_row("SELECT state, message_id FROM outbox WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok()
    }

    fn outbox_rows(&self) -> i64 {
        self.db().query_row("SELECT count(*) FROM outbox", [], |r| r.get(0)).unwrap()
    }

    fn restart(self) -> Fixture {
        let Fixture { tmp, secrets, engine, events: _, account } = self;
        drop(engine);
        let (engine, events) = open(tmp.path(), &secrets);
        Fixture { tmp, secrets, engine, events, account }
    }

    fn prepare(&self, mode: &str, uid: u32) -> Value {
        self.engine
            .rpc("mobile.compose.prepare", json!({ "accountId": self.account, "mode": mode, "folder": "INBOX", "uid": uid }))
            .unwrap()
    }
}

/// The messages in Sent once it holds `n` of them: an APPEND lands after the send result.
fn wait_for_sent(server: &MockImap, n: usize) -> Vec<Message> {
    let deadline = Instant::now() + WAIT;
    loop {
        let msgs = server.state().find("Sent").unwrap().messages.clone();
        if msgs.len() >= n {
            assert_eq!(msgs.len(), n, "Sent holds more copies than were sent");
            return msgs;
        }
        assert!(Instant::now() < deadline, "Sent never held {n} message(s): {}", msgs.len());
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn code(r: Result<Value, RpcError>) -> String {
    match r {
        Ok(v) => panic!("expected an error, got {v}"),
        Err(e) => e.code().to_string(),
    }
}

#[test]
fn send_delivers_through_smtp_and_appends_to_sent() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let handle = f.pick("0123456789abcdef", "notes.txt", b"attached notes body");
    // The Sent copy is filed after the row is committed `sent` and its result is out, so the
    // APPEND races the `sent` event. Held at the server, it is ordered: the result comes first
    // and never waits on Sent filing; released, the copy lands.
    let mut append = server.pause_command("APPEND");
    let from = f.events.len();
    let r = f
        .send(json!({ "to": "rcpt@example.test", "bcc": "hidden@example.test", "subject": "Hello there", "text": "Body text here", "attachments": [{ "handle": handle }] }))
        .unwrap();
    assert_eq!(r["state"], "queued", "{r}");
    let id = r["id"].as_str().unwrap().to_string();
    let done = f.events.send_result(from, &id, "sent");
    assert_eq!(done["accountId"], f.account.as_str());

    let sent = server.sent_messages();
    assert_eq!(sent.len(), 1, "exactly one message went out");
    let raw = text(&sent[0]);
    assert!(raw.contains("Subject: Hello there"), "{raw}");
    assert!(raw.contains("Body text here"), "{raw}");
    assert!(raw.contains("notes.txt"), "the attachment is in the message: {raw}");
    assert!(!raw.to_ascii_lowercase().contains("\nbcc:"), "Bcc stays out of the bytes: {raw}");
    let (state, message_id) = f.row(&id).unwrap();
    assert_eq!(state, "sent");
    let message_id = message_id.expect("the outbox row holds its Message-ID");
    assert!(raw.contains(&message_id), "the stored Message-ID {message_id} is the one sent: {raw}");
    let rcpts: Vec<String> = server.smtp_commands().into_iter().filter(|c| c.to_ascii_uppercase().starts_with("RCPT")).collect();
    assert!(rcpts.iter().any(|c| c.contains("hidden@example.test")), "{rcpts:?}");
    assert!(rcpts.iter().any(|c| c.contains("rcpt@example.test")), "{rcpts:?}");

    // Filed in Sent, read, once the held APPEND goes through.
    assert!(append.entered(WAIT), "the engine never filed the Sent copy");
    assert!(server.state().find("Sent").unwrap().messages.is_empty(), "the APPEND is held");
    append.release();
    let sent_box = wait_for_sent(&server, 1);
    assert!(sent_box[0].flags.iter().any(|f| f.eq_ignore_ascii_case("\\Seen")));
    assert!(text(&sent_box[0].raw).contains(&message_id));

    // The picked file is gone with the sent row, and the outbox list no longer shows it.
    assert!(!f.cache().join("out").join("0123456789abcdef").exists(), "the picked dir is deleted once sent");
    assert!(f.outbox().is_empty(), "{:?}", f.outbox());
}

impl Fixture {
    /// Marks the account as added through Google, which is how the engine used to tell Gmail.
    fn as_gmail(&self) {
        assert_eq!(self.db().execute("UPDATE accounts SET provider = 'google' WHERE id = ?1", [&self.account]).unwrap(), 1);
    }
}

/// Owner decision 2: a Gmail send over SMTP is appended to Sent like any other (the engine used
/// to leave the copy to Gmail's server).
#[test]
fn a_gmail_send_over_smtp_is_appended_to_sent() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    f.as_gmail();
    let from = f.events.len();
    let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Gmail copy", "text": "Filed by the app" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "sent");
    assert_eq!(server.sent_messages().len(), 1);
    let sent_box = wait_for_sent(&server, 1);
    assert!(text(&sent_box[0].raw).contains("Filed by the app"));
    assert!(sent_box[0].flags.iter().any(|f| f.eq_ignore_ascii_case("\\Seen")));
}

/// A refused Sent APPEND after a Gmail send: the send stays sent, is never sent again, and no
/// failure is reported for it.
#[test]
fn a_refused_sent_append_never_resends_or_fails_the_send() {
    let server = MockImap::start(scenario().fault(Trigger::on("APPEND"), Action::RefuseWith("NO".into(), "[OVERQUOTA] Sent is full".into())));
    let f = setup(&server);
    f.as_gmail();
    let from = f.events.len();
    let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Quota", "text": "Sent once" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "sent");
    let deadline = Instant::now() + WAIT;
    while server.count_commands("APPEND") == 0 {
        assert!(Instant::now() < deadline, "the engine never tried to file the Sent copy");
        std::thread::sleep(Duration::from_millis(20));
    }
    // Many backoff periods (50-200 ms in this fixture): a resend would have happened by now.
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(server.sent_messages().len(), 1, "a failed Sent copy never sends the message again");
    assert!(server.state().find("Sent").unwrap().messages.is_empty());
    let results: Vec<Value> =
        f.events.all().into_iter().skip(from).filter(|(n, v)| n == "mobile.send.result" && v["id"] == id.as_str()).map(|(_, v)| v).collect();
    assert_eq!(results.len(), 1, "one result, and it is sent: {results:?}");
    assert_eq!(results[0]["outcome"], "sent");
    assert!(f.outbox().is_empty(), "{:?}", f.outbox());
}

/// The connection dies before, or right after, the server stored the Sent copy: Sent ends with one.
#[test]
fn a_sent_append_cut_off_is_filed_again_and_never_twice() {
    for stored_first in [false, true] {
        // `Respond` runs the command first: the words are those of a cut after the copy was stored.
        let cut = if stored_first { Action::Respond("NO".into(), "connection reset".into()) } else { Action::DropConnection };
        let server = MockImap::start(scenario().fault(Trigger::OnNthCommand("APPEND".into(), 1), cut));
        let f = setup(&server);
        let from = f.events.len();
        let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Cut", "text": "Filed once" })).unwrap()["id"].as_str().unwrap().to_string();
        f.events.send_result(from, &id, "sent");
        wait_for_sent(&server, 1);
        std::thread::sleep(Duration::from_secs(2));
        wait_for_sent(&server, 1);
        assert_eq!(server.sent_messages().len(), 1);
    }
}

#[test]
fn send_offline_queues_then_replays_once_online() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    server.reset_scenario(scenario().fault(Trigger::OnConnect, Action::DropConnection));
    let from = f.events.len();
    let r = f.send(json!({ "to": "rcpt@example.test", "subject": "Offline", "text": "Queued while offline" })).unwrap();
    let id = r["id"].as_str().unwrap().to_string();
    assert_eq!(r["state"], "queued");
    let q = f.events.send_result(from, &id, "queued");
    assert_eq!(q["reason"], "HOST_UNREACHABLE", "{q}");
    let listed = f.outbox();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0]["id"], id.as_str());
    assert_eq!(listed[0]["state"], "queued");
    assert_eq!(listed[0]["subject"], "Offline");
    assert_eq!(listed[0]["accountId"], f.account.as_str());
    assert_eq!(listed[0]["lastError"], "HOST_UNREACHABLE");
    assert!(server.sent_messages().is_empty());

    server.reset_scenario(scenario());
    f.events.send_result(from, &id, "sent");
    assert_eq!(server.sent_messages().len(), 1);
    assert!(text(&server.sent_messages()[0]).contains("Queued while offline"));
    assert!(f.outbox().is_empty());
}

#[test]
fn a_send_interrupted_after_accept_is_uncertain_not_resent() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let from = f.events.len();
    let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Once", "text": "Only once" })).unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &id, "sent");
    assert_eq!(server.sent_messages().len(), 1);
    let first_id = f.row(&id).unwrap().1.unwrap();

    // The engine dies after the server accepted DATA but before `sent` was committed.
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    {
        let db = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
        assert_eq!(db.execute("UPDATE outbox SET state = 'sending' WHERE id = ?1", [&id]).unwrap(), 1);
    }
    let (engine, events) = open(tmp.path(), &secrets);
    let f = Fixture { tmp, secrets, engine, events, account };
    let listed = f.outbox();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0]["state"], "uncertain", "{listed:?}");

    std::thread::sleep(Duration::from_secs(10));
    assert_eq!(server.sent_messages().len(), 1, "an uncertain row is never sent again on its own");
    assert_eq!(f.row(&id).unwrap().0, "uncertain");

    // The user's Retry sends it again, as the same message.
    let from = f.events.len();
    f.engine.rpc("mobile.outbox.retry", json!({ "id": id })).unwrap();
    f.events.send_result(from, &id, "sent");
    let sent = server.sent_messages();
    assert_eq!(sent.len(), 2);
    assert!(text(&sent[1]).contains(&first_id), "a retry reuses the Message-ID {first_id}");
}

/// Nothing is sent from an account whose password was refused or that needs a new sign-in: its
/// waiting message says so, or it would look sent.
#[test]
fn a_message_from_an_account_that_cannot_sign_in_says_why_it_waits() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let db = || rusqlite::Connection::open(f.tmp.path().join("mobile.db")).unwrap();
    let last_error = || f.outbox()[0]["lastError"].clone();
    db().execute("INSERT INTO settings (key, value) VALUES ('bg.authRefused.' || ?1, '1')", [&f.account]).unwrap();
    f.send(json!({ "to": "rcpt@example.test", "subject": "Waits", "text": "x" })).unwrap();
    assert_eq!(last_error(), "AUTH_FAILED");
    db().execute("UPDATE accounts SET needs_auth = 1", []).unwrap();
    assert_eq!(last_error(), "NEEDS_AUTH");
    db().execute("UPDATE accounts SET needs_auth = 0", []).unwrap();
    db().execute("DELETE FROM settings WHERE key LIKE 'bg.authRefused.%'", []).unwrap();
    assert_eq!(last_error(), Value::Null, "signed in again: on its way");
}

/// The phone loses the network after the server took the message but before its reply came:
/// the row is `uncertain` and is never sent again on its own.
#[test]
fn a_send_cut_off_after_data_is_uncertain_not_resent() {
    let server = MockImap::start(scenario().smtp_drop_after_data("CUT-OFF-AFTER-DATA"));
    let f = setup(&server);
    let from = f.events.len();
    let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Cut", "text": "CUT-OFF-AFTER-DATA" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let r = f.events.send_result(from, &id, "uncertain");
    assert!(r["reason"].is_string(), "{r}");
    assert_eq!(server.sent_messages().len(), 1, "the server took it once");
    // Well past the test backoff (50 ms doubling to 200 ms): nothing is sent again.
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(server.sent_messages().len(), 1, "an uncertain send is never repeated on its own");
    assert_eq!(f.row(&id).unwrap().0, "uncertain");
    let listed = f.outbox();
    assert_eq!(listed[0]["state"], "uncertain", "{listed:?}");
    assert!(
        !f.events.all().iter().any(|(n, v)| n == "mobile.send.result" && v["id"] == id.as_str() && v["outcome"] != "uncertain"),
        "{:?}",
        f.events.all()
    );
}

#[test]
fn over_25_mb_of_attachments_is_too_large_before_any_network() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let a = f.pick_sparse("aaaaaaaaaaaaaaaa", "a.bin", 13 * MB);
    let b = f.pick_sparse("bbbbbbbbbbbbbbbb", "b.bin", 13 * MB);
    let connections = server.connection_count();
    let smtp = server.smtp_commands().len();
    let r = f.send(json!({ "to": "rcpt@example.test", "subject": "Big", "attachments": [{ "handle": a }, { "handle": b }] }));
    assert_eq!(code(r), "TOO_LARGE");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(f.outbox_rows(), 0, "nothing was journaled");
    assert_eq!(server.connection_count(), connections, "no IMAP connection for a refused send");
    assert_eq!(server.smtp_commands().len(), smtp, "no SMTP for a refused send");

    // Exactly 25 MB is allowed (offline, so nothing big goes over the wire).
    server.reset_scenario(scenario().fault(Trigger::OnConnect, Action::DropConnection));
    let c = f.pick_sparse("cccccccccccccccc", "c.bin", 25 * MB - 13 * MB);
    let from = f.events.len();
    let ok = f.send(json!({ "to": "rcpt@example.test", "subject": "Fits", "attachments": [{ "handle": a }, { "handle": c }] }));
    assert!(ok.is_ok(), "{ok:?}");
    let id = ok.unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &id, "queued");
    f.engine.rpc("mobile.outbox.discard", json!({ "id": id })).unwrap();
    assert_eq!(f.outbox_rows(), 0);
    assert!(!f.cache().join("out").join("cccccccccccccccc").exists(), "a discarded send deletes its picked files");
    assert!(server.sent_messages().is_empty());
}

#[test]
fn a_missing_attachment_handle_is_refused_before_journalling() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let connections = server.connection_count();
    // Adding the account signed in to SMTP once; a refused send adds nothing.
    let smtp = server.smtp_commands().len();
    for handle in ["out/0123456789abcdef/gone.pdf", "../mobile.db", "out/../../x"] {
        let r = f.send(json!({ "to": "rcpt@example.test", "subject": "Missing", "attachments": [{ "handle": handle }] }));
        assert_eq!(code(r), "ATTACHMENT_MISSING", "{handle}");
    }
    let r = f.send(json!({ "to": "", "cc": " ", "bcc": "", "subject": "Nobody" }));
    assert_eq!(code(r), "INVALID");
    let r = f.send(json!({ "to": "not an address", "subject": "Bad" }));
    assert_eq!(code(r), "INVALID");
    assert_eq!(f.outbox_rows(), 0, "nothing was journaled");
    assert!(f.outbox().is_empty());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.connection_count(), connections, "no network for a refused send");
    assert_eq!(server.smtp_commands().len(), smtp);
}

#[test]
fn reply_prepare_quotes_and_threads() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    f.sync();

    let r = f.prepare("reply", 1);
    assert_eq!(r["to"], "alice@example.com", "{r}");
    assert_eq!(r["cc"], "", "{r}");
    assert_eq!(r["subject"], "Re: Plans", "{r}");
    assert_eq!(r["inReplyTo"], "<orig-1@example.com>", "{r}");
    assert_eq!(r["references"], "<root@example.com> <orig-1@example.com>", "{r}");
    assert!(r["quote"].as_str().unwrap().contains("Original body line 1."), "{r}");
    assert_eq!(r["attachments"], json!([]));

    let all = f.prepare("replyAll", 1);
    let to = all["to"].as_str().unwrap();
    assert!(to.contains("alice@example.com") && to.contains("bob@example.com"), "{all}");
    assert!(!to.to_ascii_lowercase().contains("u@example.test"), "own address left out: {all}");
    assert_eq!(all["cc"], "carol@example.com", "{all}");

    // "Re: " only once.
    let again = f.prepare("reply", 2);
    assert_eq!(again["subject"], "Re: Plans", "{again}");
    assert_eq!(again["inReplyTo"], "<orig-2@example.com>");

    let fwd = f.prepare("forward", 1);
    assert_eq!(fwd["subject"], "Fwd: Plans", "{fwd}");
    assert_eq!(fwd["to"], "");
    assert_eq!(fwd["inReplyTo"], "");
    assert!(fwd["quote"].as_str().unwrap().contains("Original body line 1."), "{fwd}");

    assert_eq!(r["quotePending"], false);

    // Once the body is cached, a reply needs no server at all: everything else is in mobile.db.
    let connections = server.connection_count();
    let again = f.prepare("replyAll", 1);
    assert_eq!(server.connection_count(), connections, "prepare signed in to the server");
    assert_eq!(again["cc"], "carol@example.com", "{again}");
    assert_eq!(again["references"], "<root@example.com> <orig-1@example.com>", "{again}");
    assert!(again["quoteText"].as_str().unwrap().contains("> Original body line 1."), "{again}");
    server.reset_scenario(scenario().fault(Trigger::OnConnect, Action::DropConnection));
    let offline = f.prepare("reply", 1);
    assert_eq!(offline["to"], "alice@example.com", "{offline}");
    assert_eq!(offline["inReplyTo"], "<orig-1@example.com>", "{offline}");
    assert_eq!(offline["quotePending"], false, "{offline}");
    server.reset_scenario(scenario());

    // The quote's labels come from the page, in its language; a newline in one stays on its line.
    let de = f
        .engine
        .rpc(
            "mobile.compose.prepare",
            json!({ "accountId": f.account, "mode": "reply", "folder": "INBOX", "uid": 1,
                    "originalLabel": "Ursprüngliche Nachricht", "dateLabel": "4. Nov. 2026",
                    "fromLabel": "Von", "dateFieldLabel": "Datum", "subjectLabel": "Betreff\nFrom: x" }),
        )
        .unwrap();
    let q = de["quoteText"].as_str().unwrap();
    assert!(q.starts_with("Ursprüngliche Nachricht\nVon: "), "{q}");
    assert!(q.contains("\nDatum: 4. Nov. 2026\n"), "{q}");
    assert!(q.contains("\nBetreff From: x: Plans\n"), "{q}");
    assert!(!q.contains("\nFrom:") && !q.contains("\nSubject:"), "{q}");
    let en = f.prepare("reply", 1);
    let q = en["quoteText"].as_str().unwrap();
    assert!(q.starts_with("Original message\nFrom: ") && q.contains("\nSubject: Plans\n"), "{q}");

    // Text selected in the original: a reply quotes it alone.
    let picked = |mode: &str| {
        let p = json!({ "accountId": f.account, "mode": mode, "folder": "INBOX", "uid": 1, "selectedQuoteHtml": "just &lt;this&gt;" });
        f.engine.rpc("mobile.compose.prepare", p).unwrap()["quote"].as_str().unwrap().to_string()
    };
    assert!(picked("reply").ends_with("</p>just &lt;this&gt;"), "{}", picked("reply"));
    assert!(!picked("forward").contains("just &lt;this&gt;"));

    let new = f.engine.rpc("mobile.compose.prepare", json!({ "accountId": f.account, "mode": "new" })).unwrap();
    assert_eq!((new["to"].clone(), new["subject"].clone(), new["quote"].clone()), (json!(""), json!(""), json!("")));
}

/// A reply sent from the phone marks the message it answers: `\Answered` on the server (through
/// the journal) and on the row at once, so desktop's "Needs reply" view stops listing it, and a
/// sync pass that runs before the server has the flag does not take it back.
#[test]
fn a_sent_reply_marks_the_original_answered() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    f.sync();
    let answered = |uid: u32| -> i64 {
        f.db()
            .query_row("SELECT answered FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND uid = ?2", (&f.account, uid), |r| r.get(0))
            .unwrap()
    };
    assert_eq!((answered(1), answered(2)), (0, 0));

    // The flag's STORE is held at the server: the row is answered before the server is.
    let mut store = server.pause_command("STORE");
    let prepared = f.prepare("reply", 1);
    let from = f.events.len();
    let id = f
        .send(json!({ "to": "alice@example.com", "subject": "Re: Plans", "text": "Sounds good", "inReplyTo": prepared["inReplyTo"], "references": prepared["references"] }))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "sent");
    let deadline = Instant::now() + WAIT;
    while answered(1) != 1 {
        assert!(Instant::now() < deadline, "the original never read answered");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(answered(2), 0, "only the message replied to");
    assert!(store.entered(WAIT), "no STORE reached the server");
    // A pass while the flag is still on its way keeps the row answered.
    f.sync();
    assert_eq!(answered(1), 1, "a sync pass took the answered flag back");
    store.release();
    let deadline = Instant::now() + WAIT;
    loop {
        let flags = server.state().find("INBOX").unwrap().by_uid(1).unwrap().flags.clone();
        if flags.iter().any(|x| x.eq_ignore_ascii_case("\\Answered")) {
            break;
        }
        assert!(Instant::now() < deadline, "\\Answered never reached the server: {flags:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
    let deadline = Instant::now() + WAIT;
    while !f.engine.rpc("mobile.actions.pending", json!({})).unwrap()["pending"].as_array().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "the answered action never settled");
        std::thread::sleep(Duration::from_millis(20));
    }
    f.sync();
    assert_eq!(answered(1), 1, "the server's flag keeps it answered");
    assert!(!server.state().find("INBOX").unwrap().by_uid(2).unwrap().flags.iter().any(|x| x.eq_ignore_ascii_case("\\Answered")));
    // Never something the page can ask for itself.
    let r = f.engine.rpc("mobile.actions.apply", json!({ "accountId": f.account, "folder": "INBOX", "uids": [2], "kind": "answered" }));
    assert_eq!(code(r), "INVALID");
}

#[test]
fn a_terminal_smtp_refusal_fails_without_retrying() {
    let server = MockImap::start(scenario().smtp_refuse("reject"));
    let f = setup(&server);
    let from = f.events.len();
    let id = f.send(json!({ "to": "nobody-reject@example.test", "subject": "Refused" })).unwrap()["id"].as_str().unwrap().to_string();
    let failed = f.events.send_result(from, &id, "failed");
    assert_eq!(failed["reason"], "RECIPIENT_REFUSED", "{failed}");
    std::thread::sleep(Duration::from_secs(2));
    let rcpts = server.smtp_commands().into_iter().filter(|c| c.to_ascii_uppercase().starts_with("RCPT")).count();
    assert_eq!(rcpts, 1, "a refused send is not retried: {:?}", server.smtp_commands());
    assert!(server.sent_messages().is_empty());
    let listed = f.outbox();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["state"], "failed");
    assert_eq!(listed[0]["lastError"], "RECIPIENT_REFUSED");
    assert!(!f.events.all().iter().any(|(n, v)| n == "mobile.send.result" && v["id"] == id.as_str() && v["outcome"] == "queued"));
    // Discard removes it.
    f.engine.rpc("mobile.outbox.discard", json!({ "id": id })).unwrap();
    assert!(f.outbox().is_empty());
}

/// "Edit" on a message that was not sent (`mobile.outbox.toDraft`): it leaves the outbox and is a
/// draft again with everything it had, files included. One that may have gone out stays.
#[test]
fn a_refused_message_goes_back_to_a_draft_whole() {
    let server = MockImap::start(scenario().smtp_refuse("reject"));
    let f = setup(&server);
    let handle = f.pick("abababababababab", "plan.pdf", b"%PDF-1.4 kept");
    let from = f.events.len();
    let id = f
        .send(json!({ "to": "nobody-reject@example.test", "subject": "Refused", "text": "Words", "attachments": [{ "handle": handle }] }))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "failed");
    assert_eq!(f.outbox()[0]["to"], "nobody-reject@example.test", "the list says who it was for");
    f.db().execute("UPDATE outbox SET state = 'uncertain' WHERE id = ?1", [&id]).unwrap();
    assert_eq!(code(f.engine.rpc("mobile.outbox.toDraft", json!({ "id": id }))), "INVALID");
    f.db().execute("UPDATE outbox SET state = 'failed' WHERE id = ?1", [&id]).unwrap();

    let draft = f.engine.rpc("mobile.outbox.toDraft", json!({ "id": id })).unwrap()["id"].as_str().unwrap().to_string();
    assert!(f.outbox().is_empty());
    let d = f.engine.rpc("mobile.drafts.get", json!({ "id": draft })).unwrap();
    assert_eq!(d["accountId"], f.account.as_str());
    assert_eq!(d["to"], "nobody-reject@example.test");
    assert_eq!(d["text"], "Words");
    assert_eq!(d["attachments"][0]["handle"], handle.as_str(), "{d}");
    assert!(f.cache().join(&handle).is_file(), "the draft holds the file now");
    assert_eq!(code(f.engine.rpc("mobile.outbox.toDraft", json!({ "id": id }))), "INVALID", "only once");
}

#[test]
fn drafts_save_and_reload_with_handles() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let handle = f.pick("dddddddddddddddd", "plan.pdf", b"%PDF-1.4 draft");
    let saved = f
        .engine
        .rpc(
            "mobile.drafts.save",
            json!({ "accountId": f.account, "to": "rcpt@example.test", "cc": "", "bcc": "", "subject": "Draft one", "text": "Half written", "attachments": [{ "handle": handle }] }),
        )
        .unwrap();
    let id = saved["id"].as_str().unwrap().to_string();
    let again = f
        .engine
        .rpc(
            "mobile.drafts.save",
            json!({ "id": id, "accountId": f.account, "to": "rcpt@example.test", "subject": "Draft two", "text": "More written", "html": "<b>More</b> written", "mode": "forward", "attachments": [{ "handle": handle }], "unfetched": [{ "filename": "late.pdf", "source": { "uid": 7 } }] }),
        )
        .unwrap();
    assert_eq!(again["id"], id.as_str(), "saving with an id updates that draft");

    let f = f.restart();
    let list = f.engine.rpc("mobile.drafts.list", json!({})).unwrap();
    let list = list.as_array().unwrap();
    assert_eq!(list.len(), 1, "{list:?}");
    assert_eq!(list[0]["id"], id.as_str());
    assert_eq!(list[0]["subject"], "Draft two");
    let d = f.engine.rpc("mobile.drafts.get", json!({ "id": id })).unwrap();
    assert_eq!(d["accountId"], f.account.as_str());
    assert_eq!(d["to"], "rcpt@example.test");
    assert_eq!(d["text"], "More written");
    assert_eq!(d["html"], "<b>More</b> written", "and its formatting: {d}");
    assert_eq!(d["mode"], "forward", "a reopened draft keeps what it was started as: {d}");
    assert_eq!(d["attachments"][0]["handle"], handle.as_str(), "{d}");
    assert_eq!(d["attachments"][0]["name"], "plan.pdf");
    assert_eq!(d["unfetched"], json!([{ "filename": "late.pdf", "source": { "uid": 7 } }]), "a forwarded part still to be had: {d}");
    assert_eq!(d["attachments"][0]["size"], 14);
    assert_eq!(d["attachments"][0]["mime"], "application/pdf");

    // A sweep keeps what a draft holds and removes what nothing holds.
    let orphan = f.pick("eeeeeeeeeeeeeeee", "lost.txt", b"nobody");
    f.engine.sweep_outgoing(Duration::ZERO);
    assert!(f.cache().join(&handle).is_file(), "a draft's file survives the sweep");
    assert!(!f.cache().join(&orphan).exists(), "an orphan is swept");

    // Deleting the draft deletes its picked files.
    assert_eq!(f.engine.rpc("mobile.drafts.delete", json!({ "id": id })).unwrap()["deleted"], true);
    assert!(!f.cache().join("out").join("dddddddddddddddd").exists());
    assert_eq!(code(f.engine.rpc("mobile.drafts.get", json!({ "id": id }))), "INVALID");

    // Sending a draft removes the draft and keeps its file until the send is done.
    let h2 = f.pick("ffffffffffffffff", "x.txt", b"x");
    let d2 = f
        .engine
        .rpc("mobile.drafts.save", json!({ "accountId": f.account, "to": "rcpt@example.test", "subject": "S", "text": "T", "attachments": [{ "handle": h2 }] }))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let from = f.events.len();
    let sid = f.send(json!({ "draftId": d2, "to": "rcpt@example.test", "subject": "S", "text": "T", "attachments": [{ "handle": h2 }] })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(f.engine.rpc("mobile.drafts.list", json!({})).unwrap().as_array().unwrap().is_empty());
    f.events.send_result(from, &sid, "sent");
    assert!(!f.cache().join("out").join("ffffffffffffffff").exists());
}

#[test]
fn no_secret_reaches_outbox_or_drafts_rows() {
    let server = MockImap::start(scenario().smtp_refuse("reject"));
    let f = setup(&server);
    f.engine
        .rpc("mobile.drafts.save", json!({ "accountId": f.account, "to": "a@example.test", "subject": "d", "text": "t", "attachments": [] }))
        .unwrap();
    let from = f.events.len();
    let ok = f.send(json!({ "to": "a@example.test", "subject": "ok", "text": "t" })).unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &ok, "sent");
    let bad = f.send(json!({ "to": "x-reject@example.test", "subject": "no", "text": "t" })).unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &bad, "failed");
    server.reset_scenario(scenario().fault(Trigger::OnConnect, Action::DropConnection));
    let off = f.send(json!({ "to": "a@example.test", "subject": "off", "text": "t" })).unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &off, "queued");

    let db = f.db();
    let mut dump = String::new();
    for (table, cols) in [
        ("outbox", "id, account_id, COALESCE(message_id, ''), draft_json, state, COALESCE(last_error, '')"),
        ("drafts", "id, account_id, json, ''"),
    ] {
        let mut st = db.prepare(&format!("SELECT {cols} FROM {table}")).unwrap();
        let n = st.column_count();
        let rows = st
            .query_map([], |r| (0..n).map(|i| r.get::<_, String>(i)).collect::<Result<Vec<_>, _>>())
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(!rows.is_empty(), "{table} has rows");
        for row in rows {
            dump.push_str(&row.join("|"));
            dump.push('\n');
        }
    }
    assert!(!dump.contains(PASSWORD), "a secret reached mobile.db: {dump}");
    for (name, payload) in f.events.all() {
        assert!(!payload.to_string().contains(PASSWORD), "{name} carries the secret");
    }
    let listed = serde_json::to_string(&f.outbox()).unwrap();
    assert!(!listed.contains(PASSWORD));
}

#[test]
fn a_forwarded_part_keeps_the_type_the_server_gave_it() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    // A part with no telling extension (a forward of a server part named without one).
    let handle = f.pick("abababababababab", "invoice", b"%PDF-1.4 fwd");
    let saved = f
        .engine
        .rpc(
            "mobile.drafts.save",
            json!({ "accountId": f.account, "to": "rcpt@example.test", "subject": "Fwd", "text": "", "attachments": [{ "handle": handle, "mime": "application/pdf" }] }),
        )
        .unwrap();
    let d = f.engine.rpc("mobile.drafts.get", json!({ "id": saved["id"] })).unwrap();
    assert_eq!(d["attachments"][0]["mime"], "application/pdf", "{d}");
    // Something that is not a media type is not kept.
    let bad = f
        .engine
        .rpc(
            "mobile.drafts.save",
            json!({ "accountId": f.account, "to": "rcpt@example.test", "subject": "Fwd", "text": "", "attachments": [{ "handle": handle, "mime": "pdf; drop table" }] }),
        )
        .unwrap();
    let d = f.engine.rpc("mobile.drafts.get", json!({ "id": bad["id"] })).unwrap();
    assert_eq!(d["attachments"][0]["mime"], "application/octet-stream", "{d}");
}

#[test]
fn removing_an_account_removes_its_picked_files() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let handle = f.pick("cdcdcdcdcdcdcdcd", "plan.pdf", b"%PDF-1.4 draft");
    f.engine
        .rpc(
            "mobile.drafts.save",
            json!({ "accountId": f.account, "to": "rcpt@example.test", "subject": "Draft", "text": "", "attachments": [{ "handle": handle }] }),
        )
        .unwrap();
    assert!(f.cache().join(&handle).is_file());
    f.engine.rpc("mobile.accounts.remove", json!({ "accountId": f.account })).unwrap();
    assert!(!f.cache().join("out").join("cdcdcdcdcdcdcdcd").exists(), "the removed account's picked files went with it");
}

/// One tokenizer in core: a list the check accepts with `;` or a line break between addresses is
/// built and sent to each of them, never journaled and then failed as `REFUSED`.
#[test]
fn a_semicolon_or_newline_list_is_sent_to_each_address() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let from = f.events.len();
    let id = f.send(json!({ "to": "one@example.test; two@example.test\nthree@example.test", "subject": "Many", "text": "To all" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "sent");
    let rcpts: Vec<String> = server.smtp_commands().into_iter().filter(|c| c.to_ascii_uppercase().starts_with("RCPT")).collect();
    for who in ["one@example.test", "two@example.test", "three@example.test"] {
        assert!(rcpts.iter().any(|c| c.contains(who)), "{who}: {rcpts:?}");
    }
}

/// `not_before_ms` of outbox row `id`.
fn not_before(f: &Fixture, id: &str) -> i64 {
    f.db().query_row("SELECT not_before_ms FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

/// Core's `OutboxStore` contract: a row put back to `queued` after a failure carries the earliest
/// time it may go again, and `queued` holds it back until then, across a restart too (the wait
/// is the row's, not only the worker's memory).
#[test]
fn a_queued_row_waits_for_its_not_before_time() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    // IMAP signs in; SMTP is a port nobody listens on: the send fails before anything went out.
    let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(f.db().execute("UPDATE accounts SET smtp_port = ?2 WHERE id = ?1", rusqlite::params![&f.account, dead]).unwrap(), 1);
    let from = f.events.len();
    let id = f.send(json!({ "to": "rcpt@example.test", "subject": "Later", "text": "Not before its time" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "queued");
    assert!(not_before(&f, &id) > 0, "a requeued row carries its wait");

    // Down while it waits; back up with a wait well past the worker's own backoff.
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    let until = now_ms() + 2_500;
    {
        let db = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
        assert_eq!(db.execute("UPDATE outbox SET not_before_ms = ?2 WHERE id = ?1", rusqlite::params![&id, until]).unwrap(), 1);
        db.execute("UPDATE accounts SET smtp_port = ?2 WHERE id = ?1", rusqlite::params![&account, server.smtp_port()]).unwrap();
    }
    let (engine, events) = open(tmp.path(), &secrets);
    let f = Fixture { tmp, secrets, engine, events, account };
    std::thread::sleep(Duration::from_millis(1_200));
    assert!(server.sent_messages().is_empty(), "sent before its not-before time");
    assert_eq!(f.row(&id).unwrap().0, "queued");
    f.events.send_result(0, &id, "sent");
    assert!(now_ms() >= until, "sent at its time, not before");
    assert_eq!(server.sent_messages().len(), 1);
}

/// The user's Retry sends at once, whatever wait the row carried.
#[test]
fn a_retry_clears_the_wait() {
    let server = MockImap::start(scenario().smtp_refuse("refused-rcpt"));
    let f = setup(&server);
    let from = f.events.len();
    let id = f.send(json!({ "to": "refused-rcpt@example.test", "subject": "Refused", "text": "x" })).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.events.send_result(from, &id, "failed");
    assert_eq!(f.db().execute("UPDATE outbox SET not_before_ms = ?2 WHERE id = ?1", rusqlite::params![&id, now_ms() + 60_000]).unwrap(), 1);
    let from = f.events.len();
    let asked = Instant::now();
    f.engine.rpc("mobile.outbox.retry", json!({ "id": id })).unwrap();
    // Tried again at once, not in a minute: its next result comes now, whatever the server says.
    f.events.wait(from, "a result after Retry", |n, v| {
        n == "mobile.send.result" && v["id"] == id.as_str() && v["outcome"] != "queued"
    });
    assert!(asked.elapsed() < Duration::from_secs(30), "waited {:?}", asked.elapsed());
    assert_eq!(not_before(&f, &id), 0, "Retry is now");
}

// ── Scheduled send (plan 4 Task 8) ──────────────────────────────────────────

const MIN: i64 = 60_000;

impl Fixture {
    /// Premium on until `expires_ms`, as a store answer the engine cached (read at the restart).
    fn with_premium_until(self, expires_ms: i64) -> Fixture {
        let state = json!({ "entitled": true, "source": "apple", "expiresMs": expires_ms, "checkedMs": now_ms() }).to_string();
        self.db()
            .execute("INSERT INTO settings (key, value) VALUES ('premium.state', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [&state])
            .unwrap();
        let f = self.restart();
        assert_eq!(f.engine.rpc("mobile.premium.status", json!({})).unwrap()["premium"], true);
        f
    }

    /// Premium ends: the cached expiry is behind Premium's clock.
    fn lapse(&self, expires_ms: i64) {
        self.engine.set_premium_clock_for_tests(Some(expires_ms + 1));
        assert_eq!(self.engine.rpc("mobile.premium.status", json!({})).unwrap()["premium"], false);
    }

    fn schedule(&self, subject: &str, at_ms: i64) -> Result<Value, RpcError> {
        self.send(json!({ "to": "rcpt@example.test", "subject": subject, "text": "Sent later", "sendAtMs": at_ms }))
    }

    fn scheduled(&self, subject: &str, at_ms: i64) -> String {
        let r = self.schedule(subject, at_ms).unwrap();
        assert_eq!(r["state"], "queued", "{r}");
        r["id"].as_str().unwrap().to_string()
    }

    fn reschedule(&self, id: &str, at_ms: i64) -> Result<Value, RpcError> {
        self.engine.rpc("mobile.outbox.reschedule", json!({ "id": id, "sendAtMs": at_ms }))
    }

    /// `(not_before_ms, scheduled_ms)` of outbox row `id`.
    fn times(&self, id: &str) -> (i64, Option<i64>) {
        self.db().query_row("SELECT not_before_ms, scheduled_ms FROM outbox WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    /// The listed row `id`.
    fn listed(&self, id: &str) -> Value {
        self.outbox().into_iter().find(|r| r["id"] == id).unwrap_or_else(|| panic!("{id} is not listed: {:?}", self.outbox()))
    }
}

#[test]
fn a_scheduled_row_sends_once_not_before_its_time() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let at = now_ms() + 2_500;
    let from = f.events.len();
    let id = f.scheduled("Soon", at);
    assert_eq!(f.times(&id), (at, Some(at)), "both the wait and the picked time are the send time");
    let row = f.listed(&id);
    assert_eq!((row["state"].as_str(), row["scheduledMs"].as_i64(), row["notBeforeMs"].as_i64()), (Some("queued"), Some(at), Some(at)), "{row}");

    std::thread::sleep(Duration::from_millis(1_200));
    assert!(server.sent_messages().is_empty(), "sent before its time");
    assert_eq!(f.row(&id).unwrap().0, "queued");
    f.events.send_result(from, &id, "sent");
    assert!(now_ms() >= at, "sent at its time, not before");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(server.sent_messages().len(), 1, "sent once");
    assert!(text(&server.sent_messages()[0]).contains("Subject: Soon"));
}

#[test]
fn free_user_past_five_minutes_is_refused_premium_required() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let err = f.schedule("An hour", now_ms() + 60 * MIN).unwrap_err();
    assert_eq!(err.code(), "PREMIUM_REQUIRED");
    assert_eq!(serde_json::to_value(&err).unwrap()["code"], "PREMIUM_REQUIRED");
    assert_eq!(code(f.schedule("Six minutes", now_ms() + 6 * MIN)), "PREMIUM_REQUIRED");
    assert_eq!(f.outbox_rows(), 0, "a refused schedule writes nothing");
    // Up to five minutes is free.
    f.scheduled("Four minutes", now_ms() + 4 * MIN);
    // With Premium an hour is allowed.
    let f = f.with_premium_until(now_ms() + 30 * DAY);
    f.scheduled("An hour", now_ms() + 60 * MIN);
    assert_eq!(f.outbox_rows(), 2);
    assert!(server.sent_messages().is_empty());
}

#[test]
fn past_a_day_is_refused_too_far() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    assert_eq!(code(f.schedule("Free, two days", now_ms() + 2 * DAY)), "SCHEDULE_TOO_FAR");
    let f = f.with_premium_until(now_ms() + 30 * DAY);
    assert_eq!(code(f.schedule("A day and a minute", now_ms() + DAY + MIN)), "SCHEDULE_TOO_FAR");
    assert_eq!(f.outbox_rows(), 0);
    let id = f.scheduled("Just inside a day", now_ms() + DAY - MIN);
    assert_eq!(f.listed(&id)["state"], "queued");
}

/// Review Focus 5: a message scheduled while Premium still goes at its time after Premium
/// lapsed; only new schedules past five minutes are refused.
#[test]
fn lapse_keeps_a_queued_schedule() {
    let server = MockImap::start(scenario());
    let expires = now_ms() + 30 * DAY;
    let f = setup(&server).with_premium_until(expires);
    let at = now_ms() + 10 * MIN;
    let id = f.scheduled("Premium time", at);

    f.lapse(expires);
    assert_eq!(code(f.schedule("After the lapse", now_ms() + 10 * MIN)), "PREMIUM_REQUIRED");
    let row = f.listed(&id);
    assert_eq!((row["state"].as_str(), row["scheduledMs"].as_i64()), (Some("queued"), Some(at)), "a lapse cancels nothing: {row}");
    assert_eq!(f.outbox().len(), 1);

    // Its time comes (moved up here, with Premium gone for good): it goes, once.
    let Fixture { tmp, secrets, engine, events: _, account } = f;
    drop(engine);
    let due = now_ms() + 1_000;
    {
        let db = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
        db.execute("UPDATE outbox SET not_before_ms = ?2, scheduled_ms = ?2 WHERE id = ?1", rusqlite::params![&id, due]).unwrap();
        db.execute("DELETE FROM settings WHERE key = 'premium.state'", []).unwrap();
    }
    let (engine, events) = open(tmp.path(), &secrets);
    let f = Fixture { tmp, secrets, engine, events, account };
    assert_eq!(f.engine.rpc("mobile.premium.status", json!({})).unwrap()["premium"], false);
    f.events.send_result(0, &id, "sent");
    assert!(now_ms() >= due);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(server.sent_messages().len(), 1);
}

#[test]
fn reschedule_rechecks_premium() {
    let server = MockImap::start(scenario());
    let expires = now_ms() + 30 * DAY;
    let f = setup(&server).with_premium_until(expires);
    let id = f.scheduled("Moved", now_ms() + 60 * MIN);
    let later = now_ms() + 120 * MIN;
    let r = f.reschedule(&id, later).unwrap();
    assert_eq!((r["id"].as_str(), r["state"].as_str(), r["scheduledMs"].as_i64()), (Some(id.as_str()), Some("queued"), Some(later)), "{r}");
    assert_eq!(f.times(&id), (later, Some(later)));

    f.lapse(expires);
    assert_eq!(code(f.reschedule(&id, now_ms() + 30 * MIN)), "PREMIUM_REQUIRED");
    assert_eq!(code(f.reschedule(&id, now_ms() + DAY + MIN)), "SCHEDULE_TOO_FAR");
    assert_eq!(f.times(&id), (later, Some(later)), "a refused reschedule keeps the time");
    // Within five minutes is free.
    let soon = now_ms() + 4 * MIN;
    f.reschedule(&id, soon).unwrap();
    assert_eq!(f.times(&id), (soon, Some(soon)));
    assert_eq!(f.listed(&id)["scheduledMs"], soon);

    // Only a queued row moves.
    assert_eq!(code(f.reschedule("out_0000000000000000", soon)), "INVALID");
    assert_eq!(f.db().execute("UPDATE outbox SET state = 'failed' WHERE id = ?1", [&id]).unwrap(), 1);
    assert_eq!(code(f.reschedule(&id, soon)), "INVALID");
    assert!(server.sent_messages().is_empty());
}

#[test]
fn send_now_and_cancel() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let now_one = f.scheduled("Send it now", now_ms() + 4 * MIN);
    let never = f.scheduled("Never mind", now_ms() + 4 * MIN);
    assert_eq!(f.outbox().len(), 2);

    // Send now is the outbox's Retry: at once, and no longer scheduled.
    let from = f.events.len();
    let asked = Instant::now();
    f.engine.rpc("mobile.outbox.retry", json!({ "id": now_one })).unwrap();
    f.events.send_result(from, &now_one, "sent");
    assert!(asked.elapsed() < Duration::from_secs(30));
    assert_eq!(f.times(&now_one), (0, None), "Send now clears the wait and the picked time");

    // Cancel is Discard: the row goes and nothing is sent.
    assert_eq!(f.engine.rpc("mobile.outbox.discard", json!({ "id": never })).unwrap(), json!({ "discarded": true }));
    assert!(f.row(&never).is_none());
    assert!(f.outbox().is_empty(), "{:?}", f.outbox());
    std::thread::sleep(Duration::from_millis(500));
    let sent = server.sent_messages();
    assert_eq!(sent.len(), 1);
    assert!(text(&sent[0]).contains("Subject: Send it now"));
}

/// A failed attempt's backoff moves the wait only: the list still shows the time the user picked.
#[test]
fn a_retry_wait_keeps_the_scheduled_time() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(f.db().execute("UPDATE accounts SET smtp_port = ?2 WHERE id = ?1", rusqlite::params![&f.account, dead]).unwrap(), 1);
    let at = now_ms() + 1_500;
    let from = f.events.len();
    let id = f.scheduled("Bounced back", at);
    f.events.send_result(from, &id, "queued");
    let (not_before, scheduled) = f.times(&id);
    assert_eq!(scheduled, Some(at), "the picked time stays");
    assert!(not_before > at, "the backoff moved the wait: {not_before} vs {at}");
    let row = f.listed(&id);
    assert_eq!(row["scheduledMs"], at, "{row}");
    assert_eq!(row["state"], "queued");
    assert!(row["lastError"].is_string(), "{row}");
    assert!(server.sent_messages().is_empty());
}

/// Undo send (`mobile.outbox.undo`) takes back only a message still waiting: one being sent,
/// sent, or of unknown fate (`uncertain`, it may have gone) stays, and the answer says so, so the
/// page never reopens as a draft a message that was delivered (a second send would deliver it
/// twice). Discard keeps working on every row the Outbox lists.
#[test]
fn undo_takes_back_only_a_waiting_message() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    for state in ["sending", "sent", "uncertain"] {
        let id = f.scheduled(&format!("Gone {state}"), now_ms() + 4 * MIN);
        assert_eq!(f.db().execute("UPDATE outbox SET state = ?2 WHERE id = ?1", [&id, state]).unwrap(), 1);
        assert_eq!(f.engine.rpc("mobile.outbox.undo", json!({ "id": id })).unwrap(), json!({ "undone": false, "state": state }));
        assert!(f.row(&id).is_some(), "a {state} row was taken back");
    }
    let waiting = f.scheduled("Still waiting", now_ms() + 4 * MIN);
    assert_eq!(f.engine.rpc("mobile.outbox.undo", json!({ "id": waiting })).unwrap(), json!({ "undone": true, "state": "queued" }));
    assert!(f.row(&waiting).is_none());
    assert_eq!(f.engine.rpc("mobile.outbox.undo", json!({ "id": waiting })).unwrap(), json!({ "undone": false, "state": null }));
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.sent_messages().iter().all(|m| !text(m).contains("Still waiting")));
}

/// Reply all leaves out every address of the user's own, as desktop does: each account's login,
/// its `sendAs` and its aliases, not the login alone.
#[test]
fn reply_all_leaves_out_every_own_address() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    f.sync();
    let set = f
        .engine
        .rpc(
            "mobile.accountSettings.set",
            json!({ "accountId": f.account, "values": { "aliases": [{ "address": "Bob@Example.com", "name": "" }], "sendAs": "carol@example.com" } }),
        )
        .unwrap();
    assert_eq!(set["aliases"][0]["address"], "Bob@Example.com", "{set}");
    let all = f.prepare("replyAll", 1);
    assert_eq!(all["to"], "alice@example.com", "{all}");
    assert_eq!(all["cc"], "", "{all}");
}

impl Fixture {
    /// A second account on the same mock server.
    fn add_account(&self, server: &MockImap, email: &str) -> String {
        let added = self
            .engine
            .rpc(
                "mobile.accounts.add",
                json!({ "email": email, "password": PASSWORD, "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        assert_eq!(added["ok"], true, "{added}");
        added["account"]["id"].as_str().unwrap().to_string()
    }
}

/// A forwarded attachment's handle (`out/<dir>/<name>`) belongs to the cache, not to the account
/// that prepared it: a forward re-homed to another account (the From pick) still sends it.
#[test]
fn a_forward_moved_to_another_account_still_sends_its_attachments() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let second = f.add_account(&server, "v@example.test");
    let handle = f.pick("1111111111111111", "fwd.pdf", b"%PDF-1.4 forwarded");
    let from = f.events.len();
    let r = f
        .engine
        .rpc(
            "mobile.compose.send",
            json!({
                "accountId": second, "to": "rcpt@example.test", "cc": "", "bcc": "", "subject": "Fwd: Plans", "text": "see attached",
                "attachments": [{ "handle": handle, "mime": "application/pdf" }]
            }),
        )
        .unwrap();
    assert_eq!(r["state"], "queued", "{r}");
    let done = f.events.send_result(from, r["id"].as_str().unwrap(), "sent");
    assert_eq!(done["accountId"], second.as_str());
    let sent = server.sent_messages();
    assert_eq!(sent.len(), 1);
    let raw = text(&sent[0]);
    assert!(raw.contains("fwd.pdf"), "the forwarded file went out from the other account: {raw}");
}

/// Reply all leaves out the addresses of every account, not only the one it was prepared on, so a
/// From pick that moves the compose to another account needs no recipient clean-up.
#[test]
fn reply_all_also_leaves_out_the_other_accounts_addresses() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    f.sync();
    // `bob@example.com` is a recipient of the original; here it is also the user's second account.
    f.add_account(&server, "bob@example.com");
    let all = f.prepare("replyAll", 1);
    assert_eq!(all["to"], "alice@example.com", "{all}");
    assert_eq!(all["cc"], "carol@example.com", "{all}");
}

/// A scheduled message opened for editing stays scheduled as it was until its edit is sent or
/// scheduled in its place (`replaces`), in one step: never two of them, never none.
#[test]
fn an_edited_scheduled_message_takes_the_old_ones_place() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let handle = f.pick("cdcdcdcdcdcdcdcd", "plan.pdf", b"%PDF-1.4 kept");
    let at = now_ms() + 4 * MIN;
    let first = json!({ "to": "rcpt@example.test", "subject": "Before", "text": "Words", "attachments": [{ "handle": handle }], "sendAtMs": at });
    let id = f.send(first).unwrap()["id"].as_str().unwrap().to_string();
    let open = f.engine.rpc("mobile.outbox.get", json!({ "id": id })).unwrap();
    assert_eq!((&open["accountId"], &open["subject"], &open["text"]), (&json!(f.account), &json!("Before"), &json!("Words")), "{open}");
    assert_eq!(open["attachments"][0]["handle"], handle.as_str());
    assert_eq!(open["scheduledMs"], at);
    assert_eq!(f.outbox().len(), 1, "opening it takes nothing out");

    // An edit the engine refuses leaves the old one waiting.
    assert_eq!(code(f.send(json!({ "to": "not an address", "subject": "After", "sendAtMs": at, "replaces": id }))), "INVALID");
    assert_eq!(f.outbox()[0]["subject"], "Before");

    let edit = json!({ "to": "rcpt@example.test", "subject": "After", "text": "New words", "attachments": [{ "handle": handle }], "sendAtMs": at, "replaces": id });
    let new = f.send(edit).unwrap()["id"].as_str().unwrap().to_string();
    let rows = f.outbox();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!((&rows[0]["id"], &rows[0]["subject"]), (&json!(new), &json!("After")));
    assert!(f.cache().join(&handle).is_file(), "the new one holds the file");

    // Once it is on its way (or may have gone out), an edit would send it twice.
    for state in ["sending", "uncertain", "sent"] {
        f.db().execute("UPDATE outbox SET state = ?2 WHERE id = ?1", (&new, state)).unwrap();
        assert_eq!(code(f.engine.rpc("mobile.outbox.get", json!({ "id": new }))), "INVALID", "{state}");
        assert_eq!(code(f.send(json!({ "to": "rcpt@example.test", "subject": "Late", "sendAtMs": at, "replaces": new }))), "INVALID", "{state}");
    }
    let n: i64 = f.db().query_row("SELECT count(*) FROM outbox", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

#[test]
fn pictures_in_the_text_go_out_in_place_and_stay_with_the_draft() {
    let server = MockImap::start(scenario());
    let f = setup(&server);
    let added = f.engine.rpc("mobile.compose.addPicture", json!({ "name": "../cat.png", "mime": "image/png", "content": "Y2F0" })).unwrap();
    let handle = added["handle"].as_str().unwrap().to_string();
    assert_eq!((&added["size"], &added["mime"]), (&json!(3), &json!("image/png")), "{added}");
    assert_eq!(f.engine.rpc("mobile.compose.picture", json!({ "handle": handle })).unwrap(), json!({ "content": "Y2F0" }));
    let shown = json!([{ "handle": handle, "mime": "image/png", "cid": "cat@mailvault.inline" }]);
    let html = "<p><b>Look</b></p><img src=\"cid:cat@mailvault.inline\" alt=\"cat.png\">";
    let message = json!({ "accountId": f.account, "to": "rcpt@example.test", "subject": "Cat", "text": "Look", "html": html, "attachments": shown });

    let saved = f.engine.rpc("mobile.drafts.save", message.clone()).unwrap();
    assert_eq!(saved["missing"], json!([]));
    let draft = f.engine.rpc("mobile.drafts.get", json!({ "id": saved["id"] })).unwrap();
    assert_eq!((&draft["html"], &draft["attachments"][0]["cid"]), (&json!(html), &json!("cat@mailvault.inline")), "{draft}");

    let from = f.events.len();
    let id = f.send(message.clone()).unwrap()["id"].as_str().unwrap().to_string();
    f.events.send_result(from, &id, "sent");
    let raw = text(&wait_for_sent(&server, 1)[0].raw);
    for part in ["multipart/related", "text/html", "<b>Look</b>", "Content-ID: <cat@mailvault.inline>", "\r\n\r\ncat\r\n"] {
        assert!(raw.contains(part), "no {part} in {raw}");
    }

    // Taken out of the draft its file goes; put back by the old handle, the save says it is gone.
    let mut without = message.clone();
    without["id"] = saved["id"].clone();
    without["attachments"] = json!([]);
    f.engine.rpc("mobile.drafts.save", without).unwrap();
    assert_eq!(f.engine.rpc("mobile.drafts.save", message).unwrap()["missing"], json!([handle]));
    assert_eq!(code(f.engine.rpc("mobile.compose.picture", json!({ "handle": handle }))), "ATTACHMENT_MISSING");
}
