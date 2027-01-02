//! Background fetch (`background.rs`, plan Ruling 9): one headers-only INBOX pass per account on
//! the engine's sync worker, inside a budget, then the unseen mail above each INBOX's notify
//! watermark. The first run only sets the watermark; the watermark moves only past what a run
//! returned; notifications off means no network at all; a parked account, or a password account
//! whose last sign-in was refused, is never dialled.

use mailvault_mobile_engine::{BackgroundRun, Engine, MemorySecrets, NewMail};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// What a test run may take: far more than a pass against the local mock needs.
const BUDGET: Duration = Duration::from_secs(30);
const DAY: i64 = 86_400_000;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn msg(uid: u32, subject: &str) -> Message {
    Message::new(
        uid,
        format!(
            "From: Sender {uid} <sender{uid}@example.com>\n\
             To: user@example.com\n\
             Subject: {subject}\n\
             Date: Thu, 01 Jan 2026 12:00:00 +0000\n\
             Message-ID: <bg-{uid}@example.com>\n\
             Content-Type: text/plain; charset=UTF-8\n\
             \n\
             Body {uid}.\n"
        ),
    )
    .with_internal_ms(now_ms() - DAY)
}

fn inbox(msgs: Vec<Message>) -> Mailbox {
    let mut mb = Mailbox::new("INBOX");
    for m in msgs {
        mb.add(m);
    }
    mb
}

/// New mail arriving now.
fn deliver(server: &MockImap, subject: &str, seen: bool) {
    deliver_at(server, subject, seen, now_ms());
}

fn deliver_at(server: &MockImap, subject: &str, seen: bool, at_ms: i64) {
    server.mutate(|st| {
        let mb = st.find_mut("INBOX").unwrap();
        let uid = mb.uid_next;
        let m = msg(uid, subject).with_internal_ms(at_ms);
        mb.add(if seen { m.with_flags(&["\\Seen"]) } else { m });
    });
}

struct Fx {
    tmp: tempfile::TempDir,
    engine: Engine,
}

fn fx() -> Fx {
    std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
    let tmp = tempfile::tempdir().unwrap();
    let engine = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    // These tests watch the page's and the background run's passes alone.
    engine.set_front_downloads_for_tests(false);
    Fx { tmp, engine }
}

impl Fx {
    fn add(&self, server: &MockImap, email: &str) -> String {
        let added = self
            .engine
            .rpc(
                "mobile.accounts.add",
                json!({ "email": email, "password": "pw-bg-test", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        assert_eq!(added["ok"], true, "{added}");
        added["account"]["id"].as_str().unwrap().to_string()
    }

    fn notifications(&self, on: bool) -> Value {
        self.engine.rpc("mobile.settings.set", json!({ "notifications": if on { "on" } else { "off" } })).unwrap()
    }

    /// Background download on or off. Through `set_setting`, which stores an unknown key as given,
    /// so a test pinned to "off" reads the same on an engine that has no such setting.
    fn download(&self, on: bool) {
        self.engine.set_setting("backgroundDownload", if on { "true" } else { "false" }).unwrap();
    }

    /// How many bodies of `account`'s `folder` the cache holds.
    fn bodies(&self, account: &str, folder: &str) -> i64 {
        self.db().query_row("SELECT count(*) FROM bodies WHERE account_id = ?1 AND folder = ?2", [account, folder], |r| r.get(0)).unwrap()
    }

    fn rows_in(&self, account: &str, folder: &str) -> i64 {
        self.db().query_row("SELECT count(*) FROM messages WHERE account_id = ?1 AND folder = ?2", [account, folder], |r| r.get(0)).unwrap()
    }

    /// A run whose notifications were posted: fetched, then committed.
    fn run(&self, budget: Duration) -> Vec<NewMail> {
        let BackgroundRun { mail, commit, .. } = self.engine.background_fetch(budget).unwrap();
        if let Some(token) = commit {
            self.engine.background_commit(&token).unwrap();
        }
        mail
    }

    /// A run the platform cut short before its notifications were posted (no commit).
    fn run_uncommitted(&self, budget: Duration) -> BackgroundRun {
        self.engine.background_fetch(budget).unwrap()
    }

    fn sync(&self, account: &str) {
        assert_eq!(self.engine.rpc("mobile.sync.refresh", json!({ "accountId": account, "folder": "INBOX" })).unwrap(), json!({ "queued": true }));
    }

    /// Waits until the INBOX list holds `n` rows and a pass over it ended (the rows show before the
    /// folder counts as synced, which a baseline needs).
    fn wait_rows(&self, account: &str, n: usize) {
        let deadline = Instant::now() + BUDGET;
        loop {
            let page = self.engine.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 500 })).unwrap();
            if page["rows"].as_array().unwrap().len() >= n && page["synced"] == true {
                return;
            }
            assert!(Instant::now() < deadline, "the list never reached {n} rows: {page}");
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.tmp.path().join("mobile.db")).unwrap()
    }

    fn watermark(&self, account: &str) -> Option<i64> {
        use rusqlite::OptionalExtension;
        self.db()
            .query_row("SELECT last_uid FROM notify_state WHERE account_id = ?1 AND folder = 'INBOX'", [account], |r| r.get(0))
            .optional()
            .unwrap()
    }
}

fn subjects(mails: &[NewMail]) -> Vec<&str> {
    mails.iter().map(|m| m.subject.as_str()).collect()
}

#[test]
fn settings_default_off_with_preview_and_round_trip() {
    let f = fx();
    assert_eq!(
        f.engine.rpc("mobile.settings.get", json!({})).unwrap(),
        json!({ "notifications": "off", "notificationPreview": true, "language": null, "onboardingComplete": false, "backgroundDownload": true })
    );
    let set = f.engine.rpc("mobile.settings.set", json!({ "notifications": "on", "notificationPreview": false })).unwrap();
    assert_eq!(set, json!({ "notifications": "on", "notificationPreview": false, "language": null, "onboardingComplete": false, "backgroundDownload": true }));
    assert_eq!(f.engine.rpc("mobile.settings.get", json!({})).unwrap(), set);
    assert!(f.engine.notifications_on());
    assert!(!f.engine.notification_preview());
    // Privacy mode masks names in the app: a notification shows none either, whatever the switch.
    f.engine.rpc("mobile.settings.set", json!({ "notificationPreview": true })).unwrap();
    let privacy = |on: bool| f.engine.rpc("mobile.prefs.set", json!({ "sharedSettings": { "mailvault-privacy": { "state": { "enabled": on }, "version": 0 } } })).unwrap();
    privacy(true);
    assert!(!f.engine.notification_preview());
    privacy(false);
    assert!(f.engine.notification_preview());
    f.engine.rpc("mobile.settings.set", json!({ "notificationPreview": false })).unwrap();
    // Only the two values each.
    for bad in [json!({ "notifications": "maybe" }), json!({ "notificationPreview": "yes" }), json!({ "notifications": true })] {
        let err = f.engine.rpc("mobile.settings.set", bad.clone()).unwrap_err();
        assert_eq!(err.code(), "INVALID", "{bad}");
    }
    assert_eq!(f.engine.rpc("mobile.settings.get", json!({})).unwrap(), set, "a refused set changes nothing");
}

