//! `mobile.message.body` against the mock IMAP server. The LRU cap test is a unit test in
//! `src/body.rs`: the cap is overridable in unit tests only.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use serde_json::{json, Value};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const WAIT: Duration = Duration::from_secs(60);

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn recent(uid: u32, raw: String) -> Message {
    Message::new(uid, raw).with_internal_ms(now_ms() - 86_400_000 + uid as i64)
}

/// multipart/mixed [ alternative [ text, html ], application/pdf of 5 MB ].
fn with_big_attachment(uid: u32) -> Message {
    let pdf_b64: String = {
        let line = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0\r\n";
        line.repeat(5 * 1024 * 1024 / 57 + 1)
    };
    recent(
        uid,
        format!(
            "From: Ana <ana@example.com>\r\n\
             To: user@example.com\r\n\
             Subject: Quarterly report\r\n\
             Message-ID: <big-{uid}@example.com>\r\n\
             MIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=\"mix\"\r\n\
             \r\n\
             --mix\r\n\
             Content-Type: multipart/alternative; boundary=\"alt\"\r\n\
             \r\n\
             --alt\r\n\
             Content-Type: text/plain; charset=utf-8\r\n\
             Content-Transfer-Encoding: quoted-printable\r\n\
             \r\n\
             Hi,   the report   is =\r\n\
             attached. Gr=C3=BC=C3=9Fe\r\n\
             --alt\r\n\
             Content-Type: text/html; charset=utf-8\r\n\
             \r\n\
             <p>Hi, the report is attached.</p>\r\n\
             --alt--\r\n\
             --mix\r\n\
             Content-Type: application/pdf; name=\"report.pdf\"\r\n\
             Content-Disposition: attachment; filename=\"report.pdf\"\r\n\
             Content-Transfer-Encoding: base64\r\n\
             \r\n\
             {pdf_b64}\
             --mix--\r\n"
        ),
    )
}

fn html_only(uid: u32, html: &str) -> Message {
    recent(
        uid,
        format!(
            "From: News <news@example.com>\r\nSubject: Newsletter\r\nMessage-ID: <news-{uid}@example.com>\r\n\
             Content-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n"
        ),
    )
}

#[derive(Default)]
struct Events {
    list: Mutex<Vec<(String, Value)>>,
    cv: Condvar,
}

struct Fixture {
    tmp: tempfile::TempDir,
    secrets: Arc<MemorySecrets>,
    engine: Arc<Engine>,
    events: Arc<Events>,
    account: String,
}

fn open(dir: &std::path::Path, secrets: &Arc<MemorySecrets>) -> (Arc<Engine>, Arc<Events>) {
    let engine = Arc::new(Engine::open(dir, &dir.join("cache"), Arc::clone(secrets) as _).unwrap());
    let events = Arc::new(Events::default());
    let sink = Arc::clone(&events);
    engine.set_event_sink(move |name, payload| {
        sink.list.lock().unwrap().push((name.to_string(), payload));
        sink.cv.notify_all();
    });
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
            json!({ "email": "u@example.test", "password": "pw-body-test", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
        )
        .unwrap();
    assert_eq!(added["ok"], true, "{added}");
    let account = added["account"]["id"].as_str().unwrap().to_string();
    let f = Fixture { tmp, secrets, engine, events, account };
    f.sync();
    f
}

impl Fixture {
    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.tmp.path().join("mobile.db")).unwrap()
    }

    /// Premium on for a month, as a store answer the engine cached (read at the restart).
    fn premium(self) -> Fixture {
        let state = json!({ "entitled": true, "source": "apple", "expiresMs": now_ms() + 30 * 86_400_000, "checkedMs": now_ms() }).to_string();
        self.db()
            .execute("INSERT INTO settings (key, value) VALUES ('premium.state', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [&state])
            .unwrap();
        let Fixture { tmp, secrets, engine, events: _, account } = self;
        drop(engine);
        let (engine, events) = open(tmp.path(), &secrets);
        assert_eq!(engine.rpc("mobile.premium.status", json!({})).unwrap()["premium"], true);
        Fixture { tmp, secrets, engine, events, account }
    }

    /// One full pass (folder list and INBOX), waited for until it ends idle.
    fn sync(&self) {
        let from = self.events.list.lock().unwrap().len();
        self.engine.rpc("mobile.sync.refresh", json!({ "accountId": self.account })).unwrap();
        let deadline = Instant::now() + WAIT;
        let mut list = self.events.list.lock().unwrap();
        loop {
            let end = list.iter().skip(from).find(|(n, v)| n == "mobile.sync.state" && (v["state"] == "idle" || v["state"] == "error"));
            if let Some((_, v)) = end {
                assert_eq!(v["state"], "idle", "sync ended in error: {v}");
                return;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "sync did not end");
            list = self.events.cv.wait_timeout(list, left).unwrap().0;
        }
    }

    fn body(&self, uid: u32) -> Value {
        self.engine.rpc("mobile.message.body", json!({ "accountId": self.account, "folder": "INBOX", "uid": uid })).unwrap()
    }

    fn snippet(&self, uid: i64) -> String {
        let page = self
            .engine
            .rpc("mobile.messages.page", json!({ "accountId": self.account, "folder": "INBOX", "cursor": null, "limit": 50 }))
            .unwrap();
        let row = page["rows"].as_array().unwrap().iter().find(|r| r["uid"] == uid).cloned().unwrap();
        row["snippet"].as_str().unwrap().to_string()
    }
}

