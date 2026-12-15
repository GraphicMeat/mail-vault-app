//! The website sign-in's look for its code mail, as desktop's daemon does it
//! (`src-daemon/src/signin_watch.rs`): after `mobile.premium.webSignIn.start` mails a code, the
//! engine looks in Inbox and the Junk folder of every account here that receives the address,
//! for a sign-in mail naming one of this phone's request refs (core `signin_code`), sent since
//! the first live request. Another device's mail for the same address (a newer one too) is never
//! read. The code it finds stays in the engine, held for one `webSignIn.verify {found: true}`;
//! the page only hears `mobile.premium.signinCode {email, state}` (`found`, `expired`,
//! `stopped`). The look ends when the code is found, 10 minutes after the latest request, on a
//! verify that signs in, or on `webSignIn.cancel`.
//!
//! It runs on a thread of its own (`mv-engine-signin`) at background QoS and never holds a lock
//! an RPC waits on: each look queues the normal sync passes of INBOX and of the Junk folder (the
//! folder list too on the first look) on the sync worker and waits for them (so it adds no connection of its own),
//! then reads the stored rows through the reader pool and the body through `body::body_for`.
use crate::db::{lock, Shared};
use crate::events;
use mailvault_core::signin_code::{in_window, is_signin_mail_for, junk_path, CLOCK_SLACK_MS, CODE_TTL_MS};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long one look waits for its sync passes.
const PASS_WAIT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct Watch {
    generation: u64,
    email: String,
    active: bool,
    code: Option<String>,
    stop: Arc<AtomicBool>,
}

/// The one watch (a new start replaces it), in `premium::Premium`.
#[derive(Default)]
pub(crate) struct Registry {
    watch: Mutex<Option<Watch>>,
    generation: Mutex<u64>,
}

fn tell(shared: &Shared, email: &str, state: &str) {
    shared.emit(events::PREMIUM_SIGNIN_CODE, json!({ "email": email, "state": state }));
}

fn now_ms() -> i64 {
    crate::compose::now_ms()
}

