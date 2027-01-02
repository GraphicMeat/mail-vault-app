//! Scheduled Send RPCs. The queue lives in `app.db`
//! (`mailvault_core::app_db::scheduled`); this layer builds the frozen `.eml`
//! at schedule time, writes it into the account's vault `Scheduled` mailbox
//! (`.eml` first, row second — an orphan `.eml` is a stale draft, a row
//! pointing at a uid that was never written is unrepairable), and wakes
//! `scheduled_send_worker` on anything that changes what it should do next.
use crate::custody as daemon_custody;
use crate::account_lifecycle::AccountStamp;
use crate::handlers::common::{self, blocking, done, opt_str_arg, str_arg, u64_arg, vault_root, with_mailbox_write};
use crate::ipc::{self, RpcResponse};
use crate::scheduled_send_worker;
use crate::state::DaemonState;
use mailvault_core::app_db::{self, scheduled};
use mailvault_core::custody::cache as sql_cache;
use mailvault_core::imap::ImapConfig;
use mailvault_core::smtp::{self, OutgoingEmail};
use mailvault_core::vault_files;
use serde_json::{json, Value};
use std::sync::Arc;

/// Same early-return shape `vault_files.rs` uses for its required-arg
/// extractors: an `Err(RpcResponse)` here returns straight out of `route`.
macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

/// The mailbox every frozen schedule lives in — one name, not a param: it is
/// an implementation detail of how this app stores its own drafts, not
/// something the caller chooses.
pub(crate) const MAILBOX: &str = "Scheduled";
const DRAFT_FLAGS: [&str; 3] = ["archived", "seen", "draft"];
/// What `update` answers when an edit arrives for a row that is no longer
/// waiting, and `cancel` for a row being or already sent. The app maps the
/// `E_` code to its catalog (`tErr`).
const NOT_EDITABLE: &str = "E_SCHEDULED_NOT_EDITABLE: This scheduled email is already being sent or is no longer scheduled";

fn account_arg(id: &Value, params: &Value) -> Result<ImapConfig, RpcResponse> {
    params
        .get("account")
        .and_then(|v| serde_json::from_value::<ImapConfig>(v.clone()).ok())
        .ok_or_else(|| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, "Missing or invalid account".to_string()))
}

/// serde's own reason rides along ("missing field `content`"): without it a
/// malformed payload read only as "Missing or invalid email".
fn email_arg(id: &Value, params: &Value) -> Result<OutgoingEmail, RpcResponse> {
    let invalid = |why: String| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, why);
    let email = params.get("email").ok_or_else(|| invalid("Missing email".to_string()))?;
    serde_json::from_value::<OutgoingEmail>(email.clone()).map_err(|e| invalid(format!("Invalid email: {e}")))
}

fn json_of<T: serde::Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// What `insert`/the envelope-replace branch of `update` store in the
/// `envelope` column: `smtp::FrozenEnvelope`'s four fields, flattened, plus
/// the subject (the Scheduled folder's rows show it), the Sent-folder append target and the follow-up reminder asked for at
/// schedule time (days, 0 = none) — see `scheduled_send_worker::StoredEnvelope`,
/// the reader.
fn envelope_json(account: &ImapConfig, email: &OutgoingEmail, sent_mailbox: Option<&str>, reminder: &Reminder) -> String {
    json!({
        "from": account.from_address(),
        "to": email.to,
        "cc": email.cc.clone().unwrap_or_default(),
        "bcc": email.bcc.clone().unwrap_or_default(),
        "subject": email.subject,
        "sentMailbox": sent_mailbox,
        "remindDays": reminder.days,
        "ownAddresses": reminder.own_addresses,
    })
    .to_string()
}

/// The follow-up reminder a schedule asks for: `remindDays` (0 = none) and
/// the addresses the message is the user's under (`follow_up.create`'s).
#[derive(Debug, Default, Clone)]
pub(crate) struct Reminder {
    days: u64,
    own_addresses: Vec<String>,
}

/// `remindDays` (absent or not a number reads as none) and `ownAddresses`.
fn reminder_arg(params: &Value) -> Reminder {
    Reminder {
        days: params.get("remindDays").and_then(Value::as_u64).unwrap_or(0),
        own_addresses: crate::handlers::follow_up::own_addresses_arg(params),
    }
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "scheduled.list" => {
            let account_id = opt_str_arg(params, "accountId");
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || app_db::with(&state.app_dir, |c| json_of(scheduled::list(c, account_id.as_deref())?)))
                    .await
                    .and_then(|r| r),
            )
        }

        "scheduled.create" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let original = match state.account_lifecycle.capture(&account_id) {
                Ok(stamp) => stamp,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let account = req!(account_arg(&id, params));
            let mut email = req!(email_arg(&id, params));
            if let Err(e) = crate::handlers::smime::equip(state, &mut email).await {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
            }
            let local_time = req!(str_arg(&id, params, "localTime"));
            let tz = req!(str_arg(&id, params, "tz"));
            let fire_at = req!(u64_arg(&id, params, "fireAt")) as i64;
            let sent_mailbox = opt_str_arg(params, "sentMailbox");
            let reminder = reminder_arg(params);
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || create(&state, original, &account_id, &account, &email, &local_time, &tz, fire_at, sent_mailbox.as_deref(), &reminder))
                    .await
                    .and_then(|r| r),
            )
        }

        "scheduled.update" => {
            let row_id = req!(str_arg(&id, params, "id"));
            let rebuild = if params.get("account").is_some() || params.get("email").is_some() {
                let mut email = req!(email_arg(&id, params));
                if let Err(e) = crate::handlers::smime::equip(state, &mut email).await {
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
                }
                Some((req!(account_arg(&id, params)), email, opt_str_arg(params, "sentMailbox"), reminder_arg(params)))
            } else {
                None
            };
            let reschedule = match (opt_str_arg(params, "localTime"), opt_str_arg(params, "tz"), params.get("fireAt").and_then(Value::as_u64))
            {
                (Some(local_time), Some(tz), Some(fire_at)) => Some((local_time, tz, fire_at as i64)),
                _ => None,
            };
            let state = Arc::clone(state);
            done(id, blocking(move || update(&state, &row_id, rebuild, reschedule)).await.and_then(|r| r))
        }

        "scheduled.cancel" => {
            let row_id = req!(str_arg(&id, params, "id"));
            let state = Arc::clone(state);
            done(id, blocking(move || cancel(&state, &row_id)).await.and_then(|r| r))
        }

        "scheduled.send_now" => {
            let row_id = req!(str_arg(&id, params, "id"));
            send_now(state, &row_id, id.clone()).await
        }

        "scheduled.suggest_tz" => {
            let address = req!(str_arg(&id, params, "address"));
            let state = Arc::clone(state);
            done(id, blocking(move || suggest_tz(&state, address.trim())).await)
        }

        _ => return None,
    })
}

/// Write a frozen message under a free uid of `mailbox`.
fn freeze(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, raw: &[u8]) -> Result<u32, String> {
    let taken = common::listed_uids(state, account_id, mailbox);
    with_mailbox_write(state, account_id, mailbox, |root| {
        // No-clobber: a copy written since the listing keeps its uid.
        let mut uid = vault_files::free_local_uid(&taken, 0);
        while !vault_files::store(&state.vault_registry, root, account_id, mailbox, uid, raw, &DRAFT_FLAGS.map(String::from), false)? {
            uid = vault_files::free_local_uid(&taken, uid + 1);
        }
        Ok(uid)
    })
}

fn create(
    state: &Arc<DaemonState>,
    original: AccountStamp,
    account_id: &str,
    account: &ImapConfig,
    email: &OutgoingEmail,
    local_time: &str,
    tz: &str,
    fire_at: i64,
    sent_mailbox: Option<&str>,
    reminder: &Reminder,
) -> Result<Value, String> {
    let built = smtp::build_draft_mime(account, email)?;
    let _permit = state.account_lifecycle.try_commit(&[original]).map_err(|_| "errors.keychainBusy".to_owned())?;

    // The .eml first, the row second (Global constraint, restated in the
    // plan): an orphan .eml is just a stale draft, a row over a uid that was
    // never written is a permanent failure the user cannot repair.
    // The write nudges the index through the registry's change hook.
    let uid = freeze(state, account_id, MAILBOX, &built.raw_rfc2822)?;
    #[cfg(test)]
    let _create_done = tests::schedule_pause(&state.app_dir);

    let row_id = uuid::Uuid::new_v4().to_string();
    let envelope = envelope_json(account, email, sent_mailbox, reminder);
    app_db::with(&state.app_dir, |c| scheduled::insert(c, &row_id, account_id, MAILBOX, uid, &envelope, local_time, tz, fire_at))?;

    state.scheduled_send.wake();
    let row = app_db::with(&state.app_dir, |c| scheduled::get(c, &row_id))?
        .ok_or_else(|| "row vanished after insert".to_string())?;
    json_of(row)
}