#[test]
fn first_run_sets_the_watermark_and_notifies_nothing() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old one"), msg(2, "old two")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);

    // Two unseen messages are already there: the first run is no flood.
    assert_eq!(subjects(&f.run(BUDGET)), Vec::<&str>::new());
    assert_eq!(f.watermark(&account), Some(2));
    // The pass did run: its headers are in the list.
    let page = f.engine.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 10 })).unwrap();
    assert_eq!(page["rows"].as_array().unwrap().len(), 2, "{page}");

    // Turned off and on again: a new baseline at what the list holds, so mail that came while
    // it was off (it arrived before the switch) is no flood.
    f.notifications(false);
    deliver_at(&server, "while off", false, now_ms() - 3 * 3_600_000);
    f.notifications(true);
    assert_eq!(f.watermark(&account), Some(2), "turning notifications on starts a new baseline at the list's newest");
    assert_eq!(subjects(&f.run(BUDGET)), Vec::<&str>::new());
    assert_eq!(f.watermark(&account), Some(3));
}

#[test]
fn new_unseen_mail_is_returned_once() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    deliver(&server, "first new", false);
    deliver(&server, "read elsewhere", true);
    deliver(&server, "second new", false);
    let got = f.run(BUDGET);
    assert_eq!(subjects(&got), vec!["first new", "second new"], "unseen only, oldest first");
    let first = &got[0];
    assert_eq!((first.account_id.as_str(), first.account_email.as_str(), first.folder.as_str(), first.uid), (account.as_str(), "u@example.test", "INBOX", 2));
    assert_eq!(first.from, "Sender 2");
    assert_eq!(f.watermark(&account), Some(4));

    // Notified once: the next run returns nothing new.
    assert!(f.run(BUDGET).is_empty());

    // Read on the phone before the run (a local override the server does not know yet): not news.
    deliver(&server, "opened on the phone", false);
    let page = f.engine.rpc("mobile.sync.refresh", json!({ "accountId": account, "folder": "INBOX" })).unwrap();
    assert_eq!(page, json!({ "queued": true }));
    let deadline = Instant::now() + BUDGET;
    loop {
        let rows = f.engine.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 10 })).unwrap();
        if rows["rows"].as_array().unwrap().iter().any(|r| r["uid"] == 5) {
            break;
        }
        assert!(Instant::now() < deadline, "the refresh never listed uid 5");
        std::thread::sleep(Duration::from_millis(50));
    }
    f.engine.rpc("mobile.actions.apply", json!({ "accountId": account, "folder": "INBOX", "uids": [5], "kind": "seen" })).unwrap();
    assert!(f.run(BUDGET).is_empty(), "a message read on the phone is no notification");
}

#[test]
fn a_run_out_of_budget_returns_in_time_and_keeps_unreturned_mail_for_next_time() {
    let slow = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "a old")])));
    let other = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "b old")])));
    let f = fx();
    let a = f.add(&slow, "a@example.test");
    let b = f.add(&other, "b@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(1), Some(1)));

    deliver(&slow, "a new", false);
    deliver(&other, "b new", false);
    // A's server stalls in the middle of its pass (a dead network halfway). A goes first this run
    // (the first account rotates from run to run), but every account checks on its own thread:
    // B's news still arrives.
    let mut stall = slow.pause_command("SEARCH");
    f.engine.set_setting("bg.rotation", "0").unwrap();
    let budget = Duration::from_millis(1500);
    let t0 = Instant::now();
    let got = f.run(budget);
    let took = t0.elapsed();
    assert!(took < budget + Duration::from_millis(500), "the run overran its budget: {took:?}");
    assert!(stall.entered(Duration::ZERO), "A's pass reached the stalled SEARCH");
    assert_eq!(subjects(&got), vec!["b new"], "B is not held back by A");
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(1), Some(2)), "the watermark moves only past returned mail");

    // The network is back: the next run returns what the cut-short one did not.
    stall.release();
    let got = f.run(BUDGET);
    assert_eq!(subjects(&got), vec!["a new"], "{:?}", subjects(&got));
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(2), Some(2)));
    assert!(f.run(BUDGET).is_empty());
}

#[test]
fn notifications_and_background_download_off_means_no_network() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    let conns = server.connection_count();
    deliver(&server, "new", false);

    // Off by default.
    let t0 = Instant::now();
    assert!(f.run(BUDGET).is_empty());
    f.notifications(false);
    assert!(f.run(BUDGET).is_empty());
    assert!(t0.elapsed() < Duration::from_secs(1), "an off run waits on nothing: {:?}", t0.elapsed());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.connection_count(), conns, "notifications off: no connection at all");
    assert_eq!(f.watermark(&account), None);
}

#[test]
fn needs_auth_accounts_are_skipped() {
    let parked = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "p old")])));
    let fine = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "f old")])));
    let f = fx();
    let p = f.add(&parked, "p@example.test");
    let ok = f.add(&fine, "f@example.test");
    f.db().execute("UPDATE accounts SET needs_auth = 1 WHERE id = ?1", [&p]).unwrap();
    f.notifications(true);
    let conns = parked.connection_count();

    assert!(f.run(BUDGET).is_empty());
    deliver(&parked, "p new", false);
    deliver(&fine, "f new", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["f new"]);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(parked.connection_count(), conns, "a parked account is never dialled");
    assert_eq!((f.watermark(&p), f.watermark(&ok)), (None, Some(2)));
}

#[test]
fn a_refused_password_is_not_tried_again_in_the_background() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    // The password was changed on the server: every LOGIN is refused.
    server.reset_scenario(
        Scenario::new()
            .mailbox(inbox(vec![msg(1, "old")]))
            .fault(Trigger::on("LOGIN"), Action::Respond("NO".into(), "[AUTHENTICATIONFAILED] Invalid credentials".into())),
    );
    assert!(f.run(BUDGET).is_empty());
    let refused = server.count_commands("LOGIN");
    assert!(refused >= 1, "the first run tried");

    // Later runs leave it alone: servers ban an address after a few failed logins.
    assert!(f.run(BUDGET).is_empty());
    assert!(f.run(BUDGET).is_empty());
    assert_eq!(server.count_commands("LOGIN"), refused, "a refused password is not tried again in the background");

    // The user's Retry signs in again (the password works again) and lifts the hold.
    server.reset_scenario(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    assert_eq!(f.engine.rpc("mobile.accounts.retrySignIn", json!({ "accountId": account })).unwrap(), json!({ "queued": true }));
    let deadline = Instant::now() + BUDGET;
    while f.engine.setting(&format!("bg.authRefused.{account}")).unwrap().is_some() {
        assert!(Instant::now() < deadline, "a good pass never lifted the hold");
        std::thread::sleep(Duration::from_millis(50));
    }
    let before = server.count_commands("LOGIN");
    assert!(f.run(BUDGET).is_empty());
    assert!(server.count_commands("LOGIN") > before, "tried again once a pass signed in");
}

#[test]
fn removing_an_account_drops_its_background_state() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    assert_eq!(f.watermark(&account), Some(1));
    f.engine.set_setting(&format!("bg.authRefused.{account}"), "1").unwrap();
    f.engine.rpc("mobile.accounts.remove", json!({ "accountId": account })).unwrap();
    assert_eq!(f.watermark(&account), None);
    assert_eq!(f.engine.setting(&format!("bg.authRefused.{account}")).unwrap(), None);
}

#[test]
fn an_uncommitted_run_returns_its_mail_again_and_a_committed_one_does_not() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    deliver(&server, "posted late", false);
    // The platform ended the task before the notifications were posted: nothing is counted.
    let cut = f.run_uncommitted(BUDGET);
    assert_eq!(subjects(&cut.mail), vec!["posted late"]);
    assert!(cut.commit.is_some());
    assert_eq!(f.watermark(&account), Some(1), "the watermark waits for the commit");
    // The next run returns it again; posted and committed, it is never returned again.
    assert_eq!(subjects(&f.run(BUDGET)), vec!["posted late"]);
    assert_eq!(f.watermark(&account), Some(2));
    assert!(f.run(BUDGET).is_empty());
    // A commit token that is spent or unknown changes nothing.
    assert!(f.engine.background_commit("bg-unknown").is_ok());
    // A run with nothing new has nothing to commit.
    assert!(f.run_uncommitted(BUDGET).commit.is_none());
}

