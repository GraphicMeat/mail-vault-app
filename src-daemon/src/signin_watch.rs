//! Billing's code sign-in watch: after the app asks for a sign-in code, the
//! daemon looks for MailVault's sign-in mail in Inbox and Spam (Spam is not
//! synced live, and a first mail from a new sender often lands there) of every
//! account that receives the address, until the code is found, the code's 10
//! minutes are up, or the app stops it (sign-out, a code typed by hand).
//!
//! - `message.signin_watch.start {email, since, startedAt, accounts, requestIds}`: one watch
//!   at a time; a new start replaces the old one. `accounts` are the account
//!   objects the app sends with any mail RPC (the app resolves which accounts
//!   receive `email`, aliases included). `since` is the first live request
//!   (after a resend only its mail may arrive), `startedAt` the latest: the
//!   watch runs until `startedAt` + 10 min. `requestIds` are the refs this computer's
//!   requests named (core `signin_code`): only mail whose subject names one is read, so a code
//!   another device (a phone) asked for is never read or spent here. `status` hands them back,
//!   so a reopened window verifies with them.
//! - `message.signin_watch.stop`, `message.signin_watch.status`.
//! - `message.signin_watch.claim {email}`: the found code, handed out once, so
//!   two windows never both try it.
//!
//! Every change is told to every window as `signin-code-watch {email, state}`
//! (`found`, `expired`, `stopped`). The watch outlives the window that started
//! it, so a detached or reopened Settings picks it up from `status`.
//!
//! It runs on its own named thread at background QoS, driving the daemon's
//! runtime (`Handle::block_on`) so it shares the pooled sessions, and reads
//! through the same handlers as the app's own RPCs (token injection, JMAP).
use mailvault_core::signin_code::{in_window, is_signin_mail_for, junk_path, sent_at_ms, CODE_TTL_MS};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tracing::{info, warn};

use crate::job_support::lock;
use crate::state::DaemonState;

pub(crate) const EVENT: &str = "signin-code-watch";

type LookFuture = Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send>>;
/// One look at one account: the code in the newest sign-in mail for one of the refs sent since `since`.
pub(crate) type Lookup = Arc<dyn Fn(Arc<DaemonState>, Value, Arc<Vec<String>>, i64, i64) -> LookFuture + Send + Sync>;

