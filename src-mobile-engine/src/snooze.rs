//! Snooze on the phone: desktop's Snooze (SnoozePicker.jsx, services/workflows/snooze.js, daemon
//! `snooze_worker.rs`) over the engine's own queue.
//!
//! `mobile.snooze.create {accountId, folder, uids, wakeAt}` -> `{snoozed, skipped}`: online only
//! (the Snoozed folder is made on the server first, core `ensure_snoozed_mailbox`), then each
//! message with a Message-ID moves there through the action queue (`actions.rs`, so the list and
//! the replay hold as for any move) and gets one row in the phone's core `app.db` (`snoozes`, core
//! `app_db::snooze`, the desktop's table). A message without a Message-ID cannot be found again and
//! is skipped. IMAP and JMAP accounts, as on desktop (Graph has no wake). A server that will not host
//! the folder gets desktop's local snooze: nothing moves, `snoozedMailbox` is empty, the page holds
//! the message out of its list until the row wakes, and the wake marks it unread where it is.
//! `wakeAt` must be in the future.
//!
//! The worker (`start`) wakes due rows while the engine runs, and catches up on launch: each
//! message is found in the Snoozed folder by its exact Message-ID, marked unread there (flags
//! travel with a move) and moved back where it came from. Gone from the Snoozed folder (moved
//! or deleted elsewhere) ends the row quietly; a failure backs off (`record_outcome`). A woken
//! message shows in its folder with the next sync of that folder.
//!
//! Away from the app: a sleeping row keeps the OS's background runs asked for
//! (`Engine::wants_background`), and a run wakes the due rows before its INBOX passes. Runs come
//! when the OS allows, so the phone also schedules its own reminder at each wake time
//! ([`Engine::snooze_reminders`], one local notification per row on iOS): the user hears of it
//! on time, and the move back follows at the next run or launch.

use crate::backend::{self, Found};
use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use crate::sync::Fail;
use mailvault_core::app_db::snooze::{self as store, WakeOutcome};
use mailvault_core::clock::now_ms;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Weak};
use std::time::Duration;