#[test]
fn a_message_that_comes_back_under_a_new_uid_is_not_notified_again() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    deliver(&server, "only once", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["only once"]);

    // The server hands the same message (same Message-ID) back under a new uid, as a missed
    // Graph page or a renumbering does: it is above the watermark, and still not news.
    server.mutate(|st| {
        let mb = st.find_mut("INBOX").unwrap();
        let raw = mb.by_uid(2).unwrap().raw.clone();
        mb.expunge(&[2], true);
        let uid = mb.uid_next;
        mb.add(mock_imap::state::Message::new(uid, raw).with_internal_ms(now_ms()));
    });
    assert!(f.run(BUDGET).is_empty(), "notified twice");
    assert_eq!(f.watermark(&account), Some(3));
}

#[test]
fn a_new_uidvalidity_takes_a_new_baseline_and_notifies_no_old_mail() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old one"), msg(2, "old two")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    // The server renumbers the folder: new UIDVALIDITY, the same unread mail above the old mark.
    server.mutate(|st| {
        let mb = st.find_mut("INBOX").unwrap();
        mb.uid_validity += 1;
        let old: Vec<Vec<u8>> = mb.messages.iter().map(|m| m.raw.clone()).collect();
        mb.expunge(&[1, 2], false);
        mb.uid_next = 50;
        for raw in old {
            let uid = mb.uid_next;
            mb.add(mock_imap::state::Message::new(uid, raw).with_internal_ms(now_ms() - DAY));
        }
    });
    assert!(f.run(BUDGET).is_empty(), "old mail renumbered is no news");
    assert_eq!(f.watermark(&account), Some(51));
    deliver(&server, "really new", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["really new"]);
}

#[test]
fn mail_listed_while_the_app_was_in_front_is_not_notified_after_it_leaves() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    // The app comes to the front on the account, lists the new mail, and goes away unread.
    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "accountId": account })).unwrap();
    deliver(&server, "seen in the list", false);
    f.sync(&account);
    f.wait_rows(&account, 2);
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    assert_eq!(f.watermark(&account), Some(2), "leaving the app moves the watermark past what it showed");
    assert!(f.run(BUDGET).is_empty(), "no notification for mail the user saw in the list");

    // Mail that came after the app left is news.
    deliver(&server, "after leaving", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["after leaving"]);
}

#[test]
fn mail_between_turning_notifications_on_and_the_first_run_is_notified() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    // The app has listed the INBOX before the switch.
    f.sync(&account);
    f.wait_rows(&account, 1);
    f.notifications(true);
    assert_eq!(f.watermark(&account), Some(1), "the baseline is taken when notifications are turned on");
    deliver(&server, "right after the switch", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["right after the switch"], "not folded into a later baseline");
}

#[test]
fn turning_notifications_on_through_set_setting_takes_the_same_baseline() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.sync(&account);
    f.wait_rows(&account, 1);
    f.engine.set_setting("notifications", "on").unwrap();
    assert!(f.engine.notifications_on());
    assert_eq!(f.watermark(&account), Some(1), "set_setting goes through the settings path");
    // A value the setting does not take is refused there too.
    assert!(f.engine.set_setting("notifications", "maybe").is_err());
    assert!(f.engine.set_setting("notificationPreview", "sometimes").is_err());
}

#[test]
fn one_slow_account_does_not_starve_the_next_one() {
    let slow = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "a old")])));
    let other = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "b old")])));
    let f = fx();
    let a = f.add(&slow, "a@example.test");
    let b = f.add(&other, "b@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(1), Some(1)));

    deliver(&slow, "a new", false);
    deliver(&other, "b new", false);
    // A's server answers, but slowly. A goes first, yet every account checks on its own thread:
    // B never waits for A, and A has the whole budget, not a share of it.
    slow.reset_scenario(
        Scenario::new()
            .mailbox(inbox(vec![msg(1, "a old"), msg(2, "a new").with_internal_ms(now_ms())]))
            .fault(Trigger::on("SEARCH"), Action::Delay(Duration::from_millis(4000))),
    );
    f.engine.set_setting("bg.rotation", "0").unwrap();
    let budget = Duration::from_millis(6000);
    let t0 = Instant::now();
    let got = f.run(budget);
    assert!(t0.elapsed() < budget + Duration::from_millis(700), "the run overran: {:?}", t0.elapsed());
    let mut got = subjects(&got);
    got.sort();
    assert_eq!(got, vec!["a new", "b new"], "B is not starved by A, and slow A still makes it");
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(2), Some(2)));
    slow.reset_scenario(Scenario::new().mailbox(inbox(vec![msg(1, "a old"), msg(2, "a new").with_internal_ms(now_ms())])));
    assert!(f.run(BUDGET).is_empty());
}

/// A burst bigger than one write chunk whose pass is cut after the first chunk (the run's budget
/// ran out in the middle): the next runs fetch the rest from where the cut pass stopped, oldest
/// first, and every message is notified exactly once.
#[test]
fn a_burst_cut_after_one_chunk_is_fetched_and_notified_in_full_over_the_next_runs() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    for i in 0..450 {
        deliver(&server, &format!("burst {i}"), false);
    }
    let rows = || -> i64 { f.db().query_row("SELECT count(*) FROM messages WHERE account_id = ?1 AND folder = 'INBOX'", [&account], |r| r.get(0)).unwrap() };
    // The second header chunk stalls past the run's budget.
    let mut stall = server.pause_command_nth("FETCH", 2);
    let got = f.run(Duration::from_millis(2500));
    assert!(stall.entered(Duration::ZERO), "the pass reached its second chunk");
    assert!(got.is_empty(), "a cut pass posts nothing: {:?}", subjects(&got));
    assert_eq!(rows(), 201, "one chunk landed before the cut");
    stall.release();

    let mut seen: Vec<String> = Vec::new();
    for _ in 0..4 {
        let got = f.run(BUDGET);
        if got.is_empty() && rows() == 451 {
            break;
        }
        seen.extend(got.into_iter().map(|m| m.subject));
    }
    assert_eq!(rows(), 451, "every message of the burst was fetched");
    let distinct: std::collections::HashSet<&String> = seen.iter().collect();
    assert_eq!(distinct.len(), seen.len(), "a message was notified twice");
    assert_eq!(seen.len(), 450, "every message of the burst was notified");
    assert!(f.run(BUDGET).is_empty());
}

// ── Background download (mail there offline when the app opens) ────────────

/// The uids whose body part the server was asked for (`UID FETCH n (... BODY.PEEK[1...])`), in order.
fn body_fetches(server: &MockImap) -> Vec<u32> {
    server
        .commands()
        .iter()
        .map(|c| c.to_uppercase())
        .filter(|c| c.contains("BODY.PEEK[1"))
        .filter_map(|c| c.split("FETCH ").nth(1).and_then(|r| r.split_whitespace().next()).and_then(|u| u.parse().ok()))
        .collect()
}

#[test]
fn background_download_is_a_setting_on_by_default() {
    let f = fx();
    assert_eq!(f.engine.rpc("mobile.settings.get", json!({})).unwrap()["backgroundDownload"], true);
    let set = f.engine.rpc("mobile.settings.set", json!({ "backgroundDownload": false })).unwrap();
    assert_eq!(set["backgroundDownload"], false);
    assert_eq!(f.engine.rpc("mobile.settings.get", json!({})).unwrap()["backgroundDownload"], false);
    assert_eq!(f.engine.rpc("mobile.settings.set", json!({ "backgroundDownload": "yes" })).unwrap_err().code(), "INVALID");
    // `set_setting` goes through the same checks.
    assert!(f.engine.set_setting("backgroundDownload", "sometimes").is_err());
    f.download(true);
    assert_eq!(f.engine.rpc("mobile.settings.get", json!({})).unwrap()["backgroundDownload"], true);
}