/// The accounts here that receive `email` (their own address).
fn accounts_for(shared: &Shared, email: &str) -> Vec<String> {
    shared
        .read(|c| {
            let mut st = c.prepare("SELECT id FROM accounts WHERE email = ?1 COLLATE NOCASE")?;
            let rows = st.query_map([email.trim()], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>();
            rows
        })
        .unwrap_or_default()
}

/// Starts looking for `email`'s code, replacing any watch already running. `since`: the first
/// live request; `started_at`: the latest (the look runs 10 minutes from it); `refs`: this
/// phone's live request refs, each with when it was asked for. No account here receives the
/// address: nothing to look in.
pub(crate) fn start(shared: &Arc<Shared>, worker: &crate::sync::Worker, email: &str, since: i64, started_at: i64, refs: Vec<(String, i64)>) {
    let reg = &shared.premium.signin;
    let generation = {
        let mut g = lock(&reg.generation);
        *g += 1;
        *g
    };
    let accounts = accounts_for(shared, email);
    let stop = Arc::new(AtomicBool::new(false));
    let active = !accounts.is_empty() && !refs.is_empty();
    let watch = Watch { generation, email: email.to_string(), active, code: None, stop: Arc::clone(&stop) };
    if let Some(old) = lock(&reg.watch).replace(watch) {
        old.stop.store(true, Ordering::SeqCst);
    }
    if !active {
        return;
    }
    let (st, worker, email) = (Arc::clone(shared), worker.clone(), email.to_string());
    let spawned = std::thread::Builder::new().name("mv-engine-signin".into()).spawn(move || {
        crate::sync::background_qos();
        run(&st, &worker, generation, &email, &accounts, &refs, since, started_at, &stop);
    });
    if let Err(e) = spawned {
        shared.log(&format!("[premium] the sign-in code look did not start: {e}"));
        finish(shared, generation, None, None);
    }
}

/// Ends the watch (running, or holding an unclaimed code). True when there was one.
pub(crate) fn stop(shared: &Shared) -> bool {
    let Some(old) = lock(&shared.premium.signin.watch).take() else { return false };
    old.stop.store(true, Ordering::SeqCst);
    if old.active {
        tell(shared, &old.email, "stopped");
    }
    true
}

/// `{email, active, found}` of the watch, or None.
pub(crate) fn state(shared: &Shared) -> Option<(String, bool, bool)> {
    lock(&shared.premium.signin.watch).as_ref().map(|w| (w.email.clone(), w.active, w.code.is_some()))
}

/// The found code for `email`, left held (see [`claim`]).
pub(crate) fn peek(shared: &Shared, email: &str) -> Option<String> {
    lock(&shared.premium.signin.watch).as_ref().filter(|w| w.email.eq_ignore_ascii_case(email)).and_then(|w| w.code.clone())
}

/// The found code for `email`, once.
pub(crate) fn claim(shared: &Shared, email: &str) -> Option<String> {
    let mut slot = lock(&shared.premium.signin.watch);
    let w = slot.as_mut().filter(|w| w.email.eq_ignore_ascii_case(email))?;
    let code = w.code.take();
    if code.is_some() && !w.active {
        slot.take();
    }
    code
}

/// Ends `generation`'s watch: `what` told to the page, `code` kept for one claim. Nothing when a
/// newer watch or a stop took its place.
fn finish(shared: &Shared, generation: u64, code: Option<String>, what: Option<&str>) {
    let mut slot = lock(&shared.premium.signin.watch);
    let Some(w) = slot.as_mut().filter(|w| w.generation == generation) else { return };
    w.active = false;
    let email = w.email.clone();
    if code.is_some() {
        w.code = code;
    } else {
        slot.take();
    }
    drop(slot);
    if let Some(what) = what {
        tell(shared, &email, what);
    }
}

/// Sleeps `d` in short steps; false when the watch was stopped or the engine is closing meanwhile.
fn pause(shared: &Shared, stop: &AtomicBool, d: Duration) -> bool {
    let until = Instant::now() + d;
    while Instant::now() < until {
        if stop.load(Ordering::SeqCst) || shared.is_closing() {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    !stop.load(Ordering::SeqCst) && !shared.is_closing()
}

#[allow(clippy::too_many_arguments)]
fn run(shared: &Arc<Shared>, worker: &crate::sync::Worker, generation: u64, email: &str, accounts: &[String], refs: &[(String, i64)], since: i64, started_at: i64, stop: &AtomicBool) {
    let _ = email;
    let mut first = true;
    loop {
        if !first {
            let wait = if now_ms() - started_at < 60_000 { Duration::from_secs(4) } else { Duration::from_secs(8) };
            if !pause(shared, stop, wait) {
                return;
            }
        }
        let first_look = first;
        first = false;
        if stop.load(Ordering::SeqCst) || shared.is_closing() {
            return;
        }
        let now = now_ms();
        if now - started_at > CODE_TTL_MS {
            shared.log("[premium] no sign-in code within 10 minutes");
            finish(shared, generation, None, Some("expired"));
            return;
        }
        for account in accounts {
            match look(shared, worker, account, first_look, refs, since, now_ms()) {
                Ok(Some(code)) if !stop.load(Ordering::SeqCst) => {
                    shared.log("[premium] sign-in code found");
                    finish(shared, generation, Some(code), Some("found"));
                    return;
                }
                Ok(_) => {}
                Err(e) => shared.log(&format!("[premium] could not look for the sign-in code: {e}")),
            }
            if stop.load(Ordering::SeqCst) || shared.is_closing() {
                return;
            }
        }
    }
}

/// The account's Junk folder from its stored folder list: the one marked `\Junk`, else one named
/// like it (core `junk_path`).
fn junk_folder(shared: &Shared, account: &str) -> Option<String> {
    let rows = shared
        .read(|c| {
            let mut st = c.prepare("SELECT path, special_use, noselect FROM folders WHERE account_id = ?1")?;
            let rows = st
                .query_map([account], |r| Ok(json!({ "path": r.get::<_, String>(0)?, "specialUse": r.get::<_, Option<String>>(1)?, "noselect": r.get::<_, i64>(2)? != 0 })))?
                .collect::<rusqlite::Result<Vec<Value>>>();
            rows
        })
        .ok()?;
    junk_path(&Value::Array(rows))
}

fn wait_pass(shared: &Arc<Shared>, worker: &crate::sync::Worker, account: &str, folder: Option<&str>) {
    match worker.enqueue_pass_waited(shared, account, folder) {
        Ok(ticket) => {
            let _ = ticket.wait_until(Instant::now() + PASS_WAIT);
        }
        Err(e) => shared.log(&format!("[premium] sign-in code look: {e}")),
    }
}

/// One look at one account: brings Inbox and Junk up to date (the folder list too on the first
/// look, to find Junk; after that only the two folders), then reads the newest sign-in mail for
/// one of `refs` sent since `since` for its code.
#[allow(clippy::too_many_arguments)]
fn look(shared: &Arc<Shared>, worker: &crate::sync::Worker, account: &str, first: bool, refs: &[(String, i64)], since: i64, now: i64) -> Result<Option<String>, String> {
    wait_pass(shared, worker, account, if first { None } else { Some("INBOX") });
    let inbox = crate::sync::folder_path(shared, account, "INBOX").map_err(|e| e.to_string())?.unwrap_or_else(|| "INBOX".into());
    let junk = junk_folder(shared, account);
    if let Some(j) = &junk {
        wait_pass(shared, worker, account, Some(j));
    }
    let folders: Vec<String> = std::iter::once(inbox).chain(junk).collect();
    let mut newest: Option<(i64, String, i64, String)> = None;
    for folder in &folders {
        let rows = shared
            .read(|c| {
                let mut st = c.prepare(
                    "SELECT uid, subject, date_ms FROM messages WHERE account_id = ?1 AND folder = ?2 AND date_ms >= ?3 AND local_deleted IS NULL ORDER BY date_ms DESC LIMIT 50",
                )?;
                let rows = st
                    .query_map((account, folder, since - CLOCK_SLACK_MS), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>();
                rows
            })
            .map_err(|e| e.to_string())?;
        for (uid, subject, at) in rows {
            if is_ours(&subject, at, refs, since, now) && newest.as_ref().is_none_or(|n| at > n.0) {
                newest = Some((at, folder.clone(), uid, subject));
            }
        }
    }
    let Some((_, folder, uid, subject)) = newest else { return Ok(None) };
    let body = crate::body::body_for(shared, json!({ "accountId": account, "folder": folder, "uid": uid })).map_err(|e| e.to_string())?;
    let text = match body.get("text").and_then(Value::as_str).filter(|t| !t.trim().is_empty()) {
        Some(t) => t.to_string(),
        None => body.get("html").and_then(Value::as_str).map(mailvault_core::search_index::text::html_to_text).unwrap_or_default(),
    };
    Ok(mailvault_core::verification_code::find_verification_code(&subject, &text))
}

/// A stored mail is the sign-in mail of one of `refs` whose code still works (asked for under 10
/// minutes ago), sent after that request (a little clock skew allowed) and after `since`.
fn is_ours(subject: &str, at: i64, refs: &[(String, i64)], since: i64, now: i64) -> bool {
    in_window(at, since, now)
        && refs.iter().any(|(r, asked)| now - asked <= CODE_TTL_MS && in_window(at, *asked, now) && is_signin_mail_for(subject, &[r.as_str()]))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Request A's code expired while B's is pending: A's mail is not taken, only B's, and only
    /// mail sent after B was asked for.
    #[test]
    fn only_a_live_requests_mail_counts() {
        let now = 1_800_000_000_000;
        let (a, b) = (now - 11 * 60_000, now - 60_000);
        let refs = vec![("AAAA".to_string(), a), ("BBB2".to_string(), b)];
        assert!(!is_ours("Your MailVault sign-in code \u{b7} AAAA", a + 1000, &refs, a, now), "A's code has expired");
        assert!(is_ours("Your MailVault sign-in code \u{b7} BBB2", b + 1000, &refs, a, now));
        assert!(!is_ours("Your MailVault sign-in code \u{b7} BBB2", b - 5 * 60_000, &refs, a, now), "sent before B was asked for");
    }
}