const EVERY: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateParams {
    account_id: String,
    folder: String,
    uids: Vec<u32>,
    wake_at: i64,
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// A row id: the clock in nanoseconds and a counter, unique on this phone.
fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("snz_{nanos:x}_{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

pub(crate) fn create(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CreateParams = parse(params)?;
    if p.wake_at <= now_ms() {
        return Err(RpcError::Invalid("the wake time has passed".into()));
    }
    if p.uids.is_empty() {
        return Err(RpcError::Invalid("uids must not be empty".into()));
    }
    let shared = engine.shared();
    let made = (|| {
        let mut b = backend::open(shared, &p.account_id)?;
        let path = b.ensure_snoozed()?;
        crate::sync::sync_folder_list(shared, b.as_mut(), &p.account_id, &|| false)?;
        Ok::<_, Fail>(path)
    })();
    let snoozed = match made {
        Ok(path) => path,
        Err(Fail::Gone) => return Err(RpcError::Invalid("unknown account".into())),
        Err(Fail::Closing) => return Err(internal("the engine is closing")),
        Err(Fail::Code(_, why)) if why.contains(mailvault_core::imap::SNOOZE_FOLDER_REFUSED) => String::new(),
        Err(Fail::Code(code, why)) => {
            shared.log(&format!("[snooze] {}: {}", p.account_id, code.as_str()));
            if why.contains("not supported") {
                return Err(RpcError::Invalid("snooze is not available for this account".into()));
            }
            return Err(internal(code.as_str()));
        }
    };
    if snoozed == p.folder {
        return Err(RpcError::Invalid("already snoozed".into()));
    }
    // (uid, Message-ID, subject, sender) of each message that has a Message-ID.
    let ids: Vec<(u32, String, String, String)> = engine
        .read(|c| {
            let mut st = c.prepare_cached(
                "SELECT message_id, subject, from_name, from_address FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
            )?;
            let mut out = Vec::new();
            for uid in &p.uids {
                let row: Option<(String, String, String, String)> =
                    st.query_row((&p.account_id, &p.folder, uid), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).ok();
                if let Some((m, subject, name, address)) = row.filter(|r| !r.0.trim().is_empty()) {
                    out.push((*uid, m, subject, if name.trim().is_empty() { address } else { name }));
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    let skipped = p.uids.len() - ids.len();
    if ids.is_empty() {
        return Ok(json!({ "snoozed": 0, "skipped": skipped }));
    }
    let uids: Vec<u32> = ids.iter().map(|(u, ..)| *u).collect();
    if !snoozed.is_empty() {
        crate::actions::apply(engine, json!({ "accountId": p.account_id, "folder": p.folder, "uids": uids, "kind": "move", "target": snoozed }))?;
    }
    let rows = shared
        .net_log
        .read(|c| {
            notes_table(c)?;
            let mut rows = Vec::with_capacity(ids.len());
            for (_, mid, subject, from) in &ids {
                let id = new_id();
                store::insert(c, &id, &p.account_id, &p.folder, &snoozed, None, mid, p.wake_at)?;
                c.execute("INSERT OR REPLACE INTO snooze_notes (id, subject, sender) VALUES (?1, ?2, ?3)", (&id, subject, from))
                    .map_err(|e| e.to_string())?;
                rows.extend(store::get(c, &id)?);
            }
            Ok(rows)
        })
        .map_err(RpcError::Internal)?;
    Ok(json!({ "snoozed": ids.len(), "skipped": skipped, "rows": rows }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListParams {
    #[serde(default)]
    account_id: Option<String>,
}

/// `mobile.snooze.list {accountId?}` -> every sleeping (or failed) row, soonest first: desktop's
/// `snooze.list` (core `app_db::snooze` rows, as the daemon answers them).
pub(crate) fn list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ListParams = parse(params)?;
    let rows = engine.shared().net_log.read(|c| store::list(c, p.account_id.as_deref())).map_err(RpcError::Internal)?;
    serde_json::to_value(rows).map_err(internal)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelParams {
    id: String,
}

/// `mobile.snooze.cancel {id}` -> the row after it: desktop's undo of a snooze (`snooze.cancel`).
/// The message comes back now through the wake itself, under the wake's own turn; a row already
/// woken answers as it is. It waits only on a wake of this same row (the claim, [`Claim`]), never
/// behind a wake pass's other rows or accounts. A wake that fails is the user's to see (`INTERNAL`), not a retry; so is
/// a move into the Snoozed folder still queued (`actions.rs`): the wake would not find the message
/// there yet and the move would land after it, so the row stays and the undo can be tried again.
pub(crate) fn cancel(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CancelParams = parse(params)?;
    let shared = engine.shared();
    let _claim = Claim::wait(&p.id);
    let get = |id: &str| shared.net_log.read(|c| store::get(c, id)).map_err(RpcError::Internal);
    let row = get(&p.id)?.ok_or_else(|| RpcError::Invalid(format!("No snooze {}", p.id)))?;
    if row.state == "woken" {
        return serde_json::to_value(row).map_err(internal);
    }
    // Nothing moved: the undo only ends the row, as on desktop.
    let local = row.snoozed_mailbox.is_empty();
    let moving: bool = !local && engine
        .read(|c| {
            c.query_row(
                "SELECT EXISTS(SELECT 1 FROM pending_actions WHERE account_id = ?1 AND folder = ?2 AND kind = 'move')",
                (&row.account_id, &row.from_mailbox),
                |r| r.get(0),
            )
        })
        .map_err(internal)?;
    if moving {
        return Err(RpcError::Internal("the message is still being moved to Snoozed".into()));
    }
    let outcome = if local {
        WakeOutcome::Woken
    } else {
        match backend::open(shared, &row.account_id) {
            Ok(mut b) => wake_row(shared, b.as_mut(), &row),
            Err(Fail::Gone) => WakeOutcome::NotFound,
            Err(e) => WakeOutcome::Wait(fail_text(&e)),
        }
    };
    shared.net_log.read(|c| store::record_outcome(c, &row.id, &outcome, now_ms()).map(|_| ())).map_err(RpcError::Internal)?;
    match outcome {
        WakeOutcome::Transient(e) | WakeOutcome::Wait(e) => Err(RpcError::Internal(e)),
        _ => serde_json::to_value(get(&row.id)?).map_err(internal),
    }
}

/// One due row's wake.
fn wake_row(shared: &Shared, b: &mut dyn backend::Backend, row: &store::Snooze) -> WakeOutcome {
    let local = row.snoozed_mailbox.is_empty();
    let holder = if local { &row.from_mailbox } else { &row.snoozed_mailbox };
    let found = match b.find_message_id(holder, &row.message_id) {
        Ok(f) => f,
        Err(e) => return WakeOutcome::Transient(fail_text(&e)),
    };
    let Found::Here(handles) = found else { return WakeOutcome::NotFound };
    let Some(handle) = handles.first() else { return WakeOutcome::NotFound };
    // Unread where it sleeps: the flag travels with the move.
    let unseen = b.unsee_found(holder, handle);
    if local {
        return unseen.map_or_else(|e| WakeOutcome::Transient(fail_text(&e)), |()| WakeOutcome::Woken);
    }
    match b.move_found(&row.snoozed_mailbox, handle, &row.from_mailbox) {
        Ok(()) => {
            // An archived message's file goes back with it.
            if crate::archive::moved_by_id(shared, &row.account_id, &row.snoozed_mailbox, &row.from_mailbox, &row.message_id).is_err() {
                shared.log(&format!("[snooze] {}: the archive did not follow", row.account_id));
            }
            WakeOutcome::Woken
        }
        Err(e) => WakeOutcome::Transient(fail_text(&e)),
    }
}

fn fail_text(e: &Fail) -> String {
    match e {
        Fail::Code(code, _) => code.as_str().to_string(),
        Fail::Gone => "account gone".into(),
        Fail::Closing => "closing".into(),
    }
}

/// The rows being woken now, by id: the worker, a background run and an undo never wake the same
/// row twice. Each claims a row only for its own wake, so an undo never waits behind the network
/// work of another row (a pass holds one claim at a time, and the set's lock only for the insert).
static WAKING: std::sync::Mutex<std::collections::BTreeSet<String>> = std::sync::Mutex::new(std::collections::BTreeSet::new());
static WOKEN: std::sync::Condvar = std::sync::Condvar::new();

/// A row's claim, released on drop.
struct Claim(String);

impl Claim {
    /// The row's claim, or `None` while another holds it.
    fn take(id: &str) -> Option<Claim> {
        let mut held = WAKING.lock().unwrap_or_else(|e| e.into_inner());
        held.insert(id.to_string()).then(|| Claim(id.to_string()))
    }

    /// The row's claim, once whoever holds it lets go.
    fn wait(id: &str) -> Claim {
        let mut held = WAKING.lock().unwrap_or_else(|e| e.into_inner());
        while held.contains(id) {
            held = WOKEN.wait(held).unwrap_or_else(|e| e.into_inner());
        }
        held.insert(id.to_string());
        Claim(id.to_string())
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        WAKING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
        WOKEN.notify_all();
    }
}

/// A snoozed message, for the phone's own reminder at its wake time (iOS schedules one local
/// notification per row, so the user hears of it on time even when the OS gives the app no
/// background run then; the move back happens at the next run or launch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeReminder {
    pub id: String,
    pub account_id: String,
    pub account_email: String,
    /// Where it goes back to, as the list stores folders.
    pub folder: String,
    /// Unix ms.
    pub wake_at: i64,
    pub subject: String,
    /// The sender's name, else address.
    pub from: String,
}

fn exists(shared: &Shared, sql: &str, params: impl rusqlite::Params) -> bool {
    shared
        .net_log
        .read(|c| c.query_row(sql, params, |r| r.get(0)).map_err(|e| e.to_string()))
        .unwrap_or_else(|e| {
            shared.log(&format!("[snooze] read: {e}"));
            false
        })
}

/// Some message sleeps: the OS should keep giving the app background runs.
pub(crate) fn waiting(shared: &Shared) -> bool {
    exists(shared, "SELECT EXISTS(SELECT 1 FROM snoozes WHERE state = 'snoozed')", [])
}

/// Some row is due at `now`.
pub(crate) fn has_due(shared: &Shared, now: i64) -> bool {
    exists(shared, "SELECT EXISTS(SELECT 1 FROM snoozes WHERE state = 'snoozed' AND MAX(wake_at, retry_at) <= ?1)", [now])
}

/// The phone's own side table beside core's `snoozes` in `app.db`: each row's subject and sender
/// as the list showed them when snoozed (the list drops the message as it moves), for the
/// reminder. Rows whose snooze ended are dropped as reminders are read.
fn notes_table(c: &rusqlite::Connection) -> Result<(), String> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS snooze_notes (id TEXT PRIMARY KEY, subject TEXT NOT NULL, sender TEXT NOT NULL) WITHOUT ROWID;")
        .map_err(|e| e.to_string())
}

/// Every sleeping row's reminder, soonest first, with the subject and sender kept when it was
/// snoozed.
pub(crate) fn reminders(shared: &Shared) -> Vec<SnoozeReminder> {
    let rows = shared.net_log.read(|c| {
        notes_table(c)?;
        c.execute("DELETE FROM snooze_notes WHERE id NOT IN (SELECT id FROM snoozes WHERE state = 'snoozed')", [])
            .map_err(|e| e.to_string())?;
        let rows = store::list(c, None)?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows.into_iter().filter(|r| r.state == "snoozed") {
            let note: Option<(String, String)> = c
                .query_row("SELECT subject, sender FROM snooze_notes WHERE id = ?1", [&r.id], |x| Ok((x.get(0)?, x.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?;
            out.push((r, note.unwrap_or_default()));
        }
        Ok(out)
    });
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => {
            shared.log(&format!("[snooze] read: {e}"));
            return Vec::new();
        }
    };
    rows.into_iter()
        .map(|(r, (subject, from))| {
            let email: String = shared
                .read(|c| c.query_row("SELECT email FROM accounts WHERE id = ?1", [&r.account_id], |x| x.get(0)).optional())
                .ok()
                .flatten()
                .unwrap_or_default();
            SnoozeReminder { id: r.id, account_id: r.account_id, account_email: email, folder: r.from_mailbox, wake_at: r.wake_at, subject, from }
        })
        .collect()
}

impl Engine {
    /// What the phone schedules for each sleeping message ([`SnoozeReminder`]).
    pub fn snooze_reminders(&self) -> Vec<SnoozeReminder> {
        reminders(self.shared())
    }
}

/// A due row's claim for this pass, or `None` when an undo holds it or it woke since the pass
/// read it: then it is not this pass's.
fn still_due(shared: &Shared, r: &store::Snooze) -> Option<Claim> {
    let claim = Claim::take(&r.id)?;
    let row = shared.net_log.read(|c| store::get(c, &r.id)).ok().flatten()?;
    (row.state != "woken").then_some(claim)
}

/// Wakes every row due at `now`; how many woke.
pub(crate) fn wake_due(shared: &Shared, now: i64) -> usize {
    let Ok(rows) = shared.net_log.read(|c| store::due(c, now)) else { return 0 };
    let mut woke = 0;
    let mut by_account: std::collections::BTreeMap<String, Vec<store::Snooze>> = Default::default();
    for r in rows {
        by_account.entry(r.account_id.clone()).or_default().push(r);
    }
    for (account, rows) in by_account {
        if shared.is_closing() {
            break;
        }
        let mut b = match backend::open(shared, &account) {
            Ok(b) => b,
            Err(Fail::Gone) => {
                for r in &rows {
                    let Some(_claim) = still_due(shared, r) else { continue };
                    let _ = shared.net_log.read(|c| store::record_outcome(c, &r.id, &WakeOutcome::NotFound, now).map(|_| ()));
                }
                continue;
            }
            // Offline, signed out or the keychain locked: never counted, tried again later.
            Err(e) => {
                for r in &rows {
                    let Some(_claim) = still_due(shared, r) else { continue };
                    let _ = shared.net_log.read(|c| store::record_outcome(c, &r.id, &WakeOutcome::Wait(fail_text(&e)), now).map(|_| ()));
                }
                continue;
            }
        };
        for r in &rows {
            let Some(_claim) = still_due(shared, r) else { continue };
            let outcome = wake_row(shared, b.as_mut(), r);
            if matches!(outcome, WakeOutcome::Woken) {
                woke += 1;
            }
            let state = shared.net_log.read(|c| store::record_outcome(c, &r.id, &outcome, now));
            if state.is_ok_and(|s| s == "woken") {
                shared.emit(crate::events::SNOOZE_WOKEN, json!({ "id": r.id, "accountId": r.account_id }));
            }
        }
    }
    woke
}

/// The wake worker's thread: a pass now (catch-up after a launch) and every half minute after,
/// holding the engine weakly and ending with it.
pub(crate) fn start(shared: &Arc<Shared>) {
    let weak: Weak<Shared> = Arc::downgrade(shared);
    let spawned = std::thread::Builder::new().name("mv-engine-snooze".into()).spawn(move || {
        crate::sync::background_qos();
        loop {
            match weak.upgrade() {
                Some(s) if !s.is_closing() => {
                    wake_due(&s, now_ms());
                }
                _ => return,
            }
            for _ in 0..EVERY.as_secs() {
                std::thread::sleep(Duration::from_secs(1));
                match weak.upgrade() {
                    Some(s) if !s.is_closing() => {}
                    _ => return,
                }
            }
        }
    });
    if let Err(e) = spawned {
        shared.log(&format!("[snooze] worker: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mock_imap::{Mailbox, Message};
    use std::time::Instant;

    fn rows(e: &Engine, account: &str, folder: &str) -> Vec<i64> {
        e.read(|c| {
            let mut st = c.prepare("SELECT uid FROM messages WHERE account_id = ?1 AND folder = ?2 AND COALESCE(local_deleted, 0) = 0")?;
            let r = st.query_map((account, folder), |r| r.get::<_, i64>(0))?;
            r.collect()
        })
        .unwrap()
    }

    #[test]
    fn snoozes_into_the_snoozed_folder_and_wakes_back_unread() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, "From: a@example.test\r\nSubject: later\r\nMessage-ID: <z1@x>\r\n\r\nhi\r\n".to_string()).with_internal_ms(now - 1000));
        mb.add(Message::new(2, "From: a@example.test\r\nSubject: no id\r\n\r\nhi\r\n".to_string()).with_internal_ms(now - 1000));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let a = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &a, None);

        assert!(e.rpc("mobile.snooze.create", json!({ "accountId": a, "folder": "INBOX", "uids": [1], "wakeAt": now - 1 })).is_err(), "past");
        let v = e.rpc("mobile.snooze.create", json!({ "accountId": a, "folder": "INBOX", "uids": [1, 2], "wakeAt": now + 60_000 })).unwrap();
        assert_eq!((v["snoozed"].clone(), v["skipped"].clone()), (json!(1), json!(1)));
        // The rows made, as desktop's `snooze.create` answers each: real ids, for its undo.
        let made = v["rows"].as_array().unwrap();
        assert_eq!(made.len(), 1);
        assert_eq!((made[0]["accountId"].as_str(), made[0]["fromMailbox"].as_str(), made[0]["snoozedMailbox"].as_str()), (Some(a.as_str()), Some("INBOX"), Some("Snoozed")));
        assert_eq!((made[0]["messageId"].clone(), made[0]["wakeAt"].clone(), made[0]["state"].clone()), (json!("<z1@x>"), json!(now + 60_000), json!("snoozed")));
        assert!(made[0]["id"].as_str().unwrap().starts_with("snz_"));
        assert_eq!(e.rpc("mobile.snooze.list", json!({})).unwrap(), json!([made[0]]));
        assert_eq!(e.rpc("mobile.snooze.list", json!({ "accountId": "other" })).unwrap(), json!([]));
        assert_eq!(rows(&e, &a, "INBOX"), [2], "the snoozed message leaves the list at once");
        let snoozed = e.read(|c| c.query_row("SELECT count(*) FROM folders WHERE account_id = ?1 AND path = 'Snoozed'", [&a], |r| r.get::<_, i64>(0))).unwrap();
        assert_eq!(snoozed, 1, "the Snoozed folder is made and listed");

        let until = Instant::now() + Duration::from_secs(20);
        while crate::actions::has_pending(e.shared(), Some(&a)) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        let r = e.snooze_reminders();
        assert_eq!(r.len(), 1, "one reminder per snoozed message");
        assert_eq!((r[0].account_id.as_str(), r[0].folder.as_str(), r[0].wake_at), (a.as_str(), "INBOX", now + 60_000));
        assert_eq!((r[0].subject.as_str(), r[0].from.as_str(), r[0].account_email.as_str()), ("later", "a@example.test", "u@example.test"));
        assert!(e.wants_background(), "a waiting snooze asks the OS for runs");
        assert!(!has_due(e.shared(), now) && has_due(e.shared(), now + 61_000));
        assert_eq!(wake_due(e.shared(), now), 0, "not due yet");
        assert_eq!(wake_due(e.shared(), now + 61_000), 1);
        assert_eq!(wake_due(e.shared(), now + 62_000), 0, "woken once");
        assert!(e.snooze_reminders().is_empty(), "a woken row has no reminder left");
        assert!(!waiting(e.shared()));

        crate::sync::sync_now_for_test(e.shared(), &a, Some("INBOX"));
        let back = e.read(|c| {
            c.query_row("SELECT seen FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND message_id = '<z1@x>'", [&a], |r| r.get::<_, i64>(0))
        });
        assert_eq!(back.unwrap(), 0, "back in INBOX, unread");
    }

    /// A server that will not host a Snoozed folder: desktop's local snooze, on the phone.
    #[test]
    fn a_server_without_a_snoozed_folder_snoozes_in_place() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        for (uid, id) in [(1, "l1"), (2, "l2")] {
            mb.add(Message::new(uid, format!("From: a@example.test\r\nSubject: {id}\r\nMessage-ID: <{id}@x>\r\n\r\nhi\r\n")).with_internal_ms(now - 1000).with_flags(&["\\Seen"]));
        }
        // Neither "Snoozed" nor "INBOX.Snoozed" may be made.
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        server.mutate(|s| s.personal_namespace = Some("Elsewhere.".into()));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let a = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &a, None);
        let v = e.rpc("mobile.snooze.create", json!({ "accountId": a, "folder": "INBOX", "uids": [1, 2], "wakeAt": now + 60_000 })).unwrap();
        assert_eq!((v["snoozed"].clone(), v["rows"][0]["snoozedMailbox"].clone()), (json!(2), json!("")));
        assert_eq!(rows(&e, &a, "INBOX"), [1, 2], "nothing moved: the page holds them out of its list");

        // The undo only ends its row; the wake marks its message unread where it is.
        assert_eq!(e.rpc("mobile.snooze.cancel", json!({ "id": v["rows"][0]["id"] })).unwrap()["state"], "woken");
        assert_eq!(wake_due(e.shared(), now + 61_000), 1);
        crate::sync::sync_now_for_test(e.shared(), &a, Some("INBOX"));
        let seen: Vec<(i64, i64)> = e
            .read(|c| {
                let mut st = c.prepare("SELECT uid, seen FROM messages WHERE account_id = ?1 AND folder = 'INBOX' ORDER BY uid")?;
                let r = st.query_map([&a], |r| Ok((r.get(0)?, r.get(1)?)))?;
                r.collect()
            })
            .unwrap();
        assert_eq!(seen, [(1, 1), (2, 0)]);
    }

    /// Desktop's undo of a snooze (`snooze.cancel`): the message comes back now, by the row's id.
    #[test]
    fn cancel_brings_the_message_back_now() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, "From: a@example.test\r\nSubject: undo\r\nMessage-ID: <u1@x>\r\n\r\nhi\r\n".to_string()).with_internal_ms(now - 1000));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let a = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &a, None);
        let v = e.rpc("mobile.snooze.create", json!({ "accountId": a, "folder": "INBOX", "uids": [1], "wakeAt": now + 3_600_000 })).unwrap();
        let id = v["rows"][0]["id"].as_str().unwrap().to_string();
        // Undo at once, likely before the move reached the server: refused while it is queued (the
        // row stays to wake, and the undo is tried again), else done. Either way the message ends
        // up back in INBOX below, never left in Snoozed with its row ended.
        let row = match e.rpc("mobile.snooze.cancel", json!({ "id": id })) {
            Ok(row) => row,
            Err(err) => {
                assert_eq!(err.code(), "INTERNAL");
                assert_eq!(e.rpc("mobile.snooze.list", json!({})).unwrap()[0]["state"], "snoozed");
                let until = Instant::now() + Duration::from_secs(20);
                while crate::actions::has_pending(e.shared(), Some(&a)) && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(50));
                }
                e.rpc("mobile.snooze.cancel", json!({ "id": id })).unwrap()
            }
        };
        assert_eq!((row["id"].as_str(), row["state"].as_str()), (Some(id.as_str()), Some("woken")));
        assert_eq!(e.rpc("mobile.snooze.list", json!({})).unwrap(), json!([]));
        assert_eq!(e.rpc("mobile.snooze.cancel", json!({ "id": id })).unwrap()["state"], "woken", "a woken row answers as it is");
        assert_eq!(e.rpc("mobile.snooze.cancel", json!({ "id": "nope" })).unwrap_err().code(), "INVALID");
        crate::sync::sync_now_for_test(e.shared(), &a, Some("INBOX"));
        let back = e.read(|c| c.query_row("SELECT count(*) FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND message_id = '<u1@x>'", [&a], |r| r.get::<_, i64>(0)));
        assert_eq!(back.unwrap(), 1, "back in INBOX");
    }

    #[test]
    fn a_background_run_wakes_a_due_snooze() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, "From: a@example.test\r\nSubject: bg\r\nMessage-ID: <bg1@x>\r\n\r\nhi\r\n".to_string()).with_internal_ms(now - 1000));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let a = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &a, None);
        e.rpc("mobile.settings.set", json!({ "backgroundDownload": false })).unwrap();
        e.rpc("mobile.snooze.create", json!({ "accountId": a, "folder": "INBOX", "uids": [1], "wakeAt": now + 60_000 })).unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        while crate::actions::has_pending(e.shared(), Some(&a)) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        // The time came while the app was away.
        e.shared().net_log.read(|c| c.execute("UPDATE snoozes SET wake_at = ?1", [now - 1]).map(|_| ()).map_err(|e| e.to_string())).unwrap();
        assert!(has_due(e.shared(), now_ms()));
        e.background_fetch(Duration::from_secs(20)).unwrap();
        assert!(!waiting(e.shared()), "the run woke it");
        crate::sync::sync_now_for_test(e.shared(), &a, Some("INBOX"));
        let back = e.read(|c| c.query_row("SELECT count(*) FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND message_id = '<bg1@x>'", [&a], |r| r.get::<_, i64>(0)));
        assert_eq!(back.unwrap(), 1, "back in INBOX");
    }
}