/// Notifications off (the default), background download on (the default): a run fetches the new
/// INBOX mail's headers and bodies, so the message opens with no network once the app is back.
#[test]
fn a_background_run_downloads_new_inbox_bodies_for_offline_reading() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    assert!(!f.engine.notifications_on());
    assert!(f.run(BUDGET).is_empty(), "notifications off: nothing to post");
    deliver(&server, "first new", false);
    deliver(&server, "second new", false);

    let run = f.engine.background_fetch(BUDGET).unwrap();
    assert!(run.mail.is_empty() && run.commit.is_none(), "notifications off: nothing to post: {run:?}");
    assert_eq!(f.rows_in(&account, "INBOX"), 3, "the new headers are in the list");
    assert_eq!(f.bodies(&account, "INBOX"), 3, "every recent INBOX body is cached");
    assert_eq!(f.watermark(&account), None, "notifications off: no notify state is taken");

    // The network is gone: the bodies open from the cache.
    let conns = server.connection_count();
    let fetches = server.count_commands("FETCH");
    for uid in [2u32, 3] {
        let body = f.engine.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": uid })).unwrap();
        assert!(body["text"].as_str().unwrap_or("").contains(&format!("Body {uid}.")), "{body}");
    }
    assert_eq!((server.connection_count(), server.count_commands("FETCH")), (conns, fetches), "served with no network");
    // Read with BODY.PEEK: the server copy is still unread.
    let st = server.state();
    let mb = st.mailboxes.iter().find(|m| m.name == "INBOX").unwrap();
    assert!(mb.messages.iter().all(|m| !m.flags.iter().any(|fl| fl == "\\Seen")), "a download marked mail read");

    // Nothing new: a later run fetches no body again.
    let before = body_fetches(&server).len();
    f.run(BUDGET);
    assert_eq!(body_fetches(&server).len(), before, "a cached body is not fetched again");
}

/// A run whose download is cut by its budget keeps the bodies it got, still returns the new mail
/// to notify, and the next run downloads the rest without fetching any body twice.
#[test]
fn a_download_cut_by_the_budget_keeps_its_bodies_and_the_next_run_goes_on() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    assert_eq!(f.bodies(&account, "INBOX"), 1);
    for i in 0..5 {
        deliver(&server, &format!("new {i}"), false);
    }
    // The third body the server is asked for stalls well past the run's budget.
    server.reset_scenario(Scenario {
        state: server.state(),
        ..Scenario::new().fault(Trigger::nth_with("FETCH", "BODY.PEEK[1", 3), Action::Delay(Duration::from_millis(4000)))
    });
    let budget = Duration::from_millis(2000);
    let t0 = Instant::now();
    let got = f.run(budget);
    assert!(t0.elapsed() < budget + Duration::from_millis(700), "the run overran: {:?}", t0.elapsed());
    assert_eq!(subjects(&got), vec!["new 0", "new 1", "new 2", "new 3", "new 4"], "a cut download still notifies");
    let cut = f.bodies(&account, "INBOX");
    assert!((3..6).contains(&cut), "the bodies fetched before the cut are kept: {cut}");

    // The stalled answer comes; the next run downloads what is left.
    std::thread::sleep(Duration::from_millis(4300).saturating_sub(t0.elapsed()));
    assert!(f.run(BUDGET).is_empty(), "notified once");
    assert_eq!(f.bodies(&account, "INBOX"), 6, "the next run goes on");
    let asked = body_fetches(&server);
    let distinct: std::collections::HashSet<&u32> = asked.iter().collect();
    assert_eq!(distinct.len(), asked.len(), "a body was fetched twice: {asked:?}");
    assert_eq!(asked.len(), 5, "{asked:?}");
}

/// Every folder the list has synced gets its new headers in a background run, not only INBOX.
#[test]
fn a_background_run_brings_new_headers_to_every_synced_folder() {
    let mut archive = Mailbox::new("Archive");
    archive.add(msg(1, "archived"));
    let server = MockImap::start(Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), archive]));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    assert!(f.run(BUDGET).is_empty());
    // The user opened Archive once: it is a synced folder.
    assert_eq!(f.engine.rpc("mobile.sync.refresh", json!({ "accountId": account, "folder": "Archive" })).unwrap(), json!({ "queued": true }));
    let deadline = Instant::now() + BUDGET;
    while f.rows_in(&account, "Archive") < 1 {
        assert!(Instant::now() < deadline, "Archive never synced");
        std::thread::sleep(Duration::from_millis(30));
    }
    server.mutate(|st| {
        let mb = st.find_mut("Archive").unwrap();
        let uid = mb.uid_next;
        mb.add(msg(uid, "filed by a rule").with_internal_ms(now_ms()));
    });
    f.run(BUDGET);
    assert_eq!(f.rows_in(&account, "Archive"), 2, "Archive's new header came in the background");
}

/// While the app is in front a run downloads nothing, so the page's own passes never wait behind
/// it on the sync worker; once the app leaves, the next run does.
#[test]
fn a_background_download_does_not_run_while_the_app_is_in_front() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "accountId": account })).unwrap();
    f.sync(&account);
    f.wait_rows(&account, 1);
    f.run(BUDGET);
    assert_eq!(f.bodies(&account, "INBOX"), 0, "no body downloaded while the app is in front");
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    f.run(BUDGET);
    assert_eq!(f.bodies(&account, "INBOX"), 1, "downloaded once the app left the front");
}

/// The app comes to the front while a download is still queued behind another pass: the download
/// never signs in, so the page's own passes do not wait behind its connect and LOGIN.
#[test]
fn a_queued_download_does_not_sign_in_once_the_app_is_in_front() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.run(BUDGET);
    // A page pass holds the sync worker: it stalls at its folder list.
    let mut stall = server.pause_command("LIST");
    assert_eq!(f.engine.rpc("mobile.sync.refresh", json!({ "accountId": account })).unwrap(), json!({ "queued": true }));
    assert!(stall.entered(BUDGET), "the page pass reached its LIST");
    let logins = server.count_commands("LOGIN");
    std::thread::scope(|s| {
        let run = s.spawn(|| f.engine.background_fetch(Duration::from_secs(5)).unwrap());
        // The run's download is queued behind the stalled pass; then the app comes to the front.
        std::thread::sleep(Duration::from_millis(300));
        f.engine.rpc("mobile.app.state", json!({ "foreground": true })).unwrap();
        stall.release();
        run.join().unwrap();
    });
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.count_commands("LOGIN"), logins, "the queued download signed in with the app in front");
}

// ── Scheduled send (plan 4 Task 8, Ruling 13) ───────────────────────────────

const MIN: i64 = 60_000;

impl Fx {
    /// A send held back until `at_ms`; its outbox row id.
    fn schedule(&self, account: &str, subject: &str, at_ms: i64) -> String {
        let r = self
            .engine
            .rpc(
                "mobile.compose.send",
                json!({ "accountId": account, "to": "rcpt@example.test", "cc": "", "bcc": "", "subject": subject, "text": "Later", "attachments": [], "sendAtMs": at_ms }),
            )
            .unwrap();
        assert_eq!(r["state"], "queued", "{r}");
        r["id"].as_str().unwrap().to_string()
    }