fn fetches(server: &MockImap) -> Vec<String> {
    server.commands().into_iter().filter(|c| c.to_ascii_uppercase().contains("FETCH")).collect()
}

#[test]
fn body_fetches_only_text_parts() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(with_big_attachment(1))));
    let f = setup(&server);
    assert_eq!(f.snippet(1), "", "no snippet before the body lands");
    let before = fetches(&server).len();

    let body = f.body(1);
    assert_eq!(body["gone"], false, "{body}");
    assert_eq!(body["html"].as_str().unwrap().trim_end(), "<p>Hi, the report is attached.</p>");
    assert_eq!(body["text"].as_str().unwrap().trim_end(), "Hi,   the report   is attached. Grüße");
    assert_eq!(body["remoteImages"], 0);
    assert_eq!(body["trackers"], 0);
    let att = body["attachments"].as_array().unwrap();
    assert_eq!(att.len(), 1, "{body}");
    assert_eq!(att[0]["section"], "2");
    assert_eq!(att[0]["filename"], "report.pdf");
    assert_eq!(att[0]["mime"], "application/pdf");
    assert!(att[0]["size"].as_u64().unwrap() > 5_000_000, "{}", att[0]);

    let sent = fetches(&server)[before..].to_vec();
    assert!(sent.iter().any(|c| c.contains("BODY.PEEK[1.1]")), "{sent:?}");
    assert!(sent.iter().any(|c| c.contains("BODY.PEEK[1.2]")), "{sent:?}");
    assert!(!sent.iter().any(|c| c.contains("BODY.PEEK[]") || c.contains("BODY[]")), "{sent:?}");
    assert!(!sent.iter().any(|c| c.contains("[2]")), "the attachment was fetched: {sent:?}");

    assert_eq!(f.snippet(1), "Hi, the report is attached. Grüße");

    // Cached: the second open sends nothing.
    let n = server.commands().len();
    assert_eq!(f.body(1), body);
    assert_eq!(server.commands().len(), n, "a cached body went to the server");
}

/// On Demand keeps no copy of an opened body, but the list row still takes its snippet (the
/// preview, and what ai.rs reads when no body is kept).
#[test]
fn an_opened_body_leaves_its_snippet_when_on_demand_keeps_no_copy() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, "<p>Hello there</p>"))));
    let f = setup(&server);
    f.engine.rpc("mobile.prefs.set", json!({ "fetchMode": "onDemand" })).unwrap();
    assert_eq!(f.snippet(1), "");
    assert_eq!(f.body(1)["gone"], false);
    assert_eq!(f.snippet(1), "Hello there");
    let kept: i64 = f.db().query_row("SELECT count(*) FROM bodies WHERE html IS NOT NULL", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, 0, "On Demand kept the body");
}