#[derive(Clone)]
struct Watch {
    generation: u64,
    email: String,
    since: i64,
    started_at: i64,
    request_ids: Vec<String>,
    active: bool,
    code: Option<String>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub(crate) struct Registry {
    watch: Mutex<Option<Watch>>,
    generation: Mutex<u64>,
    /// Tests: a shorter pause between looks, and a stand-in for the mail reads.
    pub(crate) tick_override: Mutex<Option<Duration>>,
    pub(crate) lookup_override: Mutex<Option<Lookup>>,
}

fn tell(state: &DaemonState, email: &str, what: &str) {
    state.events.emit(EVENT, json!({"email": email, "state": what}));
}

/// Start looking for `email`'s code, replacing any watch already running.
pub(crate) fn start(state: &Arc<DaemonState>, email: String, since: i64, started_at: i64, request_ids: Vec<String>, accounts: Vec<Value>) -> Result<(), String> {
    let reg = &state.signin_watch;
    let generation = {
        let mut g = lock(&reg.generation);
        *g += 1;
        *g
    };
    let stop = Arc::new(AtomicBool::new(false));
    let refs = Arc::new(request_ids.clone());
    let watch = Watch { generation, email: email.clone(), since, started_at, request_ids, active: true, code: None, stop: Arc::clone(&stop) };
    if let Some(old) = lock(&reg.watch).replace(watch) {
        old.stop.store(true, Ordering::SeqCst);
    }
    let tick = lock(&reg.tick_override).clone();
    let lookup = lock(&reg.lookup_override).clone().unwrap_or_else(|| Arc::new(|s, a, refs, since, now| Box::pin(look(s, a, refs, since, now))));
    let handle = tokio::runtime::Handle::current();
    let st = Arc::clone(state);
    info!("[signin-watch] looking for a sign-in code in {} account(s)", accounts.len());
    std::thread::Builder::new()
        .name("signin-code-watch".into())
        .spawn(move || {
            crate::job_support::background_qos();
            handle.block_on(run(st, generation, accounts, refs, since, started_at, stop, tick, lookup));
        })
        .map(|_| ())
        .map_err(|e| {
            lock(&reg.watch).take();
            format!("could not start the sign-in code watch: {e}")
        })
}

/// End the watch, if one is running or holds an unclaimed code.
pub(crate) fn stop(state: &DaemonState) -> bool {
    let Some(old) = lock(&state.signin_watch.watch).take() else { return false };
    old.stop.store(true, Ordering::SeqCst);
    tell(state, &old.email, "stopped");
    true
}

/// A found code works 10 minutes from the latest request; after that it is dropped unclaimed.
fn drop_stale(state: &DaemonState, slot: &mut Option<Watch>) {
    if slot.as_ref().is_some_and(|w| !w.active && state.clock.now_ms() - w.started_at > CODE_TTL_MS) {
        slot.take();
    }
}

pub(crate) fn status(state: &DaemonState) -> Value {
    let mut slot = lock(&state.signin_watch.watch);
    drop_stale(state, &mut slot);
    match &*slot {
        Some(w) => json!({"email": w.email, "since": w.since, "startedAt": w.started_at, "requestIds": w.request_ids, "active": w.active, "found": w.code.is_some()}),
        None => Value::Null,
    }
}

/// The found code for `email`, once.
pub(crate) fn claim(state: &DaemonState, email: &str) -> Option<String> {
    let mut slot = lock(&state.signin_watch.watch);
    drop_stale(state, &mut slot);
    let watch = slot.as_mut().filter(|w| w.email.eq_ignore_ascii_case(email))?;
    let code = watch.code.take();
    if code.is_some() && !watch.active {
        slot.take();
    }
    code
}

/// Ends `generation`'s watch with `what`, keeping `code` for `claim`. False when
/// a newer watch or a stop took its place.
fn finish(state: &DaemonState, generation: u64, code: Option<String>, what: &str) -> bool {
    let mut slot = lock(&state.signin_watch.watch);
    let Some(w) = slot.as_mut().filter(|w| w.generation == generation) else { return false };
    w.active = false;
    let email = w.email.clone();
    if code.is_some() {
        w.code = code;
    } else {
        slot.take();
    }
    drop(slot);
    tell(state, &email, what);
    true
}

#[allow(clippy::too_many_arguments)]
async fn run(state: Arc<DaemonState>, generation: u64, accounts: Vec<Value>, refs: Arc<Vec<String>>, since: i64, started_at: i64, stop: Arc<AtomicBool>, tick: Option<Duration>, lookup: Lookup) {
    let pause = |now: i64| tick.unwrap_or(if now - started_at < 60_000 { Duration::from_secs(4) } else { Duration::from_secs(8) });
    loop {
        tokio::time::sleep(pause(state.clock.now_ms())).await;
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let now = state.clock.now_ms();
        if now - started_at > CODE_TTL_MS {
            info!("[signin-watch] no sign-in code within 10 minutes");
            finish(&state, generation, None, "expired");
            return;
        }
        for account in &accounts {
            match lookup(Arc::clone(&state), account.clone(), Arc::clone(&refs), since, now).await {
                Ok(Some(code)) if !stop.load(Ordering::SeqCst) => {
                    info!("[signin-watch] sign-in code found");
                    finish(&state, generation, Some(code), "found");
                    return;
                }
                Ok(_) => {}
                Err(e) => warn!("[signin-watch] could not look for the sign-in code: {e}"),
            }
            if stop.load(Ordering::SeqCst) {
                return;
            }
        }
    }
}

/// An app RPC, answered by the handler the app's own call would reach, the
/// way `handle_request` does: the daemon's token put in first, the connection
/// shown on Network Activity as the account, and a refused token noted so the
/// next look refreshes it.
async fn call(state: &Arc<DaemonState>, method: &str, mut params: Value) -> Result<Value, String> {
    let crate::oauth_tokens::Injection { injected, refusal } = crate::oauth_tokens::inject(state, method, &mut params).await;
    if let Some(refusal) = refusal {
        return Err(refusal);
    }
    let email = params["accountEmail"].as_str().or_else(|| params["account"]["email"].as_str()).unwrap_or("").to_string();
    let route = async {
        if method.starts_with("graph_") {
            crate::handlers::graph::route(state, method, &params, json!(0)).await
        } else {
            crate::handlers::imap::route(state, method, &params, json!(0)).await
        }
    };
    let resp = if email.is_empty() { route.await } else { mailvault_core::net_activity::with_account(email, route).await };
    let resp = resp.ok_or_else(|| format!("{method} not routed"))?;
    match resp.error {
        Some(e) => {
            crate::oauth_tokens::note_refusal(state, &injected, &e.message);
            Err(e.message)
        }
        None => {
            crate::oauth_tokens::note_accepted(state, &injected);
            Ok(resp.result.unwrap_or(Value::Null))
        }
    }
}

fn header_time(h: &Value) -> i64 {
    ["date", "receivedDateTime", "receivedAt", "internalDate"]
        .iter()
        .filter_map(|k| h[*k].as_str())
        .map(sent_at_ms)
        .find(|t| *t > 0)
        .unwrap_or(0)
}

fn code_in(subject: &str, text: Option<&str>, html: Option<&str>) -> Option<String> {
    let text = match text.filter(|t| !t.trim().is_empty()) {
        Some(t) => t.to_string(),
        None => mailvault_core::search_index::text::html_to_text(html.unwrap_or("")),
    };
    mailvault_core::verification_code::find_verification_code(subject, &text)
}

/// The newest sign-in mail for one of `refs` in `account`'s Inbox and Spam since `since`, read for its code.
async fn look(state: Arc<DaemonState>, account: Value, refs: Arc<Vec<String>>, since: i64, now: i64) -> Result<Option<String>, String> {
    if account["oauth2Transport"] == "graph" {
        return graph_look(&state, &account, &refs, since, now).await;
    }
    let id = account["id"].clone();
    let mut folders = vec!["INBOX".to_string()];
    match call(&state, "imap_get_mailboxes", json!({"account": account, "accountId": id})).await {
        Ok(listing) => folders.extend(junk_path(&listing["mailboxes"])),
        Err(e) => warn!("[signin-watch] could not list folders, Inbox only: {e}"),
    }
    let mut newest: Option<(i64, u32, String, String)> = None;
    for mailbox in folders {
        let page = match call(&state, "imap_get_emails", json!({"account": account, "accountId": id, "mailbox": mailbox, "page": 1, "limit": 25})).await {
            Ok(page) => page,
            Err(e) => {
                warn!("[signin-watch] could not read a folder: {e}");
                continue;
            }
        };
        for h in page["emails"].as_array().into_iter().flatten() {
            let subject = h["subject"].as_str().unwrap_or("");
            let at = header_time(h);
            let Some(uid) = h["uid"].as_u64() else { continue };
            if is_signin_mail_for(subject, &refs) && in_window(at, since, now) && newest.as_ref().is_none_or(|n| at > n.0) {
                newest = Some((at, uid as u32, mailbox.clone(), subject.to_string()));
            }
        }
    }
    let Some((_, uid, mailbox, subject)) = newest else { return Ok(None) };
    let body = call(&state, "imap_get_email_light", json!({"account": account, "accountId": id, "uid": uid, "mailbox": mailbox, "background": true})).await?;
    let email = &body["email"];
    Ok(code_in(&subject, email["text"].as_str(), email["html"].as_str()))
}

async fn graph_look(state: &Arc<DaemonState>, account: &Value, refs: &[String], since: i64, now: i64) -> Result<Option<String>, String> {
    let ids = json!({"accountId": account["id"], "accountEmail": account["email"]});
    let mut newest: Option<(i64, String, String)> = None;
    for folder in ["inbox", "junkemail"] {
        let mut params = ids.clone();
        params["folderId"] = json!(folder);
        params["top"] = json!(10);
        params["skip"] = json!(0);
        let res = match call(state, "graph_list_messages", params).await {
            Ok(res) => res,
            Err(e) => {
                warn!("[signin-watch] could not read a folder: {e}");
                continue;
            }
        };
        let gids = res["graphMessageIds"].as_array().cloned().unwrap_or_default();
        for (i, h) in res["headers"].as_array().into_iter().flatten().enumerate() {
            let (Some(gid), subject) = (gids.get(i).and_then(Value::as_str), h["subject"].as_str().unwrap_or("")) else { continue };
            let at = header_time(h);
            if is_signin_mail_for(subject, refs) && in_window(at, since, now) && newest.as_ref().is_none_or(|n| at > n.0) {
                newest = Some((at, gid.to_string(), subject.to_string()));
            }
        }
    }
    let Some((_, gid, subject)) = newest else { return Ok(None) };
    let mut params = ids;
    params["messageId"] = json!(gid);
    let msg = call(state, "graph_get_message", params).await?;
    let content = msg["body"]["content"].as_str();
    let html = msg["body"]["contentType"].as_str().is_some_and(|t| t.eq_ignore_ascii_case("html"));
    Ok(if html { code_in(&subject, None, content) } else { code_in(&subject, content, None) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::handle_request_for_test;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    fn st() -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-signin-watch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = DaemonState::for_test(dir.clone(), dir, true);
        *s.signin_watch.tick_override.lock().unwrap() = Some(Duration::from_millis(5));
        s
    }

    async fn rpc(s: &Arc<DaemonState>, method: &str, params: Value) -> Value {
        let resp = handle_request_for_test(s, method, params).await;
        assert!(resp.error.is_none(), "{method}: {:?}", resp.error);
        resp.result.unwrap()
    }

    /// A lookup that finds `code` on look number `on` (never when 0), counting looks.
    fn fake(s: &Arc<DaemonState>, on: usize, code: &'static str) -> Arc<AtomicUsize> {
        let looks = Arc::new(AtomicUsize::new(0));
        let n = Arc::clone(&looks);
        *s.signin_watch.lookup_override.lock().unwrap() = Some(Arc::new(move |_, _, _, _, _| {
            let k = n.fetch_add(1, Ordering::SeqCst) + 1;
            Box::pin(async move { Ok((on != 0 && k >= on).then(|| code.to_string())) })
        }));
        looks
    }

    async fn event(rx: &mut tokio::sync::broadcast::Receiver<Arc<str>>) -> Value {
        loop {
            let line = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("an event in time").unwrap();
            let v: Value = serde_json::from_str(&line).unwrap();
            if v["params"]["name"] == EVENT {
                return v["params"]["payload"].clone();
            }
        }
    }

    fn start_params(s: &Arc<DaemonState>, email: &str) -> Value {
        let now = s.clock.now_ms();
        json!({"email": email, "since": now, "startedAt": now, "accounts": [{"id": "acc1", "email": email}]})
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn finds_the_code_on_a_later_look_tells_every_window_and_stops_looking() {
        let s = st();
        let looks = fake(&s, 3, "806375");
        let mut rx = s.events.subscribe();
        rpc(&s, "message.signin_watch.start", start_params(&s, "payer@mock.test")).await;
        let ev = event(&mut rx).await;
        assert_eq!(ev, json!({"email": "payer@mock.test", "state": "found"}));
        let seen = looks.load(Ordering::SeqCst);
        assert_eq!(seen, 3);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(looks.load(Ordering::SeqCst), seen, "no look after the code was found");
        let status = rpc(&s, "message.signin_watch.status", json!({})).await;
        assert_eq!((status["active"].clone(), status["found"].clone()), (json!(false), json!(true)));
        // A window that opens afterwards still gets it, and only one window does.
        assert_eq!(rpc(&s, "message.signin_watch.claim", json!({"email": "Payer@mock.test"})).await["code"], "806375");
        assert_eq!(rpc(&s, "message.signin_watch.claim", json!({"email": "payer@mock.test"})).await["code"], Value::Null);
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await, Value::Null);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_found_code_nobody_claimed_is_dropped_once_it_has_expired() {
        let s = st();
        s.clock.set(1_800_000_000_000);
        fake(&s, 1, "806375");
        let mut rx = s.events.subscribe();
        rpc(&s, "message.signin_watch.start", start_params(&s, "payer@mock.test")).await;
        assert_eq!(event(&mut rx).await["state"], "found");
        s.clock.advance(11 * 60_000);
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await, Value::Null);
        assert_eq!(rpc(&s, "message.signin_watch.claim", json!({"email": "payer@mock.test"})).await["code"], Value::Null);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn keeps_looking_for_ten_minutes_then_gives_up() {
        let s = st();
        s.clock.set(1_800_000_000_000);
        let looks = fake(&s, 0, "");
        let mut rx = s.events.subscribe();
        rpc(&s, "message.signin_watch.start", start_params(&s, "payer@mock.test")).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(looks.load(Ordering::SeqCst) >= 3, "looked again and again");
        assert!(rpc(&s, "message.signin_watch.status", json!({})).await["active"] == true);
        s.clock.advance(9 * 60_000);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(rpc(&s, "message.signin_watch.status", json!({})).await["active"] == true, "still looking at 9 minutes");
        s.clock.advance(61_000);
        assert_eq!(event(&mut rx).await, json!({"email": "payer@mock.test", "state": "expired"}));
        let seen = looks.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(looks.load(Ordering::SeqCst), seen);
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await, Value::Null);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn stop_ends_the_watch() {
        let s = st();
        let looks = fake(&s, 0, "");
        let mut rx = s.events.subscribe();
        rpc(&s, "message.signin_watch.start", start_params(&s, "payer@mock.test")).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(rpc(&s, "message.signin_watch.stop", json!({})).await["stopped"], true);
        assert_eq!(event(&mut rx).await, json!({"email": "payer@mock.test", "state": "stopped"}));
        let seen = looks.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(looks.load(Ordering::SeqCst) <= seen + 1, "at most the look in flight");
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await, Value::Null);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_start_replaces_the_old_watch() {
        let s = st();
        let emails = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&emails);
        *s.signin_watch.lookup_override.lock().unwrap() = Some(Arc::new(move |_, account, _, _, _| {
            seen.lock().unwrap().push(account["email"].as_str().unwrap_or("").to_string());
            Box::pin(async { Ok(None) })
        }));
        rpc(&s, "message.signin_watch.start", start_params(&s, "a@mock.test")).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        rpc(&s, "message.signin_watch.start", start_params(&s, "b@mock.test")).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        emails.lock().unwrap().clear();
        tokio::time::sleep(Duration::from_millis(40)).await;
        let after = emails.lock().unwrap().clone();
        assert!(!after.is_empty() && after.iter().all(|e| e == "b@mock.test"), "{after:?}");
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await["email"], "b@mock.test");
        rpc(&s, "message.signin_watch.stop", json!({})).await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn status_hands_back_the_request_refs_for_a_reopened_window() {
        let s = st();
        fake(&s, 0, "");
        let mut params = start_params(&s, "payer@mock.test");
        params["requestIds"] = json!(["K7Q2", "AB3C"]);
        rpc(&s, "message.signin_watch.start", params).await;
        assert_eq!(rpc(&s, "message.signin_watch.status", json!({})).await["requestIds"], json!(["K7Q2", "AB3C"]));
        rpc(&s, "message.signin_watch.stop", json!({})).await;
    }

    /// Two devices wait for a code for one address: the phone's mail is newer, and only this
    /// computer's own (its request ref in the subject) may be read and claimed.
    #[tokio::test(flavor = "multi_thread")]
    async fn reads_only_the_mail_for_its_own_request() {
        use mock_imap::state::{Mailbox, Message};
        use mock_imap::{MockImap, Scenario};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let s = st();
        let now = s.clock.now_ms();
        let mail = |uid: u32, at: i64, ref_: &str, code: &str| {
            let date = chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc2822();
            let raw = format!(
                "From: MailVault <hello@mailvault.app>\r\nTo: payer@mock.test\r\nSubject: Your MailVault sign-in code \u{b7} {ref_}\r\nDate: {date}\r\n\
                 Message-ID: <code-{uid}@x>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour sign-in code is {code}. It works for 10 minutes.\r\n"
            );
            Message::new(uid, raw).with_internal_ms(at)
        };
        let mut inbox = Mailbox::new("INBOX");
        inbox.add(mail(1, now - 20_000, "K7Q2", "806375"));
        inbox.add(mail(2, now - 5_000, "ZZ99", "111111"));
        let server = MockImap::start(Scenario::new().mailbox(inbox));
        let account = json!({"id": "acc1", "email": "payer@mock.test", "password": "hunter2", "imapHost": server.host(), "imapPort": server.port()});
        std::fs::write(s.app_dir.join("accounts.json"), json!([account]).to_string()).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        let mut rx = s.events.subscribe();
        rpc(&s, "message.signin_watch.start", json!({"email": "payer@mock.test", "since": now - 60_000, "startedAt": now - 30_000, "accounts": [account], "requestIds": ["K7Q2"]})).await;
        assert_eq!(event(&mut rx).await["state"], "found");
        assert_eq!(rpc(&s, "message.signin_watch.claim", json!({"email": "payer@mock.test"})).await["code"], "806375");
    }

    /// The real reads: the mail sits in the server's Spam with a tagged subject.
    #[tokio::test(flavor = "multi_thread")]
    async fn finds_the_code_in_spam_on_the_server() {
        use mock_imap::state::{Mailbox, Message};
        use mock_imap::{MockImap, Scenario};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let s = st();
        let now = s.clock.now_ms();
        let date = chrono::DateTime::from_timestamp_millis(now).unwrap().to_rfc2822();
        let raw = format!(
            "From: MailVault <hello@mailvault.app>\r\nTo: payer@mock.test\r\nSubject: [SPAM] Your MailVault sign-in code \u{b7} K7Q2\r\nDate: {date}\r\n\
             Message-ID: <code@x>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour sign-in code is 806375. It works for 10 minutes.\r\n"
        );
        let mut spam = Mailbox::new("Junk").with_attrs(&["\\HasNoChildren", "\\Junk"]);
        spam.add(Message::new(7, raw).with_internal_ms(now));
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")).mailbox(spam));
        let account = json!({"id": "acc1", "email": "payer@mock.test", "password": "hunter2", "imapHost": server.host(), "imapPort": server.port()});
        // The account as this computer knows it: the handlers refuse one it does not.
        std::fs::write(s.app_dir.join("accounts.json"), json!([account]).to_string()).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        let started = Instant::now();
        let code = look(Arc::clone(&s), account, Arc::new(vec!["K7Q2".to_string()]), now - 1000, now).await.unwrap();
        assert_eq!(code.as_deref(), Some("806375"));
        assert!(started.elapsed() < Duration::from_secs(20));
    }
}