    /// A send for now; its outbox row id.
    fn send(&self, account: &str, subject: &str) -> String {
        self.schedule(account, subject, 0)
    }

    fn wait(&self, budget: Duration, what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + budget;
        while !done() {
            assert!(Instant::now() < deadline, "never: {what}");
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    fn wait_state(&self, id: &str, state: &str, budget: Duration) {
        self.wait(budget, state, || self.outbox_state(id).as_deref() == Some(state));
    }

    /// Moves row `id`'s time to `at_ms` behind the engine's back (the worker is not woken). The round
    /// that queueing the row woke ends first: on a busy machine it read the moved time and sent.
    fn move_time(&self, id: &str, at_ms: i64) {
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(self.db().execute("UPDATE outbox SET not_before_ms = ?2, scheduled_ms = ?2 WHERE id = ?1", rusqlite::params![id, at_ms]).unwrap(), 1);
    }

    fn outbox_state(&self, id: &str) -> Option<String> {
        use rusqlite::OptionalExtension;
        self.db().query_row("SELECT state FROM outbox WHERE id = ?1", [id], |r| r.get(0)).optional().unwrap()
    }
}

#[test]
fn background_run_sends_due_rows_even_with_notifications_off() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    assert!(!f.engine.notifications_on());
    // Scheduled for later: the engine's worker sleeps until then. The time came while the app was
    // away (the phone was asleep): moved into the past without waking anything.
    let id = f.schedule(&account, "Scheduled", now_ms() + 4 * MIN);
    f.move_time(&id, now_ms() - 1_000);
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.sent_messages().is_empty());
    // Background download off too: only the send needs the network.
    f.download(false);

    let run = f.engine.background_fetch(BUDGET).unwrap();
    assert!(run.mail.is_empty() && run.commit.is_none(), "{run:?}");
    assert_eq!(server.sent_messages().len(), 1, "the due row went out inside the run");
    assert_eq!(f.outbox_state(&id).as_deref(), Some("sent"));
    assert_eq!(f.watermark(&account), None, "notifications off: no INBOX pass");

    // Nothing due: the run makes no connection and returns at once.
    let conns = server.connection_count();
    let t0 = Instant::now();
    assert_eq!(f.engine.background_fetch(BUDGET).unwrap(), BackgroundRun::default());
    assert!(t0.elapsed() < Duration::from_secs(1), "{:?}", t0.elapsed());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.connection_count(), conns);
    // A row not due yet is left for its time.
    let later = f.schedule(&account, "Later", now_ms() + 4 * MIN);
    f.engine.background_fetch(BUDGET).unwrap();
    assert_eq!(f.outbox_state(&later).as_deref(), Some("queued"));
    assert_eq!(server.sent_messages().len(), 1);
}

/// Opening the app sends a message whose time passed while the phone slept (the worker's clock stood still).
#[test]
fn an_overdue_scheduled_message_goes_when_the_app_comes_back() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    let id = f.schedule(&account, "Overdue", now_ms() + 4 * MIN);
    f.move_time(&id, now_ms() - 60 * MIN);
    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "accountId": account })).unwrap();
    f.wait_state(&id, "sent", Duration::from_secs(10));
}

/// The network is back: a message that waits out a long backoff goes at once.
#[test]
fn a_message_that_failed_offline_goes_when_the_network_returns() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    f.engine.set_outbox_backoff(Duration::from_millis(100), Duration::from_secs(120));
    let account = f.add(&server, "u@example.test");
    f.db().execute("UPDATE accounts SET smtp_port = 1", []).unwrap();
    let id = f.send(&account, "Offline");
    // 0.1 s doubling: after the eighth failure the next attempt is more than 10 s away.
    f.wait(BUDGET, "eight failures", || f.db().query_row("SELECT attempts FROM outbox WHERE id = ?1", [&id], |r| r.get::<_, i64>(0)).unwrap() >= 8);
    f.db().execute("UPDATE accounts SET smtp_port = ?1", [server.smtp_port()]).unwrap();
    std::thread::sleep(Duration::from_secs(1));
    f.engine.set_network(false, false);
    f.wait_state(&id, "sent", Duration::from_secs(4));
}

/// The port of a server that says nothing and hangs up after three seconds, each time.
fn slow_smtp() -> u16 {
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = silent.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in silent.incoming() {
            std::thread::sleep(Duration::from_secs(3));
            drop(conn);
        }
    });
    port
}

/// The run on leaving the front lasts as long as a send on the wire: iOS suspends the app when it ends.
#[test]
fn a_run_waits_for_the_send_in_flight() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.db().execute("UPDATE accounts SET smtp_port = ?1", [slow_smtp()]).unwrap();
    let id = f.send(&account, "Slow");
    f.wait_state(&id, "sending", BUDGET);
    f.engine.background_fetch(Duration::from_secs(15)).unwrap();
    assert_ne!(f.outbox_state(&id).as_deref(), Some("sending"), "the run ended with the send on the wire");
}

/// The user came back, sent a message and left again while the run of the first leave still goes.
#[test]
fn a_message_sent_during_a_run_is_waited_for() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    let port = slow_smtp();
    let to_port = |port: u16| f.db().execute("UPDATE accounts SET smtp_port = ?1", [port]).unwrap();
    let slow = || {
        to_port(port);
        let id = f.send(&account, "Slow");
        f.wait_state(&id, "sending", BUDGET);
        id
    };
    let first = slow();
    std::thread::scope(|s| {
        let run = s.spawn(|| f.engine.background_fetch(Duration::from_secs(20)).unwrap());
        std::thread::sleep(Duration::from_millis(500));
        // The second leave's own run.
        f.engine.background_fetch(Duration::from_secs(20)).unwrap();
        assert_ne!(f.outbox_state(&first).as_deref(), Some("sending"), "the second run ended with a send on the wire");
        run.join().unwrap();
    });
    let second = slow();
    std::thread::scope(|s| {
        let run = s.spawn(|| f.engine.background_fetch(Duration::from_secs(20)).unwrap());
        std::thread::sleep(Duration::from_millis(500));
        let other = f.add(&server, "v@example.test");
        let late = f.send(&other, "Sent during the run");
        run.join().unwrap();
        assert_ne!(f.outbox_state(&second).as_deref(), Some("sending"));
        assert_eq!(f.outbox_state(&late).as_deref(), Some("sent"), "the run ended before the later message was out");
    });
}

/// Send Delay, then home: the message falls due inside the run and goes out in it.
#[test]
fn a_run_sends_what_falls_due_inside_its_budget() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    let id = f.schedule(&account, "Delayed", now_ms() + 2_000);
    f.engine.background_fetch(Duration::from_secs(15)).unwrap();
    assert_eq!(f.outbox_state(&id).as_deref(), Some("sent"));
}

#[test]
fn wants_background_follows_scheduled_rows() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![])));
    let f = fx();
    assert!(!f.engine.wants_background(), "an install with no account asks for no background runs");
    let account = f.add(&server, "u@example.test");
    assert!(f.engine.wants_background(), "an account downloads its mail in the background by default");
    f.download(false);
    assert!(!f.engine.wants_background(), "background download off and nothing else: no runs");
    f.notifications(true);
    assert!(f.engine.wants_background());
    f.notifications(false);
    assert!(!f.engine.wants_background());

    // A scheduled row asks for runs until it is gone (Cancel).
    let a = f.schedule(&account, "Cancelled", now_ms() + 4 * MIN);
    assert!(f.engine.wants_background());
    f.engine.rpc("mobile.outbox.discard", json!({ "id": a })).unwrap();
    assert!(!f.engine.wants_background());

    // Send now: no longer scheduled.
    let b = f.schedule(&account, "Now", now_ms() + 4 * MIN);
    assert!(f.engine.wants_background());
    f.engine.rpc("mobile.outbox.retry", json!({ "id": b })).unwrap();
    assert!(!f.engine.wants_background());

    // A scheduled row whose time passed unsent (the phone was offline) still asks.
    let c = f.schedule(&account, "Overdue", now_ms() + 4 * MIN);
    f.move_time(&c, now_ms() - MIN);
    assert!(f.engine.wants_background());
    f.notifications(true);
    f.engine.rpc("mobile.outbox.discard", json!({ "id": c })).unwrap();
    assert!(f.engine.wants_background(), "notifications on still asks");
}