/// Owner decision 3: stripping tracking pixels is Premium, and the phone has no Premium yet. A
/// free user's body keeps its pixel (found and counted); remote images, the pixel among them,
/// stay blocked by the viewer until Load images.
#[test]
fn a_free_body_keeps_its_tracking_pixel_and_counts_it() {
    let html = "<p>Hello</p>\
        <img src=\"https://cdn.example.com/hero.jpg\" width=\"600\" height=\"300\">\
        <img src=\"https://cdn.example.com/logo.png\" width=\"120\" height=\"40\">\
        <img src=\"https://track.example.net/open/abc123.gif\" width=\"1\" height=\"1\">";
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, html))));
    let f = setup(&server);

    let body = f.body(1);
    assert_eq!(body["gone"], false, "{body}");
    assert_eq!(body["trackers"], 1, "found for everyone: {body}");
    assert_eq!(body["trackersStripped"], false, "{body}");
    assert_eq!(body["remoteImages"], 3, "the pixel is one of the images Load images would load: {body}");
    let shown = body["html"].as_str().unwrap();
    assert!(shown.contains("https://track.example.net/open/abc123.gif"), "a free body keeps its pixel: {shown}");
    assert!(!shown.contains("data-mv-tracker-blocked"), "no marker claims a tracker was blocked: {shown}");
    assert!(shown.contains("https://cdn.example.com/hero.jpg"), "remote images keep their URLs: {shown}");
    assert_eq!(body["text"], Value::Null);
    assert_eq!(f.snippet(1), "Hello");
    // From the cache: the same answer, and the stored html is the html as it came.
    assert_eq!(f.body(1), body);
}

#[test]
fn gone_message_says_gone() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, "<p>soon gone</p>"))));
    let f = setup(&server);
    server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[1], false));

    let body = f.body(1);
    assert_eq!(
        body,
        json!({
            "html": null, "text": null, "attachments": [], "remoteImages": 0, "trackers": 0, "gone": true,
            "cc": [], "code": null, "listId": null, "replyToMismatch": null, "senderAlert": null, "authenticationResults": null
        })
    );
    // Nothing was cached: once it is back under the same uid (a test-only trick), it is fetched.
    server.mutate(|s| {
        s.find_mut("INBOX").unwrap().add(html_only(1, "<p>back</p>"));
    });
    let n = server.commands().len();
    assert_eq!(f.body(1)["html"].as_str().unwrap().trim_end(), "<p>back</p>");
    assert!(server.commands().len() > n);
}

#[test]
fn unknown_folder_is_invalid() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let f = setup(&server);
    let err = f.engine.rpc("mobile.message.body", json!({ "accountId": f.account, "folder": "Nope", "uid": 1 })).unwrap_err();
    assert_eq!(err.code(), "INVALID");
}

/// Another client marks the message read mid-fetch: an unsolicited FLAGS FETCH for the same uid
/// arrives before each data reply. The body is still the real one, not an empty one.
#[test]
fn an_unsolicited_flags_fetch_does_not_empty_the_body() {
    let flags = || Action::InjectUntagged("* 1 FETCH (UID 1 FLAGS (\\Seen))".into());
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push_msg(with_big_attachment(1)))
            .fault(Trigger::with("FETCH", "(UID BODYSTRUCTURE)"), flags())
            .fault(Trigger::with("FETCH", "BODY.PEEK[1.1]"), flags())
            .fault(Trigger::with("FETCH", "BODY.PEEK[1.2]"), flags()),
    );
    let f = setup(&server);
    let body = f.body(1);
    assert_eq!(body["gone"], false, "{body}");
    assert_eq!(body["html"].as_str().unwrap().trim_end(), "<p>Hi, the report is attached.</p>");
    assert_eq!(body["text"].as_str().unwrap().trim_end(), "Hi,   the report   is attached. Grüße");
    assert_eq!(f.snippet(1), "Hi, the report is attached. Grüße");
}