/// Reschedule and/or replace the frozen message. Either half is optional —
/// `rebuild` writes a new `.eml` under a uid of its own, then moves the row
/// to it with its envelope in one commit (a crash or a failed write in between
/// must never pair the new text with the old recipients), `reschedule` changes
/// `local_time`/`tz`/`fire_at` — and a caller may pass both in one call.
///
/// A rebuild is someone saving an edited scheduled email, which may have
/// fired while they typed. It holds the worker's own in-flight claim from the
/// status check to the last write, so the worker cannot start sending half
/// way through, and it refuses a row the worker holds or has already moved on
/// from: a fresh `.eml` under a `sent` row is a message that never goes out
/// behind a reply that says it was saved.
fn update(
    state: &Arc<DaemonState>,
    row_id: &str,
    rebuild: Option<(ImapConfig, OutgoingEmail, Option<String>, Reminder)>,
    reschedule: Option<(String, String, i64)>,
) -> Result<Value, String> {
    let _claim = if rebuild.is_some() {
        Some(state.scheduled_send.claim(row_id).ok_or_else(|| NOT_EDITABLE.to_string())?)
    } else {
        None
    };
    let existing = app_db::with(&state.app_dir, |c| scheduled::get(c, row_id))?
        .ok_or_else(|| format!("No scheduled send {row_id}"))?;
    // Only a row still waiting to fire is edited or rescheduled. An
    // `uncertain` one may have gone out (Retry or Discard only), and a new
    // time would leave it a row that never fires; a cancelled one has no
    // frozen message left to send.
    if !matches!(existing.status.as_str(), "queued" | "failed") {
        return Err(NOT_EDITABLE.to_string());
    }
    let original = if rebuild.is_some() || reschedule.is_some() {
        Some(state.account_lifecycle.capture(&existing.account_id).map_err(|_| "errors.keychainBusy".to_owned())?)
    } else { None };
    let built = rebuild.as_ref().map(|(account, email, _, _)| smtp::build_draft_mime(account, email)).transpose()?;
    let _permit = original.map(|stamp| state.account_lifecycle.try_commit(&[stamp]).map_err(|_| "errors.keychainBusy".to_owned())).transpose()?;
    let rebuilt = match rebuild {
        Some((account, email, sent_mailbox, reminder)) => {
            let built = built.expect("rebuild was prepared before admission");
            let uid = freeze(state, &existing.account_id, &existing.mailbox, &built.raw_rfc2822)?;
            Some((uid, envelope_json(&account, &email, sent_mailbox.as_deref(), &reminder)))
        }
        None => None,
    };
    #[cfg(test)]
    let _update_done = rebuilt.as_ref().and_then(|_| tests::schedule_pause(&state.app_dir));
    let written = app_db::with(&state.app_dir, |c| {
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        if let Some((uid, envelope)) = &rebuilt {
            tx.execute("UPDATE scheduled_sends SET envelope = ?2, uid = ?3 WHERE id = ?1", rusqlite::params![row_id, envelope, uid])
                .map_err(|e| e.to_string())?;
        }
        if let Some((local_time, tz, fire_at)) = &reschedule {
            scheduled::update_schedule(&tx, row_id, local_time, tz, *fire_at)?;
        }
        tx.commit().map_err(|e| e.to_string())
    });
    // The copy the row does not point at goes: the old one, or the new one of an edit that was not saved.
    if let Some((uid, _)) = rebuilt {
        if let Ok(Some(now)) = app_db::with(&state.app_dir, |c| scheduled::get(c, row_id)) {
            let unused = if now.uid == uid { existing.uid } else { uid };
            let _ = with_mailbox_write(state, &existing.account_id, &existing.mailbox, |root| {
                vault_files::delete(&state.vault_registry, root, &existing.account_id, &existing.mailbox, unused)
            });
        }
    }
    written?;

    state.scheduled_send.wake();
    let row = app_db::with(&state.app_dir, |c| scheduled::get(c, row_id))?
        .ok_or_else(|| "row vanished during update".to_string())?;
    json_of(row)
}