// ── All Inboxes, a download cut by the app, one run at a time ──────────────

impl Fx {
    /// Waits until `account`'s INBOX holds `n` rows (counted in the table: a page stops at 200).
    fn wait_count(&self, account: &str, n: i64) {
        let deadline = Instant::now() + BUDGET;
        while self.rows_in(account, "INBOX") < n {
            assert!(Instant::now() < deadline, "INBOX never reached {n} rows: {}", self.rows_in(account, "INBOX"));
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    /// Waits until `account`'s INBOX has a completed full pass (`synced_ms` set).
    fn wait_synced(&self, account: &str) {
        let deadline = Instant::now() + BUDGET;
        loop {
            let synced: Option<i64> = self
                .db()
                .query_row("SELECT synced_ms FROM folders WHERE account_id = ?1 AND path = 'INBOX'", [account], |r| r.get(0))
                .unwrap_or(None);
            if synced.is_some() {
                return;
            }
            assert!(Instant::now() < deadline, "INBOX never completed a pass");
            std::thread::sleep(Duration::from_millis(30));
        }
    }
}

/// All Inboxes lists every account's inbox: leaving the app moves the watermark of every account
/// it showed, not only the one in front, and so does the shell's own resume and suspend after it.
#[test]
fn all_inboxes_mail_seen_in_front_is_not_notified_for_any_account() {
    let sa = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "a old")])));
    let sb = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "b old")])));
    let f = fx();
    let a = f.add(&sa, "a@example.test");
    let b = f.add(&sb, "b@example.test");
    f.download(false);
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "accountId": a, "shownAccountIds": [a, b] })).unwrap();
    deliver(&sa, "a listed", false);
    deliver(&sb, "b listed", false);
    f.sync(&a);
    f.sync(&b);
    f.wait_rows(&a, 2);
    f.wait_rows(&b, 2);
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    assert_eq!((f.watermark(&a), f.watermark(&b)), (Some(2), Some(2)), "both inboxes were on screen");
    let got = f.run(BUDGET);
    assert!(got.is_empty(), "mail listed in All Inboxes was notified: {:?}", subjects(&got));

    // The shell's OS resume names no account: the whole spanning view comes back, and the next
    // suspend marks every inbox it showed again.
    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "resumed": true, "seq": 1 })).unwrap();
    deliver(&sb, "b after resume", false);
    f.sync(&b);
    f.wait_rows(&b, 3);
    f.engine.rpc("mobile.app.state", json!({ "foreground": false, "seq": 2 })).unwrap();
    let got = f.run(BUDGET);
    assert!(got.is_empty(), "mail listed after the shell's resume was notified: {:?}", subjects(&got));
}

/// The app comes to the front while a download fetches a burst of headers: the pass stops after
/// the chunk in flight, the run returns, and the page's own refresh brings the rest.
#[test]
fn a_download_in_flight_stops_at_its_next_chunk_when_the_app_comes_to_the_front() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.sync(&account);
    f.wait_synced(&account);
    for i in 0..450 {
        deliver(&server, &format!("burst {i}"), false);
    }
    let mut stall = server.pause_command_nth("FETCH", 2);
    let (entered, at_stall) = std::thread::scope(|s| {
        let run = s.spawn(|| f.engine.background_fetch(BUDGET).unwrap());
        let entered = stall.entered(BUDGET);
        let at_stall = f.rows_in(&account, "INBOX");
        f.engine.rpc("mobile.app.state", json!({ "foreground": true })).unwrap();
        stall.release();
        run.join().unwrap();
        (entered, at_stall)
    });
    assert!(entered, "the download reached its second FETCH");
    assert_eq!(f.rows_in(&account, "INBOX"), at_stall + 200, "the download went on past the chunk in flight");
    assert_eq!(f.bodies(&account, "INBOX"), 0, "no body fetched with the app in front");
    // The page's own refresh runs and brings the rest.
    f.sync(&account);
    f.wait_count(&account, 451);
}

/// The same for a download that runs INBOX's full pass (INBOX never synced).
#[test]
fn a_download_full_pass_stops_at_its_next_chunk_when_the_app_comes_to_the_front() {
    let server = MockImap::start(Scenario::new().mailbox(inbox((1..=450).map(|u| msg(u, &format!("m {u}"))).collect())));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    let mut stall = server.pause_command_nth("FETCH", 2);
    let (entered, at_stall) = std::thread::scope(|s| {
        let run = s.spawn(|| f.engine.background_fetch(BUDGET).unwrap());
        let entered = stall.entered(BUDGET);
        let at_stall = f.rows_in(&account, "INBOX");
        f.engine.rpc("mobile.app.state", json!({ "foreground": true })).unwrap();
        stall.release();
        run.join().unwrap();
        (entered, at_stall)
    });
    assert!(entered, "the download reached its second FETCH");
    let rows = f.rows_in(&account, "INBOX");
    assert!(rows <= at_stall + 200 && rows < 450, "the full pass went on past the chunk in flight: {at_stall} -> {rows}");
    assert_eq!(f.bodies(&account, "INBOX"), 0);
    f.sync(&account);
    f.wait_count(&account, 450);
}

/// Two runs at once (the leave-front run and an OS task, or Android's two workers): the second
/// returns at once with nothing, and neither clears the first's stop nor moves the rotation again.
#[test]
fn a_second_run_while_one_is_running_returns_at_once() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let _account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    let turn = || f.engine.setting("bg.rotation").unwrap();
    let before = turn();
    deliver(&server, "new", false);
    let mut stall = server.pause_command("LOGIN");
    let (entered, second, took, during, first) = std::thread::scope(|s| {
        let first = s.spawn(|| f.engine.background_fetch(BUDGET).unwrap());
        let entered = stall.entered(BUDGET);
        let t0 = Instant::now();
        let second = f.engine.background_fetch(Duration::from_secs(3)).unwrap();
        let took = t0.elapsed();
        let during = turn();
        stall.release();
        (entered, second, took, during, first.join().unwrap())
    });
    assert!(entered, "the first run signed in");
    assert_eq!(second, BackgroundRun::default(), "the overlapping run did work");
    assert!(took < Duration::from_millis(500), "the overlapping run waited: {took:?}");
    let n = |v: Option<String>| v.and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    assert_eq!(n(during), n(before) + 1, "the overlapping run moved the rotation");
    assert_eq!(subjects(&first.mail), vec!["new"]);
    if let Some(t) = first.commit {
        f.engine.background_commit(&t).unwrap();
    }
}

/// An account whose own notifications are off (`acct.<id>.notify`, from a desktop import or
/// Settings) is left out of what a run posts, while its watermark still moves: turned back on,
/// it announces only mail that arrives after that, never the backlog.
#[test]
fn an_account_with_its_notifications_off_posts_nothing_and_announces_no_backlog_when_back_on() {
    let a_server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "a old")])));
    let b_server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "b old")])));
    let f = fx();
    let a = f.add(&a_server, "a@example.test");
    let b = f.add(&b_server, "b@example.test");
    f.notifications(true);
    let notify = |on: bool| {
        f.engine.rpc("mobile.accountSettings.set", json!({ "accountId": b, "values": { "notify": on } })).unwrap();
    };
    notify(false);
    assert!(f.run(BUDGET).is_empty());

    deliver(&a_server, "for a", false);
    deliver(&b_server, "for b, quiet", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["for a"]);
    assert_eq!(f.watermark(&b), Some(2), "the quiet account's watermark moves all the same");
    assert_eq!(f.watermark(&a), Some(2));

    notify(true);
    deliver(&b_server, "for b, heard", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["for b, heard"], "no backlog once back on");
}