/// A part whose encoding the reply does not name is an error, and nothing is cached: the next
/// open goes to the server again.
#[test]
fn an_undetermined_encoding_is_an_error_and_not_cached() {
    let server = MockImap::start(
        Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, "<p>x</p>"))).fault(
            Trigger::with("FETCH", "BODY.PEEK[1]"),
            Action::RespondRaw("* 1 FETCH (UID 1 BODY[1] {12}\r\nPHA+eDwvcD4=)\r\n{tag} OK FETCH completed\r\n".into()),
        ),
    );
    let f = setup(&server);
    for _ in 0..2 {
        let n = server.commands().len();
        let err = f.engine.rpc("mobile.message.body", json!({ "accountId": f.account, "folder": "INBOX", "uid": 1 })).unwrap_err();
        assert_eq!(err.code(), "INTERNAL", "{err}");
        assert!(server.commands().len() > n, "the second open was served from a cache");
    }
    assert_eq!(f.snippet(1), "");
}

const PIXEL_HTML: &str = "<p>Hello</p>\
    <img src=\"https://cdn.example.com/hero.jpg\" width=\"600\" height=\"300\">\
    <img src=\"https://track.example.net/open/abc123.gif\" width=\"1\" height=\"1\">";

#[test]
fn on_demand_skips_the_cache_but_counts_a_tracker_only_once() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PIXEL_HTML))));
    let f = setup(&server);
    f.engine.rpc("mobile.prefs.set", json!({ "fetchMode": "onDemand" })).unwrap();
    for _ in 0..2 {
        let before = server.commands().len();
        assert_eq!(f.body(1)["trackers"], 1);
        assert!(server.commands().len() > before);
        assert_eq!(f.db().query_row("SELECT count(*) FROM bodies", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }
    let stats = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!(stats["messages"], 1);
    assert_eq!(stats["pixels"], 1);
}

/// Premium: the pixel is replaced by its marker, named in `trackerList` (vendor and host, no URL),
/// and the remote-image count no longer includes it. The cache is untouched, so a lapse returns
/// to free behaviour on the next open.
#[test]
fn a_premium_body_strips_its_pixel_and_names_it_and_a_lapse_brings_it_back() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PIXEL_HTML))));
    let f = setup(&server).premium();

    let body = f.body(1);
    assert_eq!(body["trackers"], 1, "{body}");
    assert_eq!(body["trackersStripped"], true, "{body}");
    assert_eq!(body["trackerList"], json!([{ "vendor": "track.example.net", "domain": "track.example.net" }]), "{body}");
    assert_eq!(body["remoteImages"], 1, "{body}");
    let shown = body["html"].as_str().unwrap();
    assert!(!shown.contains("track.example.net"), "{shown}");
    assert!(shown.contains("data-mv-tracker-blocked"), "{shown}");
    assert!(shown.contains("https://cdn.example.com/hero.jpg"), "{shown}");
    // From the cache: the same answer, and no new request.
    let n = server.commands().len();
    assert_eq!(f.body(1), body);
    assert_eq!(server.commands().len(), n);

    // The period ends (the engine's clock moves past it): the same cached row answers as free.
    f.engine.set_premium_clock_for_tests(Some(now_ms() + 31 * 86_400_000));
    let free = f.body(1);
    assert_eq!(free["trackersStripped"], false, "{free}");
    assert_eq!(free["remoteImages"], 2, "{free}");
    assert_eq!(free["trackerList"], body["trackerList"]);
    assert!(free["html"].as_str().unwrap().contains("https://track.example.net/open/abc123.gif"));
    assert_eq!(server.commands().len(), n, "a lapse changes no cache");
}

/// Block tracking pixels (Settings > Privacy & security, desktop's `trackerBlockingEnabled`):
/// turned off, a Premium body keeps its pixel as a free one does; on again, it is stripped.
#[test]
fn a_premium_body_keeps_its_pixel_while_blocking_is_turned_off() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PIXEL_HTML))));
    let f = setup(&server).premium();
    f.engine.rpc("mobile.prefs.set", json!({ "trackerBlockingEnabled": false })).unwrap();
    let off = f.body(1);
    assert_eq!(off["trackersStripped"], false, "{off}");
    assert!(off["html"].as_str().unwrap().contains("https://track.example.net/open/abc123.gif"), "{off}");
    f.engine.rpc("mobile.prefs.set", json!({ "trackerBlockingEnabled": true })).unwrap();
    let on = f.body(1);
    assert_eq!(on["trackersStripped"], true, "{on}");
}