/// Mark cancelled and remove the frozen `.eml`, under the worker's in-flight
/// claim like an edit (`update`): a row being sent, or already sent, is
/// refused, never relabelled `cancelled` over a message that went out (and
/// the app, told it was cancelled, would schedule a second copy). A row
/// already cancelled, or gone, is Ok, so a retried cancel is harmless.
/// Best-effort on the file: a previous cancel that failed midway through
/// leaves nothing there to remove, and that is not this call's problem.
pub(crate) fn cancel(state: &Arc<DaemonState>, row_id: &str) -> Result<Value, String> {
    let Some(_claim) = state.scheduled_send.claim(row_id) else {
        return Err(NOT_EDITABLE.to_string());
    };
    let Some(row) = app_db::with(&state.app_dir, |c| scheduled::get(c, row_id))? else {
        return Ok(Value::Null);
    };
    match row.status.as_str() {
        "cancelled" => return Ok(Value::Null),
        "sending" | "sent" => return Err(NOT_EDITABLE.to_string()),
        _ => {}
    }
    let original = state.account_lifecycle.capture(&row.account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let _permit = state.account_lifecycle.try_commit(&[original]).map_err(|_| "errors.keychainBusy".to_owned())?;
    let _ = with_mailbox_write(state, &row.account_id, &row.mailbox, |root| {
        Ok(vault_files::delete(&state.vault_registry, root, &row.account_id, &row.mailbox, row.uid).unwrap_or(false))
    });
    #[cfg(test)]
    let _cancel_done = tests::schedule_pause(&state.app_dir);
    app_db::with(&state.app_dir, |c| scheduled::cancel(c, row_id))?;
    Ok(Value::Null)
}

/// A `queued` or `failed` row whose message may have gone out another way
/// (an edited copy sent now and cut off after DATA) becomes `uncertain` with
/// `why`, under the worker's claim like `cancel`: never fired on its own,
/// Retry or Discard in the Scheduled folder. `Ok(false)` when the row is in
/// another state, gone, or held by the worker. The frozen `.eml` stays for
/// Retry.
pub(crate) fn mark_uncertain(state: &Arc<DaemonState>, row_id: &str, why: &str) -> Result<bool, String> {
    let Some(_claim) = state.scheduled_send.claim(row_id) else {
        return Ok(false);
    };
    let Some(row) = app_db::with(&state.app_dir, |c| scheduled::get(c, row_id))? else {
        return Ok(false);
    };
    if !matches!(row.status.as_str(), "queued" | "failed") {
        return Ok(false);
    }
    app_db::with(&state.app_dir, |c| scheduled::set_status(c, row_id, "uncertain", why))?;
    Ok(true)
}

/// Facts for the app's timezone suggestion for a recipient, not a zone:
/// picking one needs `Intl`'s DST rules, which live in the app. Each half is
/// best-effort on its own, so a closed custody store (a vault mid-move) still
/// answers with the remembered zone, and an unknown address is all nulls,
/// never an error. No `@`, no lookup: an empty address would LIKE-match
/// every row.
fn suggest_tz(state: &Arc<DaemonState>, address: &str) -> Value {
    let lookup = address.contains('@');
    let clock = lookup
        .then(|| {
            vault_root(state).and_then(|_| daemon_custody::with_conn(state, |c| sql_cache::sender_clock(c, address))).ok().flatten()
        })
        .flatten();
    let remembered =
        lookup.then(|| app_db::with(&state.app_dir, |c| scheduled::last_tz_for(c, address)).ok().flatten()).flatten();
    json!({
        "headerOffsetMinutes": clock.map(|(offset, _)| offset),
        "headerDateMs": clock.and_then(|(_, at)| at),
        "rememberedTz": remembered,
    })
}

/// Fire immediately, through `scheduled_send_worker::attempt_row` — the exact
/// same send path the periodic worker uses, not a second one that could
/// drift from it.
async fn send_now(state: &Arc<DaemonState>, row_id: &str, id: Value) -> RpcResponse {
    let app_dir = state.app_dir.clone();
    let lookup_id = row_id.to_string();
    let row = match blocking(move || app_db::with(&app_dir, |c| scheduled::get(c, &lookup_id))).await {
        Ok(Ok(Some(row))) => row,
        Ok(Ok(None)) => return RpcResponse::error(id, ipc::INVALID_PARAMS, format!("No scheduled send {row_id}")),
        Ok(Err(e)) | Err(e) => return RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
    };
    // `uncertain` (it may have gone out) is sent again only from here: the
    // user's Retry, after checking Sent.
    if !matches!(row.status.as_str(), "queued" | "failed" | "uncertain") {
        return RpcResponse::error(id, ipc::INVALID_PARAMS, format!("Cannot send a schedule that is {}", row.status));
    }
    let original = match state.account_lifecycle.capture(&row.account_id) {
        Ok(stamp) => stamp,
        Err(_) => return RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy"),
    };
    // The worker's row claim holds this same original stamp through
    // prompt-capable preparation. It admits once, then resets failed tries
    // and enters the sending gate under one semantic owner.
    if let Err(e) = scheduled_send_worker::attempt_row_explicit(state, &row, original).await {
        return RpcResponse::error(id, ipc::INTERNAL_ERROR, e);
    }

    let app_dir = state.app_dir.clone();
    let final_id = row.id.clone();
    match blocking(move || app_db::with(&app_dir, |c| scheduled::get(c, &final_id))).await {
        Ok(Ok(Some(updated))) => match json_of(updated) {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        Ok(Ok(None)) => RpcResponse::error(id, ipc::INTERNAL_ERROR, "row vanished after send".to_string()),
        Ok(Err(e)) | Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::clock::now_ms;
    use mock_imap::{MockImap, Scenario};
    use serde_json::json;

    static SCHEDULE_GATES: crate::test_gates::Gates<std::path::PathBuf, crate::test_gates::DoneGate> = crate::test_gates::Gates::new();
    pub(super) fn schedule_pause(path: &std::path::Path) -> Option<crate::credentials::TestTaskDone> {
        SCHEDULE_GATES.pause_done(path)
    }
    struct SchedulePause {
        release: Option<std::sync::mpsc::Sender<()>>,
        entered: std::sync::mpsc::Receiver<()>,
        done: Option<std::sync::mpsc::Receiver<()>>,
    }
    impl SchedulePause {
        fn arm(state: &Arc<DaemonState>) -> Self {
            let (notice, release, finished) = SCHEDULE_GATES.hold_done(state.app_dir.clone());
            Self { release: Some(release), entered: notice, done: Some(finished) }
        }
        fn entered(&self) { self.entered.recv_timeout(std::time::Duration::from_secs(5)).expect("actual schedule file stored"); }
        fn finish(&mut self) {
            self.release.take();
            self.done.take().unwrap().recv_timeout(std::time::Duration::from_secs(5)).expect("actual schedule child completed");
        }
    }
    impl Drop for SchedulePause {
        fn drop(&mut self) {
            self.release.take();
            if let Some(done) = self.done.take() {
                if done.recv_timeout(std::time::Duration::from_secs(5)).is_err() { std::process::abort(); }
            }
        }
    }

    fn lifecycle_lease(id: &str) -> crate::account_workflows::AccountLease {
        crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: [id.to_owned()].into(), ..Default::default() },
        )
    }

    fn st() -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-scheduled-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"acc1"},{"id":"acc2"},{"id":"acct1"}]"#).unwrap();
        let s = DaemonState::for_test(dir.clone(), dir, true);
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        s
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_local_schedule_compound_child_drains() {
        let s = st();
        let pause = SchedulePause::arm(&s);
        let (handled, handled_rx) = std::sync::mpsc::channel();
        let st = Arc::clone(&s);
        let waiter = tokio::spawn(async move {
            let _ = handled.send(route(&st, "scheduled.create", &create_params("acc1"), json!(1)).await.unwrap());
        });
        pause.entered();
        drop(waiter);
        let mut claim = Some(s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap());
        let premature = tokio::time::timeout(std::time::Duration::from_millis(50),
            claim.as_mut().unwrap().wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5))).await;
        let retired_early = if let Ok(Ok(drained)) = premature {
            claim.as_mut().unwrap().mark_effects_started(drained).unwrap();
            let _ = std::fs::remove_dir_all(s.data_dir.join("Maildir").join("acc1"));
            claim.take().unwrap().finish_retired().unwrap();
            true
        } else { false };
        let mut pause = pause;
        pause.finish();
        let response = handled_rx.recv_timeout(std::time::Duration::from_secs(5)).expect("detached schedule handler completed");
        let row = response.result.expect("admitted schedule returns a row");
        let id = row["id"].as_str().unwrap();
        let stored = app_db::with(&s.app_dir, |c| scheduled::get(c, id)).unwrap().unwrap();
        if !retired_early {
            let mut remaining = claim.take().unwrap();
            let drained = remaining.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            remaining.mark_effects_started(drained).unwrap();
            remaining.finish_retired().unwrap();
        }
        let b = route(&s, "scheduled.create", &create_params("acc2"), json!(1)).await.unwrap();
        assert!(b.result.is_some(), "B schedules while A closes: {:?}", b.error);
        assert!(!retired_early,
            "retirement drained while schedule file-to-row child was parked; late row={} status={}", stored.id, stored.status);
        assert_eq!(stored.status, "queued");
    }

    #[tokio::test]
    async fn p3_retired_schedule_update_cancel_refuse_before_mutation() {
        let s = st();
        let edit = call(&s, "scheduled.create", create_params("acc1")).await;
        let cancel = call(&s, "scheduled.create", create_params("acc1")).await;
        let edit_id = edit["id"].as_str().unwrap().to_owned();
        let cancel_id = cancel["id"].as_str().unwrap().to_owned();
        let cancel_uid = cancel["uid"].as_u64().unwrap() as u32;
        let edit_before = app_db::with(&s.app_dir, |c| scheduled::get(c, &edit_id)).unwrap().unwrap();
        let mut claim = s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();

        let updated = route(&s, "scheduled.update", &json!({
            "id": edit_id, "localTime": "2026-10-02T09:00", "tz":"Europe/Vilnius", "fireAt": 9_999_999_999_998i64,
        }), json!(1)).await.unwrap();
        let cancelled = route(&s, "scheduled.cancel", &json!({"id":cancel_id}), json!(1)).await.unwrap();
        let edit_after = app_db::with(&s.app_dir, |c| scheduled::get(c, &edit_id)).unwrap().unwrap();
        let cancel_after = app_db::with(&s.app_dir, |c| scheduled::get(c, &cancel_id)).unwrap().unwrap();
        let file_exists = vault_files::exists(&s.data_dir, "acc1", MAILBOX, cancel_uid);
        let b = route(&s, "scheduled.create", &create_params("acc2"), json!(1)).await.unwrap();
        assert!(b.result.is_some(), "B remains schedulable: {:?}", b.error);
        assert!(updated.error.is_some() && cancelled.error.is_some()
            && edit_after.fire_at == edit_before.fire_at && cancel_after.status == "queued" && file_exists,
            "retired schedule update/cancel changed row or file: before_fire={} after_fire={} cancel_status={} file_exists={} update={updated:?} cancel={cancelled:?}",
            edit_before.fire_at, edit_after.fire_at, cancel_after.status, file_exists);
    }

    #[tokio::test]
    async fn p3_retired_send_now_refuses_before_attempt_reset() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = crate::credentials::TestEnvRestore::capture();
        let s = st();
        let server = serve_acc1(&s);
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_owned();
        app_db::with(&s.app_dir, |c| {
            c.execute("UPDATE scheduled_sends SET status = 'failed', attempts = ?2 WHERE id = ?1",
                rusqlite::params![id, scheduled::MAX_ATTEMPTS]).map(|_| ()).map_err(|e| e.to_string())
        }).unwrap();
        let before = stored(&s, &id);
        let mut claim = s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();

        let retry = route(&s, "scheduled.send_now", &json!({"id":id}), json!(1)).await.unwrap();
        let after = stored(&s, &id);
        let b = route(&s, "scheduled.create", &create_params("acc2"), json!(1)).await.unwrap();
        assert!(b.result.is_some(), "B remains schedulable: {:?}", b.error);
        assert!(retry.error.is_some() && after.attempts == before.attempts
            && after.status == before.status && after.fire_at == before.fire_at
            && server.sent_messages().is_empty(),
            "retired send_now reset attempts or sent bytes: before={before:?} after={after:?} sent={} response={retry:?}",
            server.sent_messages().len());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_admitted_schedule_update_child_drains() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_owned();
        let pause = SchedulePause::arm(&s);
        let (handled, handled_rx) = std::sync::mpsc::channel();
        let st = Arc::clone(&s);
        let waiter = tokio::spawn(async move {
            let params = json!({"id": id, "account": account_json(), "email": {
                "to":"partner@example.com", "subject":"Edited", "text":"changed body"
            }, "remindDays":7});
            let _ = handled.send(route(&st, "scheduled.update", &params, json!(1)).await.unwrap());
        });
        pause.entered();
        drop(waiter);
        let mut claim = Some(s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap());
        let premature = tokio::time::timeout(std::time::Duration::from_millis(50),
            claim.as_ref().unwrap().wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5))).await;
        let retired_early = if let Ok(Ok(drained)) = premature {
            claim.as_mut().unwrap().mark_effects_started(drained).unwrap();
            claim.take().unwrap().finish_retired().unwrap();
            true
        } else { false };
        let mut pause = pause;
        pause.finish();
        let response = handled_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(response.result.is_some(), "admitted edit completes: {:?}", response.error);
        if !retired_early {
            let mut remaining = claim.take().unwrap();
            let drained = remaining.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            remaining.mark_effects_started(drained).unwrap();
            remaining.finish_retired().unwrap();
        }
        let stored = app_db::with(&s.app_dir, |c| scheduled::get(c, row["id"].as_str().unwrap())).unwrap().unwrap();
        assert!(!retired_early, "schedule update row changed after premature retirement: {}", stored.envelope);
        assert!(stored.envelope.contains("\"remindDays\":7"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_admitted_schedule_cancel_child_drains() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_owned();
        let pause = SchedulePause::arm(&s);
        let (handled, handled_rx) = std::sync::mpsc::channel();
        let st = Arc::clone(&s);
        let waiter = tokio::spawn(async move {
            let _ = handled.send(route(&st, "scheduled.cancel", &json!({"id":id}), json!(1)).await.unwrap());
        });
        pause.entered();
        drop(waiter);
        let mut claim = Some(s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap());
        let premature = tokio::time::timeout(std::time::Duration::from_millis(50),
            claim.as_ref().unwrap().wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5))).await;
        let retired_early = if let Ok(Ok(drained)) = premature {
            claim.as_mut().unwrap().mark_effects_started(drained).unwrap();
            claim.take().unwrap().finish_retired().unwrap();
            true
        } else { false };
        let mut pause = pause;
        pause.finish();
        let response = handled_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(response.result.is_some(), "admitted cancel completes: {:?}", response.error);
        if !retired_early {
            let mut remaining = claim.take().unwrap();
            let drained = remaining.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            remaining.mark_effects_started(drained).unwrap();
            remaining.finish_retired().unwrap();
        }
        let stored = app_db::with(&s.app_dir, |c| scheduled::get(c, row["id"].as_str().unwrap())).unwrap().unwrap();
        assert!(!retired_early, "schedule cancel row changed after premature retirement: {}", stored.status);
        assert_eq!(stored.status, "cancelled");
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> Value {
        let resp = route(s, method, &params, json!(1)).await.expect("routed");
        resp.result.unwrap_or_else(|| panic!("{method} failed: {:?}", resp.error))
    }

    fn account_json() -> Value {
        json!({"email": "luke@mock.test", "imapHost": "imap.mock.test"})
    }

    fn email_json() -> Value {
        json!({"to": "partner@example.com", "subject": "Later", "text": "body"})
    }

    fn create_params(account_id: &str) -> Value {
        json!({
            "accountId": account_id,
            "account": account_json(),
            "email": email_json(),
            "localTime": "2026-10-01T09:00",
            "tz": "Europe/Vilnius",
            "fireAt": 9_999_999_999_999i64,
        })
    }

    /// Registration guard, same reason `tags.rs`'s equivalent test gives: a
    /// module never wired into `server::handle_request` answers "Unknown
    /// method" to an app that otherwise looks entirely healthy.
    #[tokio::test]
    async fn the_routes_are_reachable_through_the_servers_dispatch() {
        let s = st();
        let resp = crate::test_support::handle_request_for_test(&s, "scheduled.list", json!({})).await;
        assert!(resp.result.is_some(), "scheduled.list is not routed: {:?}", resp.error);
        let resp = crate::test_support::handle_request_for_test(&s, "scheduled.suggest_tz", json!({"address": "x@example.com"})).await;
        assert!(resp.result.is_some(), "scheduled.suggest_tz is not routed: {:?}", resp.error);
    }

    #[tokio::test]
    async fn create_writes_the_eml_before_the_row_and_lists_it_queued() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        assert_eq!(row["status"], json!("queued"));
        assert_eq!(row["accountId"], json!("acc1"));
        assert_eq!(row["mailbox"], json!("Scheduled"));
        let uid = row["uid"].as_u64().unwrap() as u32;
        assert!(
            mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid),
            "the frozen .eml must exist once the row does"
        );

        let listed = call(&s, "scheduled.list", json!({"accountId": "acc1"})).await;
        assert_eq!(listed.as_array().unwrap().len(), 1);
        assert_eq!(listed[0]["id"], row["id"]);
    }

    #[tokio::test]
    async fn cancel_marks_the_row_cancelled_and_removes_the_frozen_eml() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let uid = row["uid"].as_u64().unwrap() as u32;
        let id = row["id"].as_str().unwrap().to_string();

        call(&s, "scheduled.cancel", json!({"id": id})).await;

        let stored = mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::scheduled::get(c, &id))
            .unwrap()
            .expect("the row itself is kept, only marked cancelled");
        assert_eq!(stored.status, "cancelled");
        assert!(
            !mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid),
            "a cancelled row's frozen .eml must be removed"
        );
    }

    /// Cancel is checked like an edit: a row already sending or sent, or one
    /// the worker holds, is refused with the edit's code and left as it was.
    /// Relabelling it `cancelled` hid a message that went out, and let the
    /// app schedule a second copy beside it.
    #[tokio::test]
    async fn cancel_refuses_a_row_that_is_sending_sent_or_held_by_the_worker() {
        let s = st();
        for status in ["sending", "sent"] {
            let row = call(&s, "scheduled.create", create_params("acc1")).await;
            let id = row["id"].as_str().unwrap().to_string();
            let uid = row["uid"].as_u64().unwrap() as u32;
            mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::scheduled::set_status(c, &id, status, "")).unwrap();

            let resp = route(&s, "scheduled.cancel", &json!({"id": id}), json!(1)).await.expect("routed");
            let err = resp.error.unwrap_or_else(|| panic!("cancel of a {status} row must be refused")).message;
            assert!(err.starts_with("E_SCHEDULED_NOT_EDITABLE:"), "{err}");
            assert_eq!(stored(&s, &id).status, status);
            assert!(frozen_bytes(&s, uid).is_some(), "a refused cancel must not remove the .eml");
        }

        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;
        let held = s.scheduled_send.claim(&id).expect("free");
        let resp = route(&s, "scheduled.cancel", &json!({"id": id}), json!(1)).await.expect("routed");
        assert!(resp.error.expect("refused while claimed").message.starts_with("E_SCHEDULED_NOT_EDITABLE:"));
        assert_eq!(stored(&s, &id).status, "queued");
        assert!(frozen_bytes(&s, uid).is_some());
        drop(held);

        call(&s, "scheduled.cancel", json!({"id": id})).await;
        assert_eq!(stored(&s, &id).status, "cancelled");
        assert!(s.scheduled_send.claim(&id).is_some(), "a cancel must release the claim when it is done");
    }

    /// The app retries a cancel after a create that failed (an edit moved to
    /// another account cancels its old row first): the second one is Ok.
    #[tokio::test]
    async fn cancelling_a_cancelled_row_again_is_a_quiet_no_op() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        call(&s, "scheduled.cancel", json!({"id": id})).await;
        call(&s, "scheduled.cancel", json!({"id": id})).await;
        assert_eq!(stored(&s, &id).status, "cancelled");
    }

    #[tokio::test]
    async fn cancelling_an_unknown_id_is_a_quiet_no_op() {
        let s = st();
        let result = route(&s, "scheduled.cancel", &json!({"id": "nope"}), json!(1)).await.expect("routed");
        assert!(result.result.is_some(), "an already-gone row is not an error: {:?}", result.error);
    }

    /// The mock server cannot pretend to be a second daemon process — this
    /// test proves `send_now` calls the same worker path a restart's
    /// catch-up pass would, by giving it nothing BUT what a restart would
    /// have: an account resolved via `credentials::resolve_account_credentials`
    /// (the `MAILVAULT_TEST_CREDENTIALS` file bypass here), not the `account`
    /// object `scheduled.create` was given.
    #[tokio::test]
    async fn create_then_send_now_delivers_and_cleans_up() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1(&s);

        let mut params = create_params("acc1");
        params["sentMailbox"] = json!("Sent");
        let row = call(&s, "scheduled.create", params).await;
        let uid = row["uid"].as_u64().unwrap() as u32;
        let id = row["id"].as_str().unwrap().to_string();

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;

        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        // The two PLAINTEXT vars are deliberately NOT removed. They are
        // process-global, and this is the only test in the daemon binary that
        // ever cleared them — every other one (`handlers::smtp`, `imap`,
        // `archive`, `restore`, `migration`, `mail_search`, `sync_engine`,
        // `server`, `idle_watch`) only ever sets them, and none of them takes
        // `test_env_lock`. So clearing them here yanked loopback TLS relaxation
        // out from under whichever of those happened to be running in parallel,
        // and the four `handlers::smtp` tests failed with the RPC erroring out.
        // Green alone, red in the suite, and only once the test count crossed
        // some scheduling threshold. Leaving them set is harmless: they only
        // relax TLS for loopback, inside this test binary, and every other test
        // wants them set anyway.

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        assert_eq!(server.sent_messages().len(), 1, "commands: {:?}", server.smtp_commands());
        assert!(
            !mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid),
            "a sent row's frozen .eml must be removed"
        );
    }

    /// A reminder asked for at schedule time is recorded once the message
    /// goes out, under the Message-ID the recipient's reply will name: the
    /// one in the sent bytes. A schedule without one records nothing.
    #[tokio::test]
    async fn a_scheduled_send_with_a_reminder_records_it_when_it_goes_out() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1(&s);
        let mut params = create_params("acc1");
        params["sentMailbox"] = json!("Sent");
        params["remindDays"] = json!(3);
        params["ownAddresses"] = json!(["alias@mock.test"]);
        let with = call(&s, "scheduled.create", params).await;
        let plain = call(&s, "scheduled.create", create_params("acc1")).await;
        call(&s, "scheduled.send_now", json!({"id": with["id"]})).await;
        call(&s, "scheduled.send_now", json!({"id": plain["id"]})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        let rows = mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::follow_up::list(c, None)).unwrap();
        assert_eq!(rows.len(), 1, "only the schedule that asked for one");
        let sent_ids: Vec<String> =
            server.sent_messages().iter().filter_map(|m| mailvault_core::maildir::message_id_in(m)).map(|id| format!("<{id}>")).collect();
        assert_eq!(sent_ids.len(), 2);
        assert!(sent_ids.contains(&rows[0].message_id), "keyed on a sent id: {sent_ids:?} vs {}", rows[0].message_id);
        assert_eq!(rows[0].account_id, "acc1");
        assert_eq!(rows[0].subject, "Later");
        assert_eq!(rows[0].recipients, "partner@example.com");
        assert_eq!(rows[0].sent_mailbox, "Sent");
        assert_eq!(rows[0].own_addresses, vec!["alias@mock.test", "luke@mock.test"], "the schedule's addresses and the From it went out under");
        assert_eq!(rows[0].remind_at - rows[0].sent_at, 3 * 24 * 60 * 60 * 1000);
    }

    /// An edit saved over a scheduled email keeps the reminder it carries.
    #[tokio::test]
    async fn an_edit_carries_the_reminder_into_the_stored_envelope() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let mut edit = json!({"id": row["id"], "account": account_json(), "email": email_json(), "remindDays": 7});
        call(&s, "scheduled.update", edit.clone()).await;
        let stored = mailvault_core::app_db::with(&s.app_dir, |c| scheduled::get(c, row["id"].as_str().unwrap())).unwrap().unwrap();
        let envelope: Value = serde_json::from_str(&stored.envelope).unwrap();
        assert_eq!(envelope["remindDays"], json!(7));
        edit.as_object_mut().unwrap().remove("remindDays");
        call(&s, "scheduled.update", edit).await;
        let stored = mailvault_core::app_db::with(&s.app_dir, |c| scheduled::get(c, row["id"].as_str().unwrap())).unwrap().unwrap();
        let envelope: Value = serde_json::from_str(&stored.envelope).unwrap();
        assert_eq!(envelope["remindDays"], json!(0), "turned off in the edit");
    }

    /// The Scheduled folder names each email by its subject, the edited one's after an edit.
    #[tokio::test]
    async fn a_scheduled_row_carries_its_subject() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let subject = |row: &Value| serde_json::from_str::<Value>(row["envelope"].as_str().unwrap()).unwrap()["subject"].clone();
        assert_eq!(subject(&row), email_json()["subject"]);
        let mut email = email_json();
        email["subject"] = json!("Edited");
        let row = call(&s, "scheduled.update", json!({"id": row["id"], "account": account_json(), "email": email})).await;
        assert_eq!(subject(&row), json!("Edited"));
    }

    /// Retry on a row that failed by using up its tries must really try
    /// again. Reschedule and Edit give a row a fresh count, but they are
    /// Premium: for a free user Retry is the only way out, and it went
    /// straight back to `failed` without sending.
    #[tokio::test]
    async fn send_now_retries_a_row_that_failed_on_its_last_try() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1(&s);

        let mut params = create_params("acc1");
        params["sentMailbox"] = json!("Sent");
        let row = call(&s, "scheduled.create", params).await;
        let id = row["id"].as_str().unwrap().to_string();
        mailvault_core::app_db::with(&s.app_dir, |c| {
            c.execute(
                "UPDATE scheduled_sends SET status = 'failed', attempts = ?2 WHERE id = ?1",
                rusqlite::params![id, mailvault_core::app_db::scheduled::MAX_ATTEMPTS],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        assert_eq!(server.sent_messages().len(), 1, "commands: {:?}", server.smtp_commands());
    }

    /// A due row over SMTP whose connection is cut after DATA (the server took
    /// it, the reply never came) may have gone out: `uncertain`, the frozen
    /// .eml kept, never sent again by the worker. Only the user's Retry sends
    /// it once more.
    #[tokio::test]
    async fn a_scheduled_send_cut_off_after_data_is_uncertain_and_never_resent() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1_with(&s, Scenario::new().smtp_drop_after_data("SCHEDULED-CUT-AFTER-DATA"));
        let mut params = create_params("acc1");
        params["email"]["text"] = json!("SCHEDULED-CUT-AFTER-DATA");
        params["fireAt"] = json!(now_ms() - 1_000);
        let row = call(&s, "scheduled.create", params).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;

        crate::scheduled_send_worker::process_due(&s).await;
        let after = stored(&s, &id);
        assert_eq!(after.status, "uncertain", "row: {after:?}");
        assert_eq!(after.attempts, 1);
        assert_eq!(server.sent_messages().len(), 1, "the server took it once");
        assert!(mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid), "the frozen copy stays for Retry");

        // The worker passes it by however often it runs.
        crate::scheduled_send_worker::process_due(&s).await;
        crate::scheduled_send_worker::process_due(&s).await;
        assert_eq!(server.sent_messages().len(), 1, "an uncertain row is never sent again on its own");
        assert_eq!(stored(&s, &id).status, "uncertain");

        // Retry is the user's resend: it goes out once more.
        let retried = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(retried["status"], json!("uncertain"), "the same cut: {retried:?}");
        assert_eq!(retried["attempts"], json!(1), "a retry starts a fresh count");
        assert_eq!(server.sent_messages().len(), 2, "one more, on the user's word");
    }

    /// An edited scheduled email sent now instead (`compose.send` with
    /// `cancelScheduledId`), cut off after DATA: it may have gone out, so the
    /// row it replaces goes `uncertain` with it (Retry or Discard in the
    /// Scheduled folder) and never fires on its own as a second copy.
    #[tokio::test]
    async fn an_uncertain_send_of_an_edited_row_leaves_the_row_uncertain_and_unsent() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1_with(&s, Scenario::new().smtp_drop_after_data("EDITED-CUT-AFTER-DATA"));
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;

        let account = json!({
            "email": "luke@mock.test", "password": "hunter2",
            "imapHost": server.host(), "imapPort": server.port(),
            "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecure": false,
        });
        let email = json!({"to": "partner@example.com", "subject": "Later, edited", "text": "EDITED-CUT-AFTER-DATA"});
        let staged = crate::test_support::handle_request_for_test(&s, "compose.stage", json!({
            "accountId": "acc1", "account": account, "email": email, "mailbox": "Sent", "snippet": "x", "hasAttachments": false,
        })).await.result.expect("staged");
        let reply = crate::test_support::handle_request_for_test(&s, "compose.send", json!({
            "accountId": "acc1", "account": account, "email": email,
            "mailbox": staged["mailbox"], "uid": staged["uid"], "messageId": staged["messageId"],
            "snippet": "x", "hasAttachments": false, "cancelScheduledId": id,
        })).await.result.expect("answered");
        assert_eq!(reply["mayHaveSent"], json!(true), "{reply}");
        assert_eq!(server.sent_messages().len(), 1);

        let after = stored(&s, &id);
        assert_eq!(after.status, "uncertain", "the replaced row must not stay queued: {after:?}");
        assert!(!after.last_error.is_empty(), "it says why: {after:?}");
        assert!(mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid), "the frozen copy stays for Retry");

        // Due now: the worker still passes it by.
        mailvault_core::app_db::with(&s.app_dir, |c| scheduled::push_fire_at(c, &id, now_ms() - 1_000)).unwrap();
        crate::scheduled_send_worker::process_due(&s).await;
        crate::scheduled_send_worker::process_due(&s).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(server.sent_messages().len(), 1, "the recipient gets it once");
        assert_eq!(stored(&s, &id).status, "uncertain");
    }

    /// A reschedule-only edit of an `uncertain` row is refused: the status
    /// would stay `uncertain` under a new time, a row that never fires. Only
    /// a `queued` or `failed` row is rescheduled.
    #[tokio::test]
    async fn a_reschedule_of_an_uncertain_row_is_refused() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        mailvault_core::app_db::with(&s.app_dir, |c| scheduled::set_status(c, &id, "uncertain", "cut off")).unwrap();
        let before = stored(&s, &id);

        let params = json!({"id": id, "localTime": "2026-10-02T10:00", "tz": "Europe/Vilnius", "fireAt": 9_999_999_999_998i64});
        let resp = route(&s, "scheduled.update", &params, json!(1)).await.expect("routed");
        let err = resp.error.expect("a reschedule of an uncertain row must be refused").message;
        assert!(err.starts_with("E_SCHEDULED_NOT_EDITABLE:"), "{err}");
        let after = stored(&s, &id);
        assert_eq!((after.status.as_str(), after.fire_at), ("uncertain", before.fire_at));
    }

    /// A row refused before DATA (550 at RCPT) proved nothing went out: it
    /// takes the retry ladder as before, queued again after its wait.
    #[tokio::test]
    async fn a_scheduled_send_refused_before_data_is_queued_again() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1_with(&s, Scenario::new().smtp_refuse("refused-rcpt"));
        let mut params = create_params("acc1");
        params["email"]["to"] = json!("refused-rcpt@example.com");
        params["fireAt"] = json!(now_ms() - 1_000);
        let row = call(&s, "scheduled.create", params).await;
        let id = row["id"].as_str().unwrap().to_string();

        crate::scheduled_send_worker::process_due(&s).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        let after = stored(&s, &id);
        assert_eq!(after.status, "queued", "row: {after:?}");
        assert_eq!(after.attempts, 1);
        assert!(after.fire_at > now_ms(), "backed off: {after:?}");
        assert!(server.sent_messages().is_empty());
    }

    /// A row a crash left `sending` may have gone out: at start it becomes
    /// `uncertain`, and the worker never sends it.
    #[tokio::test]
    async fn a_scheduled_row_a_crash_left_sending_opens_uncertain_and_is_not_sent() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = serve_acc1(&s);
        let mut params = create_params("acc1");
        params["fireAt"] = json!(now_ms() - 1_000);
        let row = call(&s, "scheduled.create", params).await;
        let id = row["id"].as_str().unwrap().to_string();
        mailvault_core::app_db::with(&s.app_dir, |c| scheduled::set_status(c, &id, "sending", "")).unwrap();

        crate::scheduled_send_worker::mark_crash_left_uncertain(&s);
        crate::scheduled_send_worker::process_due(&s).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(stored(&s, &id).status, "uncertain");
        assert!(server.sent_messages().is_empty(), "a crash-left send is never replayed");
    }

    /// A locked keychain is the user's to fix, not the row's failure: the row
    /// stays queued, keeps its tries and its due time, so `keychain.retry`'s
    /// wake sends it the moment the user unlocks.
    #[tokio::test]
    async fn a_blocked_keychain_leaves_the_row_queued_with_its_tries() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let before = mailvault_core::app_db::with(&s.app_dir, |c| scheduled::get(c, &id)).unwrap().unwrap();

        // A read that fails without answering, while the gate says the
        // keychain is waiting on the user.
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", s.app_dir.join("missing-credentials.json"));
        crate::credentials::GATE.block("scheduled-test-item", "locked");
        let _ = route(&s, "scheduled.send_now", &json!({"id": id}), json!(1)).await;
        // Cleared before any assert: a panic with the process-global gate
        // still blocked would turn other tests' credential failures into
        // Offline too.
        crate::credentials::GATE.clear("scheduled-test-item");
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        let after = mailvault_core::app_db::with(&s.app_dir, |c| scheduled::get(c, &id)).unwrap().unwrap();
        assert_eq!(after.status, "queued", "row: {after:?}");
        assert_eq!(after.attempts, before.attempts, "a blocked keychain must not burn a try");
        assert_eq!(after.fire_at, before.fire_at, "left due, so the unlock's wake sends it at once");
        assert!(after.last_error.contains("credentials"), "row: {after:?}");
    }

    /// A mock server that `acc1` resolves to through the
    /// `MAILVAULT_TEST_CREDENTIALS` file bypass. The caller holds
    /// `test_env_lock` and removes that var when done.
    fn serve_acc1(s: &Arc<DaemonState>) -> MockImap {
        serve_acc1_with(s, Scenario::new())
    }

    fn serve_acc1_with(s: &Arc<DaemonState>, scenario: Scenario) -> MockImap {
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let server = MockImap::start(scenario.mailbox(mock_imap::state::Mailbox::new("Sent")));

        let creds_path = s.app_dir.join("credentials.json");
        let account_json = json!({
            "email": "luke@mock.test",
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "smtpHost": server.host(),
            "smtpPort": server.smtp_port(),
            "smtpSecure": false,
        })
        .to_string();
        let mut blob = std::collections::HashMap::new();
        blob.insert("acc1".to_string(), account_json);
        std::fs::write(&creds_path, serde_json::to_string(&blob).unwrap()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &creds_path);
        server
    }

    // ── Graph (Outlook.com signed in with Microsoft) ────────────────────────

    const GRAPH_EMAIL: &str = "leia@outlook.test";

    /// `acc1` as an Outlook.com account on the Graph transport, resolved
    /// through the `MAILVAULT_TEST_CREDENTIALS` file bypass: a Graph token, no
    /// SMTP server. `extra` is merged into the stored record (refresh token,
    /// expiry). The caller holds `test_env_lock` and removes the var when done.
    fn graph_acc1(s: &Arc<DaemonState>, extra: Value) {
        let mut record = json!({
            "email": GRAPH_EMAIL,
            "imapHost": "outlook.office365.com",
            "authType": "oauth2",
            "oauth2Provider": "microsoft",
            "oauth2Transport": "graph",
            "oauth2AccessToken": "graph-token-stored",
        });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            record[k] = v;
        }
        let creds_path = s.app_dir.join("credentials.json");
        let blob: std::collections::HashMap<String, String> = [("acc1".to_string(), record.to_string())].into();
        std::fs::write(&creds_path, serde_json::to_string(&blob).unwrap()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &creds_path);
    }

    /// A row for the Graph account, Bcc and all, frozen by `scheduled.create`.
    async fn graph_row(s: &Arc<DaemonState>, subject: &str) -> (String, u32) {
        let mut params = create_params("acc1");
        params["account"] = json!({"email": GRAPH_EMAIL, "imapHost": "outlook.office365.com", "oauth2Transport": "graph"});
        params["email"] = json!({"to": "partner@example.com", "bcc": "Hidden Person <hidden@example.com>", "subject": subject, "text": "body"});
        let row = call(s, "scheduled.create", params).await;
        (row["id"].as_str().unwrap().to_string(), row["uid"].as_u64().unwrap() as u32)
    }

    fn decoded_mime(body: &str) -> String {
        use base64::Engine;
        String::from_utf8_lossy(&base64::engine::general_purpose::STANDARD.decode(body.trim()).unwrap_or_default()).into_owned()
    }

    /// A scheduled email from an Outlook.com account goes out through Graph's
    /// sendMail, never SMTP, with the Bcc the frozen bytes left out (they
    /// keep it in the envelope) put back into the MIME.
    #[tokio::test]
    async fn a_graph_row_is_sent_through_graph_with_its_bcc() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let s = st();
        graph_acc1(&s, json!({}));
        let (id, uid) = graph_row(&s, "Graph later").await;

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert!(requests[0].path.ends_with("/me/sendMail"), "{}", requests[0].path);
        assert_eq!(requests[0].headers.get("authorization").map(String::as_str), Some("Bearer graph-token-stored"));
        let mime = decoded_mime(&requests[0].body);
        assert!(mime.contains("Subject: Graph later"), "{mime}");
        let headers = mime.split("\r\n\r\n").next().unwrap_or("");
        let bcc: Vec<_> = headers.split("\r\n").filter(|l| l.to_ascii_lowercase().starts_with("bcc:")).collect();
        assert_eq!(bcc.len(), 1, "{mime}");
        assert!(bcc[0].contains("hidden@example.com"), "{mime}");
        assert!(
            !mailvault_core::vault_files::exists(&s.data_dir, "acc1", "Scheduled", uid),
            "a sent row's frozen .eml must be removed"
        );
    }

    /// What Graph's refusals do to a row: a sign-in Graph will not take, and a
    /// sender it will not send as, end the row at once (no retry can fix
    /// them); throttling and a server fault leave it queued for another try.
    /// None of them reads as the SMTP "Authentication failed" of the report.
    #[tokio::test]
    async fn graph_refusals_end_the_row_or_leave_it_for_a_retry() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let err = |code: &str| json!({"error": {"code": code, "message": "refused"}}).to_string();
        let cases = [
            (401, err("InvalidAuthenticationToken"), "failed", "Sign in to this account again"),
            (403, err("ErrorAccessDenied"), "failed", "Sign in to this account again"),
            (403, err("ErrorSendAsDenied"), "failed", "refused to send as"),
            (429, err("ApplicationThrottled"), "queued", "429"),
            (500, err("InternalServerError"), "queued", "500"),
        ];
        let _graph = crate::handlers::graph::test_graph_mock_with(cases.iter().map(|(st, body, _, _)| (*st, body.clone())).collect());
        let s = st();
        graph_acc1(&s, json!({}));
        let mut seen = Vec::new();
        for (status, _, want_status, want_text) in &cases {
            let (id, _) = graph_row(&s, &format!("refused {status}")).await;
            let row = call(&s, "scheduled.send_now", json!({"id": id})).await;
            seen.push((status, row["status"].clone(), row["attempts"].clone(), row["lastError"].as_str().unwrap_or("").to_string(), *want_status, *want_text));
        }
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(crate::handlers::graph::test_graph_requests().len(), cases.len(), "one request per row, no retry inside a send");
        for (status, got_status, attempts, last_error, want_status, want_text) in seen {
            assert_eq!(got_status, json!(want_status), "{status}: {last_error}");
            assert_eq!(attempts, json!(1), "{status}");
            assert!(last_error.contains(want_text), "{status}: {last_error}");
            assert!(!last_error.contains("Authentication failed for"), "{status}: {last_error}");
        }
    }

    /// The worker sends with the token the keychain holds, and the app only
    /// refreshes it while it is open: a row due after a night with the app
    /// closed found an expired one. A token near its expiry is refreshed first,
    /// with the Graph scopes the account was signed in with.
    #[tokio::test]
    async fn a_graph_row_with_an_expired_token_is_sent_with_a_fresh_one() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let _tokens = crate::handlers::oauth2::test_token_mock(vec![(
            200,
            json!({"access_token": "graph-token-fresh", "refresh_token": "rt-next", "expires_in": 3600}).to_string(),
        )]);
        let s = st();
        graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": 1_000_000_000_000i64}));
        let (id, _) = graph_row(&s, "Graph after the night").await;

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        let posts = crate::handlers::oauth2::test_token_posts();

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        assert_eq!(posts.len(), 1, "one refresh: {posts:?}");
        let field = |k: &str| url::form_urlencoded::parse(posts[0].as_bytes()).find(|(n, _)| n == k).map(|(_, v)| v.to_string());
        assert_eq!(field("grant_type").as_deref(), Some("refresh_token"));
        assert_eq!(field("refresh_token").as_deref(), Some("rt-graph"));
        assert!(field("scope").is_some_and(|s| s.contains("Mail.Send") && s.contains("Mail.ReadWrite")), "{:?}", field("scope"));
        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert_eq!(requests[0].headers.get("authorization").map(String::as_str), Some("Bearer graph-token-fresh"));
    }

    /// A token still good for more than the margin is used as it is: no
    /// refresh round trip for every scheduled send.
    #[tokio::test]
    async fn a_graph_row_with_a_good_token_is_sent_without_a_refresh() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let _tokens = crate::handlers::oauth2::test_token_mock(Vec::new());
        let s = st();
        let in_an_hour = mailvault_core::clock::now_ms() + mailvault_core::clock::HOUR_MS;
        graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": in_an_hour}));
        let (id, _) = graph_row(&s, "Graph soon").await;

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        assert!(crate::handlers::oauth2::test_token_posts().is_empty(), "a good token must not be refreshed");
        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests[0].headers.get("authorization").map(String::as_str), Some("Bearer graph-token-stored"));
    }

    /// What Microsoft answers a refresh token it will no longer honour.
    fn refresh_refused() -> (u16, String) {
        // Not `invalid_grant`: that ends the grant and deletes the stored tokens.
        (400, json!({"error": "invalid_client", "error_description": "AADSTS7000215: Invalid client secret provided."}).to_string())
    }

    /// A refresh inside the margin that fails, while the stored token has
    /// minutes left: the send goes with the stored token, as it did before
    /// the worker refreshed anything. A send that worked must not start
    /// failing because the refresh did.
    #[tokio::test]
    async fn a_failed_refresh_sends_with_the_stored_token_while_it_is_still_valid() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let _tokens = crate::handlers::oauth2::test_token_mock(vec![refresh_refused()]);
        let s = st();
        graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": now_ms() + 120_000}));
        let (id, _) = graph_row(&s, "Graph in two minutes").await;

        let sent = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(sent["status"], json!("sent"), "row: {sent:?}");
        assert_eq!(crate::handlers::oauth2::test_token_posts().len(), 1, "inside the margin, so a refresh was tried");
        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert_eq!(requests[0].headers.get("authorization").map(String::as_str), Some("Bearer graph-token-stored"));
    }

    /// The stored token has expired and Microsoft refuses to renew it: no
    /// retry can fix that, and sending with the dead token only earns a
    /// refusal worded as something else. The row ends asking for a new
    /// sign-in, and nothing is sent.
    #[tokio::test]
    async fn an_expired_token_that_cannot_be_renewed_ends_the_row_asking_to_sign_in() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let _tokens = crate::handlers::oauth2::test_token_mock(vec![refresh_refused()]);
        let s = st();
        graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": 1_000_000_000_000i64}));
        let (id, _) = graph_row(&s, "Graph expired for good").await;

        let row = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(row["status"], json!("failed"), "row: {row:?}");
        let last_error = row["lastError"].as_str().unwrap_or("");
        assert!(last_error.contains("Sign in to this account again"), "{last_error}");
        assert!(last_error.contains(GRAPH_EMAIL), "{last_error}");
        assert!(!last_error.contains('\u{2014}'), "no em dash: {last_error}");
        assert_eq!(crate::handlers::oauth2::test_token_posts().len(), 1);
        assert!(crate::handlers::graph::test_graph_requests().is_empty(), "nothing goes out with an expired token");
    }

    /// The stored token has expired and the renewal got no usable answer (a
    /// provider outage, a dropped connection): that can clear on its own, so
    /// the row waits for another try instead of failing, and nothing is sent
    /// with the dead token meanwhile.
    #[tokio::test]
    async fn an_expired_token_whose_renewal_went_unanswered_waits_for_another_try() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let _tokens = crate::handlers::oauth2::test_token_mock(vec![(503, "Service Unavailable".to_string())]);
        let s = st();
        graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": 1_000_000_000_000i64}));
        let (id, _) = graph_row(&s, "Graph renewal outage").await;

        let row = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(row["status"], json!("queued"), "row: {row:?}");
        let last_error = row["lastError"].as_str().unwrap_or("");
        assert!(last_error.contains("renew"), "{last_error}");
        assert!(!smtp::is_terminal_send_error(last_error), "{last_error}");
        assert!(crate::handlers::graph::test_graph_requests().is_empty(), "nothing goes out with an expired token");
    }

    /// A state whose network probe always answers `online`, and a count of
    /// how many times it was asked.
    fn st_probed(online: bool) -> (Arc<DaemonState>, Arc<std::sync::atomic::AtomicUsize>) {
        let dir = std::env::temp_dir().join(format!("mv-scheduled-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"acc1"}]"#).unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let probe: crate::netgate::Probe = Arc::new(move || {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move { online })
        });
        let s = DaemonState::for_test_with_probe(dir.clone(), dir, true, probe);
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (s, calls)
    }

    /// A Gmail account whose token expired long ago, stored as `acc1` the
    /// way `graph_acc1` stores the Outlook one. Its SMTP server is a closed
    /// loopback port, so nothing can reach Google from a test.
    fn gmail_acc1(s: &Arc<DaemonState>) {
        let record = json!({
            "email": "han@gmail.test",
            "imapHost": "127.0.0.1",
            "imapPort": 1,
            "smtpHost": "127.0.0.1",
            "smtpPort": 1,
            "authType": "oauth2",
            "oauth2Provider": "google",
            "oauth2ClientId": mailvault_core::oauth2::GOOGLE_THUNDERBIRD_CLIENT_ID,
            "oauth2AccessToken": "gmail-token-stored",
            "oauth2RefreshToken": "rt-gmail",
            "oauth2ExpiresAt": 1_000_000_000_000i64,
        });
        let creds_path = s.app_dir.join("credentials.json");
        let blob: std::collections::HashMap<String, String> = [("acc1".to_string(), record.to_string())].into();
        std::fs::write(&creds_path, serde_json::to_string(&blob).unwrap()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &creds_path);
    }

    /// One row per provider, each on a fresh state whose probe answers
    /// `online`, fired while the token endpoint refuses every connect: each
    /// row as it was before and after, and how often the probe was asked.
    async fn fire_with_the_renewal_refused(online: bool) -> Vec<(&'static str, Arc<DaemonState>, scheduled::ScheduledSend, scheduled::ScheduledSend, usize)> {
        let mut seen = Vec::new();
        for provider in ["Graph", "Gmail"] {
            let (s, probes) = st_probed(online);
            let id = if provider == "Graph" {
                graph_acc1(&s, json!({"oauth2RefreshToken": "rt-graph", "oauth2ExpiresAt": 1_000_000_000_000i64}));
                graph_row(&s, "Graph at wake").await.0
            } else {
                gmail_acc1(&s);
                call(&s, "scheduled.create", create_params("acc1")).await["id"].as_str().unwrap().to_string()
            };
            let before = stored(&s, &id);
            call(&s, "scheduled.send_now", json!({"id": id})).await;
            let after = stored(&s, &id);
            let asked = probes.load(std::sync::atomic::Ordering::SeqCst);
            seen.push((provider, s, before, after, asked));
        }
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        seen
    }

    /// The laptop wakes, the catch-up pass fires before the Wi-Fi has
    /// joined, and the token expired overnight: the renewal cannot connect.
    /// Nothing is wrong with the account, so the row waits for the network as
    /// a send that cannot connect does: queued, its try given back, its due
    /// time untouched. The renewal's error named no cause the gate knew, so it
    /// went down the retry ladder instead and ended `failed` in 90 seconds.
    /// Gmail and Graph alike: every account signed in with Google or
    /// Microsoft is renewed here.
    #[tokio::test]
    async fn an_expired_token_whose_renewal_cannot_connect_while_offline_waits_for_the_network() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(Vec::new());
        let _refused = crate::handlers::oauth2::test_token_endpoint_refused();

        for (provider, s, before, after, asked) in fire_with_the_renewal_refused(false).await {
            assert_eq!(after.status, "queued", "{provider}: {after:?}");
            assert_eq!(after.attempts, before.attempts, "{provider}: offline must not spend a try: {after:?}");
            assert_eq!(after.fire_at, before.fire_at, "{provider}: {after:?}");
            assert!(after.last_error.contains("renew"), "{provider}: {}", after.last_error);
            assert!(after.last_error.contains("tcp connect error"), "{provider}: the cause, not only \"error sending request\": {}", after.last_error);
            assert!(asked >= 1, "{provider}: the probe decides, not the error's wording");
            assert!(!s.net.is_online(), "{provider}");
        }
        assert!(crate::handlers::graph::test_graph_requests().is_empty(), "nothing goes out with an expired token");
    }

    /// The control: the same renewal that cannot connect, with the network
    /// up (the provider's endpoint is down, or the way to it). That is worth
    /// another try, so the row takes the retry ladder as it always did: one
    /// try spent, due again after the backoff.
    #[tokio::test]
    async fn an_expired_token_whose_renewal_cannot_connect_while_online_is_tried_again() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(Vec::new());
        let _refused = crate::handlers::oauth2::test_token_endpoint_refused();

        for (provider, s, before, after, _) in fire_with_the_renewal_refused(true).await {
            assert_eq!(after.status, "queued", "{provider}: {after:?}");
            assert_eq!(after.attempts, before.attempts + 1, "{provider}: {after:?}");
            assert!(after.fire_at != before.fire_at && after.fire_at > now_ms(), "{provider}: backed off: {after:?}");
            assert!(!smtp::is_terminal_send_error(&after.last_error), "{provider}: {}", after.last_error);
            assert!(s.net.is_online(), "{provider}");
        }
        assert!(crate::handlers::graph::test_graph_requests().is_empty(), "nothing goes out with an expired token");
    }

    fn graph_sends() -> usize {
        crate::handlers::graph::test_graph_requests().iter().filter(|r| r.path.ends_with("/sendMail")).count()
    }

    /// Graph read the whole sendMail and the connection died before it
    /// answered: the message may well have gone. Requeueing the row (the
    /// ladder a dropped connection used to get) sends it a second time, so
    /// the row goes `uncertain` instead, saying to check Sent.
    #[tokio::test]
    async fn a_graph_send_that_may_have_gone_out_is_never_sent_again() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(0, String::new()), (202, String::new())]);
        let s = st();
        graph_acc1(&s, json!({}));
        let (id, _) = graph_row(&s, "Graph unanswered").await;

        let row = call(&s, "scheduled.send_now", json!({"id": id})).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");

        assert_eq!(row["status"], json!("uncertain"), "row: {row:?}");
        assert_eq!(row["attempts"], json!(1));
        let last_error = row["lastError"].as_str().unwrap_or("");
        assert!(last_error.contains("may have gone out"), "{last_error}");
        assert_eq!(graph_sends(), 1, "one sendMail, never repeated");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_graph_and_jmap_maybe_sent_release_after_terminal_bookkeeping() {
        let _env_guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = crate::credentials::TestEnvRestore::capture();
        {
            let _graph = crate::handlers::graph::test_graph_mock_with(vec![(0, String::new()), (202, String::new())]);
            let s = st();
            graph_acc1(&s, json!({}));
            let (id, _) = graph_row(&s, "Graph maybe sent owner").await;
            let mut pause = crate::scheduled_send_worker::TerminalPause::arm(&s, &id);
            let (done, completed) = std::sync::mpsc::channel();
            let st = s.clone();
            let target = id.clone();
            let waiter = tokio::spawn(async move {
                let _ = done.send(call(&st, "scheduled.send_now", json!({"id":target})).await);
            });
            pause.entered();
            drop(waiter);
            assert_eq!(graph_sends(), 1, "Graph request left before bookkeeping pause");
            assert!(matches!(s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1"), Err(crate::account_lifecycle::LifecycleError::Busy)), "Graph terminal attempt still owns A");
            pause.finish();
            let row = completed.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            assert_eq!(row["status"], json!("uncertain"));
            assert!(row["lastError"].as_str().unwrap_or("").contains("may have gone out"));
            let mut claim = s.account_lifecycle.try_close(lifecycle_lease("acc1"), "acc1").unwrap();
            let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            claim.mark_effects_started(drained).unwrap();
            claim.finish_retired().unwrap();
            crate::scheduled_send_worker::process_due(&s).await;
            assert_eq!(graph_sends(), 1, "terminal Graph row was resent");
        }
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        {
            use crate::jmap_test_support as support;
            let m = mock_jmap::MockJmap::start(support::scenario());
            m.mutate(|st| st.faults.push(mock_jmap::Fault::SubmissionReplyLostOnce));
            let (trap, port) = support::imap_trap();
            let s = st();
            let creds = s.app_dir.join("credentials.json");
            std::fs::write(&creds, json!({"acct1":support::account_json(&m, port).to_string()}).to_string()).unwrap();
            std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &creds);
            let mut params = create_params("acct1");
            params["account"] = support::account_json(&m, port);
            params["email"] = json!({"to":"bob@example.test","subject":"JMAP maybe sent owner","text":"body"});
            let row = call(&s, "scheduled.create", params).await;
            let id = row["id"].as_str().unwrap().to_owned();
            let mut pause = crate::scheduled_send_worker::TerminalPause::arm(&s, &id);
            let (done, completed) = std::sync::mpsc::channel();
            let st = s.clone();
            let target = id.clone();
            let waiter = tokio::spawn(async move {
                let _ = done.send(call(&st, "scheduled.send_now", json!({"id":target})).await);
            });
            pause.entered();
            drop(waiter);
            assert_eq!(m.submitted().len(), 1, "JMAP submission accepted before reply was lost");
            assert_eq!(m.count_calls("EmailSubmission/set"), 1);
            assert!(matches!(s.account_lifecycle.try_close(lifecycle_lease("acct1"), "acct1"), Err(crate::account_lifecycle::LifecycleError::Busy)), "JMAP terminal attempt still owns A");
            pause.finish();
            let row = completed.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            // This server has no Drafts, so the copy went straight to Sent and proves nothing.
            assert_eq!(row["status"], json!("uncertain"), "JMAP may-have-sent row: {row:?}");
            assert!(row["lastError"].as_str().unwrap_or("").contains("may have gone out"), "{row:?}");
            let mut claim = s.account_lifecycle.try_close(lifecycle_lease("acct1"), "acct1").unwrap();
            let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            claim.mark_effects_started(drained).unwrap();
            claim.finish_retired().unwrap();
            crate::scheduled_send_worker::process_due(&s).await;
            assert_eq!(m.submitted().len(), 1, "terminal JMAP row was resent");
            assert!(trap.accept().is_err(), "JMAP scheduled send dialled IMAP");
        }
    }

    fn edit_params(id: &str, to: &str) -> Value {
        json!({
            "id": id,
            "account": account_json(),
            "email": {"to": to, "subject": "Later, edited", "text": "edited body"},
            "localTime": "2026-10-02T10:00",
            "tz": "Europe/Vilnius",
            "fireAt": 9_999_999_999_999i64,
        })
    }

    fn frozen_bytes(s: &Arc<DaemonState>, uid: u32) -> Option<String> {
        mailvault_core::vault_files::read_raw_source(&s.vault_registry, &s.data_dir, "acc1", "Scheduled", uid).ok()
    }

    fn stored(s: &Arc<DaemonState>, id: &str) -> mailvault_core::app_db::scheduled::ScheduledSend {
        mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::scheduled::get(c, id)).unwrap().unwrap()
    }

    /// Saving an edit replaces the row's message and envelope: same id, new
    /// recipients and time, and the old message is gone.
    #[tokio::test]
    async fn an_edit_replaces_a_queued_rows_message_and_time() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;
        let before = frozen_bytes(&s, uid).expect("frozen .eml");

        let updated = call(&s, "scheduled.update", edit_params(&id, "someone.else@example.com")).await;

        assert_eq!(updated["id"], json!(id));
        assert_eq!(updated["status"], json!("queued"));
        assert_eq!(updated["localTime"], json!("2026-10-02T10:00"));
        assert!(stored(&s, &id).envelope.contains("someone.else@example.com"), "the envelope must carry the new recipient");
        let now = updated["uid"].as_u64().unwrap() as u32;
        assert_ne!(frozen_bytes(&s, now).expect("frozen .eml"), before, "the .eml must be the edited message");
        assert_eq!(common::listed_uids(&s, "acc1", MAILBOX).into_iter().collect::<Vec<_>>(), [now], "the old .eml goes");
    }

    /// A save that fails half way (a crash, a full disk) leaves the old mail whole: the new text never goes to the old recipients.
    #[tokio::test]
    async fn an_edit_that_is_not_saved_leaves_the_old_message_and_recipients() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let before = frozen_bytes(&s, stored(&s, &id).uid).expect("frozen .eml");
        mailvault_core::app_db::with(&s.app_dir, |c| {
            c.execute_batch("CREATE TRIGGER no_edit BEFORE UPDATE ON scheduled_sends BEGIN SELECT RAISE(ABORT, 'disk full'); END").map_err(|e| e.to_string())
        }).unwrap();
        let resp = route(&s, "scheduled.update", &edit_params(&id, "x@example.com"), json!(1)).await.expect("routed");
        assert!(resp.error.is_some());
        let after = stored(&s, &id);
        assert!(!after.envelope.contains("x@example.com"));
        assert_eq!(frozen_bytes(&s, after.uid).expect("frozen .eml"), before);
        assert_eq!(common::listed_uids(&s, "acc1", MAILBOX).len(), 1, "the unsaved text is not left behind");
    }

    /// A row that fired while the user was editing: the edit is refused with
    /// the code the app maps to a catalog key, and nothing is rewritten.
    #[tokio::test]
    async fn an_edit_of_a_sent_or_cancelled_row_is_refused_and_writes_nothing() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;
        let before = frozen_bytes(&s, uid);
        mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::scheduled::set_status(c, &id, "sent", "")).unwrap();

        let resp = route(&s, "scheduled.update", &edit_params(&id, "x@example.com"), json!(1)).await.expect("routed");
        let err = resp.error.expect("an edit of a sent row must be refused").message;
        assert!(err.starts_with("E_SCHEDULED_NOT_EDITABLE:"), "{err}");
        assert_eq!(frozen_bytes(&s, uid), before, "a refused edit must not rewrite the .eml");
        let after = stored(&s, &id);
        assert_eq!(after.status, "sent");
        assert!(!after.envelope.contains("x@example.com"));

        let cancelled = call(&s, "scheduled.create", create_params("acc1")).await;
        let cid = cancelled["id"].as_str().unwrap().to_string();
        call(&s, "scheduled.cancel", json!({"id": cid})).await;
        let resp = route(&s, "scheduled.update", &edit_params(&cid, "x@example.com"), json!(1)).await.expect("routed");
        assert!(resp.error.expect("an edit of a cancelled row must be refused").message.starts_with("E_SCHEDULED_NOT_EDITABLE:"));
        assert_eq!(stored(&s, &cid).status, "cancelled", "a refused edit must not re-arm the row");
    }

    /// The worker holds the claim for as long as it is sending: an edit that
    /// arrives then is refused rather than written under a send in progress.
    #[tokio::test]
    async fn an_edit_while_the_worker_holds_the_row_is_refused() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let uid = row["uid"].as_u64().unwrap() as u32;
        let before = frozen_bytes(&s, uid);

        let held = s.scheduled_send.claim(&id).expect("free");
        let resp = route(&s, "scheduled.update", &edit_params(&id, "x@example.com"), json!(1)).await.expect("routed");
        assert!(resp.error.expect("refused while claimed").message.starts_with("E_SCHEDULED_NOT_EDITABLE:"));
        assert_eq!(frozen_bytes(&s, uid), before);
        drop(held);

        call(&s, "scheduled.update", edit_params(&id, "x@example.com")).await;
        assert!(s.scheduled_send.claim(&id).is_some(), "the edit must release the claim when it is done");
    }

    /// The worker reads a whole `due()` batch, then sends it row by row. A
    /// row cancelled while the rows ahead of it were sending must stay
    /// cancelled, not be flipped to `sending` from the stale batch copy.
    #[tokio::test]
    async fn the_worker_does_not_send_a_stale_copy_of_a_cancelled_row() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        let stale = stored(&s, &id);
        call(&s, "scheduled.cancel", json!({"id": id})).await;

        crate::scheduled_send_worker::attempt_row(&s, &stale).await;

        let after = stored(&s, &id);
        assert_eq!(after.status, "cancelled");
        assert_eq!(after.attempts, 0, "a skipped row must not count as a try");
    }

    /// The facts behind the compose timezone suggestion: the offset of the
    /// newest message the recipient sent us, and the zone last used when
    /// scheduling to them, whatever case and spacing the app sends.
    #[tokio::test]
    async fn suggest_tz_reports_the_senders_offset_and_the_zone_last_used_for_them() {
        let s = st();
        call(&s, "scheduled.create", create_params("acc1")).await;
        let headers = json!({"emails": [{"uid": 5, "from": {"name": "Partner", "address": "partner@example.com"},
            "date": "Tue, 14 Jul 2026 12:00:00 -0400"}]})
        .to_string();
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acc1", "INBOX", &headers)).unwrap();

        let facts = call(&s, "scheduled.suggest_tz", json!({"address": " Partner@Example.com "})).await;
        assert_eq!(facts["headerOffsetMinutes"], json!(-240));
        assert_eq!(facts["headerDateMs"], json!(1_784_044_800_000i64), "2026-07-14 16:00 UTC");
        assert_eq!(facts["rememberedTz"], json!("Europe/Vilnius"));

        let none = json!({"headerOffsetMinutes": null, "headerDateMs": null, "rememberedTz": null});
        assert_eq!(call(&s, "scheduled.suggest_tz", json!({"address": "stranger@example.com"})).await, none);
        assert_eq!(call(&s, "scheduled.suggest_tz", json!({"address": ""})).await, none, "no address, no lookup");
    }

    #[tokio::test]
    async fn send_now_on_an_already_sent_row_is_refused() {
        let s = st();
        let row = call(&s, "scheduled.create", create_params("acc1")).await;
        let id = row["id"].as_str().unwrap().to_string();
        mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::scheduled::set_status(c, &id, "sent", "")).unwrap();

        let resp = route(&s, "scheduled.send_now", &json!({"id": id}), json!(1)).await.expect("routed");
        assert!(resp.result.is_none(), "a sent row must not be resent");
    }
}