// ── The notification policy (core `notify_policy::decide`, as desktop applies it) ──────────

/// New unseen mail from `from` arriving now in `folder`.
fn deliver_in(server: &MockImap, folder: &str, from: &str, subject: &str) {
    server.mutate(|st| {
        let mb = st.find_mut(folder).unwrap();
        let uid = mb.uid_next;
        mb.add(
            Message::new(
                uid,
                format!(
                    "From: Someone <{from}>\nTo: user@example.com\nSubject: {subject}\n\
                     Date: Thu, 01 Jan 2026 12:00:00 +0000\nMessage-ID: <bg-{folder}-{uid}@example.com>\n\
                     Content-Type: text/plain; charset=UTF-8\n\nBody.\n"
                ),
            )
            .with_internal_ms(now_ms()),
        );
    });
}

/// `HH:MM` of `minutes` past local midnight (wrapping round the day).
fn hhmm(minutes: i64) -> String {
    let m = minutes.rem_euclid(24 * 60);
    format!("{:02}:{:02}", m / 60, m % 60)
}

/// A quiet-hours window round local now (`inside`), or one that is hours away from now.
fn quiet_hours(inside: bool) -> Value {
    let now = mailvault_core::notify_policy::local_minutes_now() as i64;
    let (start, end) = if inside { (now - 180, now + 180) } else { (now + 180, now + 360) };
    json!({ "enabled": true, "start": hhmm(start), "end": hhmm(end) })
}

impl Fx {
    fn account_settings(&self, account: &str, values: Value) {
        self.engine.rpc("mobile.accountSettings.set", json!({ "accountId": account, "values": values })).unwrap();
    }

    fn important(&self, list: Value) {
        self.engine.rpc("mobile.prefs.set", json!({ "importantSenders": list })).unwrap();
    }

    fn watermark_of(&self, account: &str, folder: &str) -> Option<i64> {
        use rusqlite::OptionalExtension;
        self.db()
            .query_row("SELECT last_uid FROM notify_state WHERE account_id = ?1 AND folder = ?2", [account, folder], |r| r.get(0))
            .optional()
            .unwrap()
    }
}

fn work() -> Mailbox {
    let mut mb = Mailbox::new("Work");
    mb.add(msg(1, "work old"));
    mb
}

/// Quiet hours: nothing posts inside the window, the pass still runs (the list has the mail) and
/// the watermark moves, so the end of the window brings no backlog; outside it, mail notifies.
#[test]
fn quiet_hours_hold_notifications_inside_the_window_and_leave_no_backlog() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    f.account_settings(&account, json!({ "quietHours": quiet_hours(true) }));
    deliver(&server, "at night", false);
    assert!(f.run(BUDGET).is_empty(), "inside quiet hours nothing is posted");
    assert_eq!(f.rows_in(&account, "INBOX"), 2, "the run still synced");
    assert_eq!(f.watermark(&account), Some(2), "the watermark moves past held mail");

    f.account_settings(&account, json!({ "quietHours": quiet_hours(false) }));
    deliver(&server, "in the morning", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["in the morning"], "outside the window, and no backlog");

    // Turned off, the window holds nothing.
    let mut off = quiet_hours(true);
    off["enabled"] = json!(false);
    f.account_settings(&account, json!({ "quietHours": off }));
    deliver(&server, "quiet hours off", false);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["quiet hours off"]);
}

/// Notify folders: a run notifies new mail of the account's watched folders (INBOX by default)
/// and of no other; a watched folder other than INBOX gets its own quick pass in the run (its first
/// run only takes its baseline: no full pass of it in a background run).
#[test]
fn a_run_notifies_the_watched_folders_only() {
    let server = MockImap::start(Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    // Default: INBOX only.
    deliver_in(&server, "Work", "a@example.org", "work, unwatched");
    deliver_in(&server, "INBOX", "a@example.org", "inbox, watched");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["inbox, watched"]);

    // Work only: its first run takes its baseline (no flood of what it holds).
    f.account_settings(&account, json!({ "notifyFolders": ["Work"] }));
    assert!(f.run(BUDGET).is_empty(), "the first run of a newly watched folder is its baseline");
    deliver_in(&server, "Work", "a@example.org", "work, watched");
    deliver_in(&server, "INBOX", "a@example.org", "inbox, unwatched");
    let got = f.run(BUDGET);
    assert_eq!(subjects(&got), vec!["work, watched"]);
    assert_eq!((got[0].account_id.as_str(), got[0].folder.as_str()), (account.as_str(), "Work"));
    assert_eq!(f.rows_in(&account, "Work"), 1, "the run read Work itself (no background download), only what came after its baseline");
    assert_eq!(f.watermark(&account), Some(3), "INBOX's watermark moves past unwatched mail");
    assert!(f.run(BUDGET).is_empty(), "notified once");
}

/// A watched folder never synced (desktop's `notifyFolders`, imported) never costs INBOX its
/// notifications: the run takes the folder's baseline cheaply, with no full pass of it inside the
/// run, so a server slow to list that folder's window holds nothing up. Mail that reaches the folder
/// after its baseline notifies on a later run.
#[test]
fn a_never_synced_watched_folder_never_costs_inbox_its_notifications() {
    let scenario = || Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]);
    let server = MockImap::start(scenario());
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());

    f.account_settings(&account, json!({ "notifyFolders": ["INBOX", "Work"] }));
    // A full pass lists the folder's window (`UID SEARCH SINCE`): here that outlasts the run.
    server.reset_scenario(scenario().fault(Trigger::OnCommandWith("SEARCH".into(), "SINCE".into()), Action::Delay(Duration::from_secs(8))));
    deliver_in(&server, "INBOX", "a@example.org", "inbox news");
    let got = f.run(Duration::from_secs(4));
    assert_eq!(subjects(&got), vec!["inbox news"]);
    assert_eq!(f.rows_in(&account, "Work"), 0, "no full pass of Work inside the run");

    deliver_in(&server, "Work", "a@example.org", "work news");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["work news"]);
}

/// A watched folder whose server stalls (its SELECT hangs past the run) still never costs INBOX
/// its notifications: INBOX's news is collected before the watched folders are read.
#[test]
fn a_stalled_watched_folder_never_costs_inbox_its_notifications() {
    let scenario = || Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]);
    let server = MockImap::start(scenario());
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    f.account_settings(&account, json!({ "notifyFolders": ["INBOX", "Work"] }));
    assert!(f.run(BUDGET).is_empty());

    server.reset_scenario(scenario().fault(Trigger::with("SELECT", "Work"), Action::Delay(Duration::from_secs(8))));
    deliver_in(&server, "INBOX", "a@example.org", "inbox news");
    let got = f.run(Duration::from_secs(4));
    assert_eq!(subjects(&got), vec!["inbox news"]);
}

