//! Snooze on the phone: desktop's Snooze (SnoozePicker.jsx, services/workflows/snooze.js, daemon
//! `snooze_worker.rs`) over the engine's own queue.
//!
//! `mobile.snooze.create {accountId, folder, uids, wakeAt}` -> `{snoozed, skipped}`: online only
//! (the Snoozed folder is made on the server first, core `ensure_snoozed_mailbox`), then each
//! message with a Message-ID moves there through the action queue (`actions.rs`, so the list and
//! the replay hold as for any move) and gets one row in the phone's core `app.db` (`snoozes`, core
//! `app_db::snooze`, the desktop's table). A message without a Message-ID cannot be found again and
//! is skipped. IMAP accounts only, as on desktop's worker (Graph has no wake; JMAP not yet here).
//! `wakeAt` must be in the future.
//!
//! The worker (`start`) wakes due rows while the engine runs, and catches up on launch: each
//! message is found in the Snoozed folder by its exact Message-ID, marked unread there (flags
//! travel with a move) and moved back where it came from. Gone from the Snoozed folder (moved
//! or deleted elsewhere) ends the row quietly; a failure backs off (`record_outcome`). A woken
//! message shows in its folder with the next sync of that folder.

use crate::actions::Kind;
use crate::backend::{self, Found, FolderRow};
use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use crate::sync::Fail;
use mailvault_core::app_db::snooze::{self as store, WakeOutcome};
use mailvault_core::clock::now_ms;
use serde::Deserialize;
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
        Err(Fail::Code(code, why)) => {
            shared.log(&format!("[snooze] {}: {}", p.account_id, code.as_str()));
            if why.contains(mailvault_core::imap::SNOOZE_FOLDER_REFUSED) || why.contains("not supported") {
                return Err(RpcError::Invalid("snooze is not available for this account".into()));
            }
            return Err(internal(code.as_str()));
        }
    };
    if snoozed == p.folder {
        return Err(RpcError::Invalid("already snoozed".into()));
    }
    let ids: Vec<(u32, String)> = engine
        .read(|c| {
            let mut st = c.prepare_cached("SELECT message_id FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
            let mut out = Vec::new();
            for uid in &p.uids {
                let mid: Option<String> = st.query_row((&p.account_id, &p.folder, uid), |r| r.get(0)).ok();
                if let Some(m) = mid.filter(|m| !m.trim().is_empty()) {
                    out.push((*uid, m));
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    let skipped = p.uids.len() - ids.len();
    if ids.is_empty() {
        return Ok(json!({ "snoozed": 0, "skipped": skipped }));
    }
    let uids: Vec<u32> = ids.iter().map(|(u, _)| *u).collect();
    crate::actions::apply(engine, json!({ "accountId": p.account_id, "folder": p.folder, "uids": uids, "kind": "move", "target": snoozed }))?;
    shared
        .net_log
        .read(|c| {
            for (_, mid) in &ids {
                store::insert(c, &new_id(), &p.account_id, &p.folder, &snoozed, None, mid, p.wake_at)?;
            }
            Ok(())
        })
        .map_err(RpcError::Internal)?;
    Ok(json!({ "snoozed": ids.len(), "skipped": skipped }))
}

/// One due row's wake.
fn wake_row(b: &mut dyn backend::Backend, row: &store::Snooze) -> WakeOutcome {
    let found = match b.find_message_id(&row.snoozed_mailbox, &row.message_id) {
        Ok(f) => f,
        Err(e) => return WakeOutcome::Transient(fail_text(&e)),
    };
    let Found::Here(handles) = found else { return WakeOutcome::NotFound };
    let Some(handle) = handles.first() else { return WakeOutcome::NotFound };
    // Unread where it sleeps: the flag travels with the move (IMAP uids only).
    if let Ok(uid) = handle.parse::<u32>() {
        let _ = b.apply(&FolderRow::new(&row.snoozed_mailbox, None), Kind::Unseen, &[uid], None, None, &mut || Ok(()));
    }
    match b.move_found(&row.snoozed_mailbox, handle, &row.from_mailbox) {
        Ok(()) => WakeOutcome::Woken,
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
                    let _ = shared.net_log.read(|c| store::record_outcome(c, &r.id, &WakeOutcome::NotFound, now).map(|_| ()));
                }
                continue;
            }
            // Offline, signed out or the keychain locked: never counted, tried again later.
            Err(e) => {
                for r in &rows {
                    let _ = shared.net_log.read(|c| store::record_outcome(c, &r.id, &WakeOutcome::Wait(fail_text(&e)), now).map(|_| ()));
                }
                continue;
            }
        };
        for r in &rows {
            let outcome = wake_row(b.as_mut(), r);
            if matches!(outcome, WakeOutcome::Woken) {
                woke += 1;
            }
            let _ = shared.net_log.read(|c| store::record_outcome(c, &r.id, &outcome, now).map(|_| ()));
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
        assert_eq!(v, json!({ "snoozed": 1, "skipped": 1 }));
        assert_eq!(rows(&e, &a, "INBOX"), [2], "the snoozed message leaves the list at once");
        let snoozed = e.read(|c| c.query_row("SELECT count(*) FROM folders WHERE account_id = ?1 AND path = 'Snoozed'", [&a], |r| r.get::<_, i64>(0))).unwrap();
        assert_eq!(snoozed, 1, "the Snoozed folder is made and listed");

        let until = Instant::now() + Duration::from_secs(20);
        while crate::actions::has_pending(e.shared(), Some(&a)) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(wake_due(e.shared(), now), 0, "not due yet");
        assert_eq!(wake_due(e.shared(), now + 61_000), 1);
        assert_eq!(wake_due(e.shared(), now + 62_000), 0, "woken once");

        crate::sync::sync_now_for_test(e.shared(), &a, Some("INBOX"));
        let back = e.read(|c| {
            c.query_row("SELECT seen FROM messages WHERE account_id = ?1 AND folder = 'INBOX' AND message_id = '<z1@x>'", [&a], |r| r.get::<_, i64>(0))
        });
        assert_eq!(back.unwrap(), 0, "back in INBOX, unread");
    }
}