/// A row cached before the tracker list existed no longer reads: the next open fetches it again.
#[test]
fn a_row_cached_without_the_tracker_list_is_fetched_once_more() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PIXEL_HTML))));
    let f = setup(&server);
    assert_eq!(f.body(1)["trackerList"].as_array().unwrap().len(), 1);
    let old: String = f.db().query_row("SELECT parts_json FROM bodies WHERE uid = 1", [], |r| r.get(0)).unwrap();
    let mut v: Value = serde_json::from_str(&old).unwrap();
    v.as_object_mut().unwrap().remove("trackerList").expect("stored with a tracker list");
    f.db().execute("UPDATE bodies SET parts_json = ?1 WHERE uid = 1", [v.to_string()]).unwrap();
    let before = fetches(&server).len();
    let again = f.body(1);
    assert!(fetches(&server).len() > before, "an old row was trusted");
    assert_eq!(again["trackerList"].as_array().unwrap().len(), 1, "{again}");
}

// ── Link safety (`linkSafetyEnabled`, Settings > Privacy & security) ──────────────────────────

/// A link whose text shows one site and goes to another, beside an honest one.
const PHISH_HTML: &str = "<p>Sign in at <a href=\"https://evil.example.net/login\">https://bank.example.com</a> \
    or read <a href=\"https://bank.example.com/help\">the help</a></p>";

/// The page sends the UI language's reason templates; the engine has no catalogs.
fn link_texts() -> Value {
    json!({ "linkSafety.reason.textMismatch": "shows {{textDomain}}, goes to {{actualDomain}}" })
}

fn body_with_texts(f: &Fixture, uid: u32) -> Value {
    f.engine
        .rpc("mobile.message.body", json!({ "accountId": f.account, "folder": "INBOX", "uid": uid, "texts": link_texts() }))
        .unwrap()
}

fn stored_html(f: &Fixture, uid: i64) -> String {
    f.db().query_row("SELECT html FROM bodies WHERE uid = ?1", [uid], |r| r.get(0)).unwrap()
}

/// On (the default): core's link scan runs on the body the viewer frames. The disguised link is
/// marked and listed with its reason in the UI language; the honest one is not. The cache keeps
/// the html as it came, and a second open answers the same.
#[test]
fn link_safety_marks_a_disguised_link_and_lists_it() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PHISH_HTML))));
    let f = setup(&server);

    let body = body_with_texts(&f, 1);
    assert_eq!(body["maxAlertLevel"], "red", "{body}");
    let alerts = body["alerts"].as_array().expect("alerts listed");
    assert_eq!(alerts.len(), 1, "{body}");
    assert_eq!(alerts[0]["level"], "red");
    assert_eq!(alerts[0]["actualUrl"], "https://evil.example.net/login");
    assert_eq!(alerts[0]["textContent"], "https://bank.example.com");
    assert_eq!(alerts[0]["reason"], "shows bank.example.com, goes to evil.example.net");
    let html = body["html"].as_str().unwrap();
    assert!(html.contains("data-link-alert=\"red\""), "{html}");
    assert_eq!(html.matches("data-link-alert").count(), 1, "only the disguised link is marked: {html}");

    assert!(!stored_html(&f, 1).contains("data-link-alert"), "the cache keeps the html as it came");
    assert_eq!(body_with_texts(&f, 1), body, "a cached open answers the same");
}

/// Off: the body is the html as it came, byte for byte, and nothing is listed.
#[test]
fn link_safety_off_leaves_the_html_as_it_came() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PHISH_HTML))));
    let f = setup(&server);
    f.engine.rpc("mobile.prefs.set", json!({ "linkSafetyEnabled": false })).unwrap();

    let body = body_with_texts(&f, 1);
    assert_eq!(body["alerts"], json!([]), "{body}");
    assert_eq!(body["maxAlertLevel"], Value::Null, "{body}");
    assert_eq!(body["html"].as_str().unwrap(), stored_html(&f, 1));
}