/// A folder no longer watched loses its watermark: watched again later, it takes a new baseline
/// rather than announcing what came in between.
#[test]
fn a_folder_watched_again_takes_a_new_baseline() {
    let server = MockImap::start(Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    f.account_settings(&account, json!({ "notifyFolders": ["INBOX", "Work"] }));
    assert!(f.run(BUDGET).is_empty());
    assert_eq!(f.watermark_of(&account, "Work"), Some(0), "never synced: a baseline with no rows under it");

    f.account_settings(&account, json!({ "notifyFolders": ["INBOX"] }));
    assert_eq!(f.watermark_of(&account, "Work"), None, "unwatching drops the folder's watermark");
    deliver_in(&server, "Work", "a@example.org", "while unwatched");
    f.download(true);
    f.run(BUDGET);
    assert_eq!(f.rows_in(&account, "Work"), 2, "the download brought it in");
    f.download(false);

    f.account_settings(&account, json!({ "notifyFolders": ["INBOX", "Work"] }));
    assert!(f.run(BUDGET).is_empty(), "no backlog from while it was not watched");
    deliver_in(&server, "Work", "a@example.org", "watched again");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["watched again"]);
}

/// Mail the user saw listed in a watched folder while the app was in front is not notified later.
#[test]
fn mail_seen_in_a_watched_folder_in_front_is_not_notified_after_the_app_leaves() {
    let server = MockImap::start(Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    f.account_settings(&account, json!({ "notifyFolders": ["INBOX", "Work"] }));
    assert!(f.run(BUDGET).is_empty());

    f.engine.rpc("mobile.app.state", json!({ "foreground": true, "accountId": account })).unwrap();
    deliver_in(&server, "Work", "a@example.org", "seen in Work");
    assert_eq!(f.engine.rpc("mobile.sync.refresh", json!({ "accountId": account, "folder": "Work" })).unwrap(), json!({ "queued": true }));
    let deadline = Instant::now() + BUDGET;
    while f.rows_in(&account, "Work") < 2 {
        assert!(Instant::now() < deadline, "Work never listed the new mail");
        std::thread::sleep(Duration::from_millis(30));
    }
    f.engine.rpc("mobile.app.state", json!({ "foreground": false })).unwrap();
    assert_eq!(f.watermark_of(&account, "Work"), Some(2), "leaving moves Work's watermark too");
    assert!(f.run(BUDGET).is_empty());
}

/// Views that do not notify on the phone (`viewNotifications`: desktop or none): mail one of them holds is not posted, its
/// watermark moves (letting the view notify again brings no backlog), any other mail still notifies,
/// and a priority sender cuts through.
#[test]
fn mail_of_a_muted_view_never_notifies_and_other_mail_does() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    for (id, sender) in [("bills", "bills.test"), ("news", "news.test")] {
        f.engine
            .rpc("mobile.views.save", json!({ "view": { "id": id, "name": id, "icon": "tag", "position": 0, "builtin": null, "def": { "senders": [sender] } } }))
            .unwrap();
    }
    let places = |of: Value| f.engine.rpc("mobile.prefs.set", json!({ "sharedSettings": { "viewNotifications": of } })).unwrap();

    places(json!({ "bills": "desktop", "news": "mobile", "a-view-deleted-since": "none" }));
    deliver_in(&server, "INBOX", "pay@bills.test", "a bill");
    deliver_in(&server, "INBOX", "daily@news.test", "in a view left on");
    deliver_in(&server, "INBOX", "ann@example.test", "in no view");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["in a view left on", "in no view"]);
    assert_eq!(f.rows_in(&account, "INBOX"), 4, "the muted mail is in the list");

    deliver_in(&server, "INBOX", "pay@bills.test", "another bill");
    assert!(f.run(BUDGET).is_empty());
    assert_eq!(f.watermark(&account), Some(5));

    f.important(json!([{ "match": "pay@bills.test", "throughQuietHours": true }]));
    deliver_in(&server, "INBOX", "pay@bills.test", "priority bill");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["priority bill"]);
    f.important(json!([]));

    places(json!({ "bills": "both" }));
    deliver_in(&server, "INBOX", "pay@bills.test", "heard again");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["heard again"], "no backlog once back on");
}

/// Priority senders (`importantSenders`, desktop's `notifyPolicy.allowlist`): an address or a bare
/// domain on the list notifies through the account's own switch, through an unwatched folder and
/// through quiet hours, unless that entry says `throughQuietHours: false`. Never through the
/// global switch (a run with notifications off posts nothing at all).
#[test]
fn priority_senders_cut_through_mutes_and_quiet_hours_as_on_desktop() {
    let server = MockImap::start(Scenario::new().mailboxes(vec![inbox(vec![msg(1, "old")]), work()]));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.download(false);
    f.notifications(true);
    f.important(json!([{ "match": "Boss@Corp.example", "throughQuietHours": true }, { "match": "partner.example" }, { "match": "night@owl.example", "throughQuietHours": false }]));
    assert!(f.run(BUDGET).is_empty());

    // The account's own notifications off: only the priority senders.
    f.account_settings(&account, json!({ "notify": false }));
    deliver_in(&server, "INBOX", "boss@corp.example", "from the boss");
    deliver_in(&server, "INBOX", "someone@partner.example", "from the partner domain");
    deliver_in(&server, "INBOX", "someone@else.example", "from anyone");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["from the boss", "from the partner domain"]);

    // INBOX not watched: the same.
    f.account_settings(&account, json!({ "notify": true, "notifyFolders": ["Work"] }));
    assert!(f.run(BUDGET).is_empty());
    deliver_in(&server, "INBOX", "boss@corp.example", "boss, unwatched folder");
    deliver_in(&server, "INBOX", "someone@else.example", "anyone, unwatched folder");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["boss, unwatched folder"]);

    // Quiet hours: through them unless the entry says not to.
    f.account_settings(&account, json!({ "notifyFolders": ["INBOX"], "quietHours": quiet_hours(true) }));
    deliver_in(&server, "INBOX", "boss@corp.example", "boss at night");
    deliver_in(&server, "INBOX", "night@owl.example", "owl at night");
    deliver_in(&server, "INBOX", "someone@else.example", "anyone at night");
    assert_eq!(subjects(&f.run(BUDGET)), vec!["boss at night"]);

    // Off means off.
    f.notifications(false);
    deliver_in(&server, "INBOX", "boss@corp.example", "boss, all off");
    assert!(f.run(BUDGET).is_empty());
}

/// The page keeps a Focus session in its own store (src/stores/focusStore.js, `mailvault-focus` in
/// `sharedSettings`): with the app closed, that is all there is to tell a run to stay quiet.
#[test]
fn a_focus_session_holds_new_mail_until_it_ends_or_is_stopped() {
    let server = MockImap::start(Scenario::new().mailbox(inbox(vec![msg(1, "old")])));
    let f = fx();
    let account = f.add(&server, "u@example.test");
    f.notifications(true);
    assert!(f.run(BUDGET).is_empty());
    let focus = |ends_at: Value| {
        let store = json!({ "mailvault-focus": { "state": { "durationMin": 25, "scene": "sea", "endsAt": ends_at }, "version": 0 } });
        f.engine.rpc("mobile.prefs.set", json!({ "sharedSettings": store })).unwrap();
    };

    focus(json!(now_ms() + DAY));
    deliver(&server, "during focus", false);
    assert_eq!(subjects(&f.run(BUDGET)), Vec::<&str>::new());
    assert_eq!(f.watermark(&account), Some(1), "held, not dropped");
    // It ran out with the app closed: nothing but the clock says so.
    focus(json!(now_ms() - 1));
    assert_eq!(subjects(&f.run(BUDGET)), vec!["during focus"]);

    focus(json!(now_ms() + DAY));
    deliver(&server, "stopped early", false);
    assert!(f.run(BUDGET).is_empty());
    focus(Value::Null);
    assert_eq!(subjects(&f.run(BUDGET)), vec!["stopped early"]);
}