/// A mail with nothing to flag keeps exactly the html it renders today (the scan's rewrite is used
/// only when a link is flagged).
#[test]
fn a_mail_without_a_flagged_link_keeps_its_html() {
    let html = "<p>Read <a href=\"https://bank.example.com/help\">the help</a> &amp; reply.</p>";
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, html))));
    let f = setup(&server);

    let body = body_with_texts(&f, 1);
    assert_eq!(body["alerts"], json!([]), "{body}");
    assert_eq!(body["maxAlertLevel"], Value::Null);
    assert_eq!(body["html"].as_str().unwrap(), stored_html(&f, 1));
}

/// Settings > Privacy > Tracking's "what this install found": every stored body with a pixel
/// counts once per message (an open twice, or a body fetched again, never adds), the vendors are
/// tallied per message, free users' pixels count (found, not blocked), and the verdicts go with
/// the account.
#[test]
fn tracking_stats_count_each_message_with_a_pixel_once() {
    let two_pixels = "<p>Hi</p>\
        <img src=\"https://track.example.net/open/a.gif\" width=\"1\" height=\"1\">\
        <img src=\"https://track.example.net/open/b.gif\" width=\"1\" height=\"1\">";
    let server = MockImap::start(
        Scenario::new().mailbox(
            Mailbox::new("INBOX")
                .push_msg(html_only(1, PIXEL_HTML))
                .push_msg(html_only(2, two_pixels))
                .push_msg(html_only(3, "<p>clean</p>")),
        ),
    );
    let f = setup(&server);
    let empty = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!((empty["messages"].clone(), empty["pixels"].clone()), (json!(0), json!(0)), "{empty}");
    assert_eq!(empty["top"], json!([]));
    assert!(empty["patterns"].as_u64().unwrap() > 0, "{empty}");

    for uid in [1, 2, 3, 1] {
        assert_eq!(f.body(uid)["gone"], false);
    }
    // A body dropped from the cache and fetched again is still one message.
    f.db().execute("DELETE FROM bodies WHERE uid = 2", []).unwrap();
    assert_eq!(f.body(2)["trackers"], 2);

    let stats = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!(stats["messages"], 2, "{stats}");
    assert_eq!(stats["pixels"], 3, "{stats}");
    assert_eq!(stats["top"], json!([["track.example.net", 2]]), "{stats}");

    f.engine.rpc("mobile.accounts.remove", json!({ "accountId": f.account })).unwrap();
    let gone = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!(gone["messages"], 0, "{gone}");
}

/// An opened body cached before the tally existed is counted once, from its stored scan; a body a
/// download fetched and nobody opened (no access stamp) is not counted until it is opened.
#[test]
fn tracking_stats_count_opened_bodies_cached_before_the_tally() {
    let server = MockImap::start(
        Scenario::new().mailbox(Mailbox::new("INBOX").push_msg(html_only(1, PIXEL_HTML)).push_msg(html_only(2, PIXEL_HTML))),
    );
    let f = setup(&server);
    assert_eq!(f.body(1)["trackers"], 1);
    assert_eq!(f.body(2)["trackers"], 1);
    // As an older build left them: the bodies, no verdict, no mark; uid 2 as a download left it.
    f.db()
        .execute_batch(
            "DELETE FROM settings WHERE key LIKE 'acct.%.trackers.%' OR key = 'engine.trackerTallyBackfilled.v1';
             UPDATE bodies SET last_access_ms = 0 WHERE uid = 2;",
        )
        .unwrap();
    let stats = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!((stats["messages"].clone(), stats["pixels"].clone()), (json!(1), json!(1)), "{stats}");
    let again = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!(again, stats);
    // Opened (from the cache): now it counts.
    assert_eq!(f.body(2)["trackers"], 1);
    let opened = f.engine.rpc("mobile.tracking.stats", json!({})).unwrap();
    assert_eq!(opened["messages"], 2, "{opened}");
}
