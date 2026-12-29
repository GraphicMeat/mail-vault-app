//! Daemon RPC routes for interactive, one-shot IMAP reads (Task 5.4a) and
//! writes + lifecycle (Task 5.4b), plan
//! `docs/superpowers/plans/2026-09-17-daemon-shell-phase5-network.md`.
//!
//! Naming deviation from the plan text (ledgered in
//! `docs/superpowers/ledgers/2026-09-17-daemon-shell-phase5/progress.md`):
//! the plan calls this family `imap.*`, but every method below keeps the
//! flat, Tauri-command-identical name (`imap_get_mailboxes`, not
//! `imap.getMailboxes`). `sync.*`/`llm.*`/etc. are dotted because
//! `transport.js`'s `DAEMON_COMMANDS` maps a JS command name to a different
//! RPC method string AND keeps the Tauri command as a heartbeat-gated
//! fallback. These ten have their Tauri twin deleted in this same task, so
//! they belong in `DAEMON_OWNED` instead (no fallback, no heartbeat gate) —
//! and `DAEMON_OWNED` has no rename layer: `sendToDaemon` sends the JS
//! command name straight through as the RPC method. Every existing
//! `DAEMON_OWNED` family (`vault_files`, `cache`, `archive`, `migration`,
//! ...) is flat for the identical reason. Matching that precedent, not the
//! plan's shorthand, is what tasks 5.4b/5.5/5.6/5.7/5.8 should pattern-match.
//!
//! These commands take a full `ImapConfig` (with password/oauth2AccessToken)
//! as an RPC param, same as they did as Tauri commands — the scoping call in
//! the plan's header keeps that unchanged for interactive one-shot commands;
//! only sync.now/sync.watch (Task 5.2) resolve credentials in the daemon.
//!
//! `with_background`/`conn_lost_message` are ported verbatim from
//! `src-tauri/src/commands.rs` (same body, `state.imap_pool` instead of a
//! `tauri::State<ImapPool>`) rather than switched to `ImapPool::run_read`:
//! the plan calls these "no behavior change, just which process runs it",
//! and `run_read` adds a dead-socket retry `with_background` never had.
//! `imap_get_email`/`imap_get_email_light` already used `run_read` as Tauri
//! commands (`commands.rs`), so they keep doing so here, unchanged.
use crate::account_lifecycle::AccountStamp;
use crate::handlers::common::{blocking, opt_str_arg, opt_u32_arg, str_arg, u32_arg, u64_arg, vec_arg, with_stamped_mailbox_write, with_vault_write};
use crate::imap::{self, pool::ImapPool, ImapConfig, MailboxStatus};
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::fetch_mode::{FetchMode, FetchPolicy};
use mailvault_core::vault_files;
use serde_json::{json, Value};
use std::sync::Arc;
use tracing::warn;

macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

/// Ceiling on a single body fetch, semaphore wait included — ported from
/// `commands.rs`'s `imap_get_email_light`, same value, same reasoning: only
/// the TCP connect has its own timeout, so a server that accepts the FETCH
/// and goes quiet must not spin the caller forever.
pub(crate) const BODY_FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

/// The error a body fetch that outlived `BODY_FETCH_TIMEOUT` answers with
/// (`imap_get_email_light`, the JMAP bridge's body fetches). The one place
/// it is built: `CaptureFailure::read` knows it by `is_timeout_text`.
pub(crate) fn body_fetch_timed_out(uid: u32, mailbox: &str) -> String {
    format!("Timed out after {}s fetching message UID {} from {}", BODY_FETCH_TIMEOUT.as_secs(), uid, mailbox)
}

/// The same ceiling where no message is named (the capture's own fetch, a bin
/// recover's read of the Trash copy). The other builder `is_timeout_text`
/// reads back as a timeout.
pub(crate) fn body_fetch_ceiling_text() -> String {
    format!("timed out after {}s", BODY_FETCH_TIMEOUT.as_secs())
}

/// Same helper as `commands.rs`'s `with_background`, against the daemon's
/// pool instead of a `tauri::State`. On success the session goes back to the
/// pool with its last-selected mailbox; on error the guard is dropped (permit
/// released, pool creates fresh next time).
async fn with_background<F, Fut, T>(pool: &ImapPool, account: &ImapConfig, f: F) -> Result<T, String>
where
    F: FnOnce(imap::pool::ImapSession) -> Fut,
    Fut: std::future::Future<Output = Result<(T, imap::pool::ImapSession, Option<String>), String>>,
{
    let imap::pool::PooledSessionGuard { session, last_selected: _, _permit } = pool.get_background(account).await?;
    match f(session).await {
        Ok((result, session, selected_mailbox)) => {
            let return_guard = imap::pool::PooledSessionGuard { session, last_selected: selected_mailbox, _permit };
            pool.return_background(account, return_guard).await;
            Ok(result)
        }
        Err(e) => Err(e), // _permit dropped here — semaphore released
    }
}

/// Same helper as `commands.rs`'s `with_priority` (Task 5.4b) — priority pool
/// instead of background, otherwise identical to `with_background` above.
pub(crate) async fn with_priority<F, Fut, T>(pool: &ImapPool, account: &ImapConfig, f: F) -> Result<T, String>
where
    F: FnOnce(imap::pool::ImapSession) -> Fut,
    Fut: std::future::Future<Output = Result<(T, imap::pool::ImapSession, Option<String>), String>>,
{
    let imap::pool::PooledSessionGuard { session, last_selected: _, _permit } = pool.get_priority(account).await?;
    match f(session).await {
        Ok((result, session, selected_mailbox)) => {
            let return_guard = imap::pool::PooledSessionGuard { session, last_selected: selected_mailbox, _permit };
            pool.return_priority(account, return_guard).await;
            Ok(result)
        }
        Err(e) => Err(e), // _permit dropped here — semaphore released
    }
}

/// The existing background SELECT observation, shared with sync.probe.
pub(crate) async fn observation_probe_status(state: &Arc<DaemonState>, account: &ImapConfig,
    mailbox: &str) -> Result<Value, String> {
    let mailbox = mailbox.to_owned();
    let acct = account;
    // Capability knowledge is populated by checkout. Read it inside the
    // closure, after the session is acquired.
    let (exists, uid_validity, uid_next, highest_modseq) =
        with_background(&state.imap_pool, account, |mut session| async move {
            let has_condstore = state.imap_pool.has_capability(acct, "CONDSTORE").await;
            let result = imap::check_mailbox_status(&mut session, &mailbox, has_condstore).await?;
            Ok((result, session, Some(mailbox)))
        }).await?;
    Ok(json!({"exists": exists, "uidValidity": uid_validity,
        "uidNext": uid_next, "highestModseq": highest_modseq}))
}

/// The existing background STATUS sweep, shared with folders.status.
pub(crate) async fn observation_folder_status(state: &Arc<DaemonState>, account: &ImapConfig,
    mailboxes: &[String]) -> Result<Vec<MailboxStatus>, String> {
    let mailboxes = mailboxes.to_vec();
    with_background(&state.imap_pool, account, |mut session| async move {
        let condstore = state.imap_pool.has_capability(account, "CONDSTORE").await;
        let statuses = imap::mailbox_statuses(&mut session, &mailboxes, condstore).await?;
        Ok((statuses, session, None))
    }).await
}

/// Store a fetched message in the vault as a cache copy: `<uid>:2,.eml`, no
/// `A` (only a backup vouching for it adds that), never over an existing
/// file. `true`: a copy is there now, written or already present. A failure
/// only warns — a cache miss must not fail what the user is looking at.
///
/// The account's download mode decides first (`download_policy`,
/// `FetchPolicy::caches_fetched`): a message the user opened (or exported,
/// `opened: true`) is written in every mode but On Demand; a body fetched
/// ahead (backfill, IDLE arrivals) only inside a Keep Recent / Index Only
/// window, always under Hoarder. A hidden account: nothing. `false` then:
/// no copy was written by this call.
pub(crate) async fn auto_cache(state: &Arc<DaemonState>, stamp: AccountStamp, mailbox: String, uid: u32, raw: Vec<u8>, date_ms: Option<i64>, opened: bool) -> Result<bool, String> {
    auto_cache_with_ids(state, stamp, mailbox, uid, raw, date_ms, opened, None).await
}

/// `auto_cache` of a JMAP account's body with its server ids (Plan A Task
/// 14). In a JMAP-format vault they go into the record in the record's own
/// commit, or into the record of a uid cached already when they differ
/// (`vault_files::store_prepared`), one message under the mailbox lock
/// either way. A Maildir vault keeps none.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn auto_cache_with_ids(
    state: &Arc<DaemonState>,
    stamp: AccountStamp,
    mailbox: String,
    uid: u32,
    raw: Vec<u8>,
    date_ms: Option<i64>,
    opened: bool,
    ids: Option<mailvault_core::jmap_store::record::ServerIds>,
) -> Result<bool, String> {
    auto_cache_guarded(state, stamp, mailbox, uid, raw, date_ms, opened, ids, None).await
}

/// A code child has an earlier admitted source, never a fresh account stamp.
/// Its writer keeps the short source lease and cache-owner check in the actual
/// blocking commit child; a replaced mailbox cannot inherit the old raw UID.
pub(crate) async fn auto_cache_original(
    state: &Arc<DaemonState>, source: &crate::sync_observation::SourceKey,
    uid: u32, raw: Vec<u8>, date_ms: Option<i64>,
    ids: Option<mailvault_core::jmap_store::record::ServerIds>,
) -> Result<bool, String> {
    auto_cache_guarded(state, source.original.clone(), source.mailbox.clone(), uid,
        raw, date_ms, true, ids, Some(source.clone())).await
}

/// What a cache attempt came to, for a caller that must tell a policy "no" from a
/// failed write: the best-effort callers read only `Stored`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CacheOutcome {
    Stored,
    /// The download mode (or a hidden account) keeps no copy of this message.
    PolicyNo,
    /// The write itself failed (vault locked or moved, disk full, a replaced source).
    WriteFailed(String),
}

/// The ordinary download-ahead's write: a download-ahead body (`opened: false`, so
/// the window decides) bound to the source the unit was admitted under. A replaced
/// mailbox or account refuses it, and a failed write is not mistaken for a policy.
pub(crate) async fn auto_cache_backfill_original(
    state: &Arc<DaemonState>, source: &crate::sync_observation::SourceKey,
    uid: u32, raw: Vec<u8>, date_ms: Option<i64>,
    ids: Option<mailvault_core::jmap_store::record::ServerIds>,
) -> Result<CacheOutcome, String> {
    auto_cache_outcome(state, source.original.clone(), source.mailbox.clone(), uid,
        raw, date_ms, false, ids, Some(source.clone())).await
}

#[allow(clippy::too_many_arguments)]
async fn auto_cache_guarded(
    state: &Arc<DaemonState>, stamp: AccountStamp, mailbox: String,
    uid: u32, raw: Vec<u8>, date_ms: Option<i64>, opened: bool,
    ids: Option<mailvault_core::jmap_store::record::ServerIds>,
    original: Option<crate::sync_observation::SourceKey>,
) -> Result<bool, String> {
    Ok(auto_cache_outcome(state, stamp, mailbox, uid, raw, date_ms, opened, ids, original).await?
        == CacheOutcome::Stored)
}

#[allow(clippy::too_many_arguments)]
async fn auto_cache_outcome(
    state: &Arc<DaemonState>, stamp: AccountStamp, mailbox: String,
    uid: u32, raw: Vec<u8>, date_ms: Option<i64>, opened: bool,
    ids: Option<mailvault_core::jmap_store::record::ServerIds>,
    original: Option<crate::sync_observation::SourceKey>,
) -> Result<CacheOutcome, String> {
    let app_dir = state.app_dir.clone();
    let policy_account = stamp.id().to_owned();
    let policy = blocking(move || download_policy(&app_dir, &policy_account)).await.ok().flatten();
    if !policy.is_some_and(|p| p.caches_fetched(opened, date_ms, now_ms())) {
        state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
        return Ok(CacheOutcome::PolicyNo);
    }
    let state2 = Arc::clone(state);
    let commit_stamp = stamp.clone();
    let cache_result = blocking(move || -> Result<bool, String> {
        // The parse, the hash and the blob write run before the mailbox lock,
        // so an open of this folder never waits on them (Plan B 7a D3); the
        // lock covers the commit alone.
        let prepared = with_vault_write(&state2, |root| vault_files::prepare_store(root, commit_stamp.id(), &mailbox, uid, raw, &[]))?;
        let prepared = match ids {
            Some(ids) => prepared.with_server_ids(ids),
            None => prepared,
        };
        #[cfg(test)]
        prepared_cache_pause(&state2.app_dir);
        let _source_lease = original.as_ref().map(|source|
            crate::sync_observation::source_lease_waiting(&state2, &source.original, &source.origin_hash))
            .transpose()?;
        with_stamped_mailbox_write(&state2, &commit_stamp, &mailbox, |root| {
            if let Some(source) = original.as_ref() {
                // An owner that was recorded when the source was admitted must still be the
                // cache's. A cache that carried none (legacy rows) proves nothing either way:
                // its first identity is adopted, so a warm landing meanwhile is not a replacement.
                return crate::custody::with_conn(&state2, |conn| {
                    if let Some(owner) = source.cache_owner.as_ref() {
                        if mailvault_core::custody::cache::native_identity(conn,
                            &source.account_id, &source.mailbox)?.as_ref() != Some(owner) {
                            return Err("errors.bulkIdentityChanged".to_owned());
                        }
                    }
                    vault_files::store_prepared(&state2.vault_registry, root,
                        commit_stamp.id(), &mailbox, &prepared, &[], false)
                });
            }
            vault_files::store_prepared(&state2.vault_registry, root,
                commit_stamp.id(), &mailbox, &prepared, &[], false)
        })
    })
    .await;
    match cache_result {
        // A write nudges the index through the registry's change hook;
        // `false` = already cached, no nudge, matching maildir_store_raw.
        Ok(Ok(_)) => Ok(CacheOutcome::Stored),
        Ok(Err(err)) => {
            if err == "errors.keychainBusy" || state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).is_err() {
                return Err("errors.keychainBusy".to_owned());
            }
            warn!("Failed to auto-cache .eml for UID {}: {}", uid, err);
            Ok(CacheOutcome::WriteFailed(err))
        }
        Err(join_err) => {
            state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
            warn!("Failed to auto-cache .eml for UID {}: task join error: {}", uid, join_err);
            Ok(CacheOutcome::WriteFailed(join_err))
        }
    }
}
#[cfg(test)]
static PREPARED_CACHE_GATES: crate::test_gates::Gates<std::path::PathBuf> = crate::test_gates::Gates::new();

#[cfg(test)]
pub(crate) fn pause_prepared_cache_for_test(path: &std::path::Path) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let (entered_rx, release_tx) = PREPARED_CACHE_GATES.hold(path.to_path_buf());
    (entered_rx, release_tx)
}

#[cfg(test)]
fn prepared_cache_pause(path: &std::path::Path) {
    PREPARED_CACHE_GATES.pause_until_released(path);
}

pub(crate) use mailvault_core::clock::now_ms;

/// A message's date in epoch ms from its `Date:` header, else its
/// INTERNALDATE (RFC 3339 once `LightFullEmail` carries it): a Date that is
/// present but unreadable falls through to INTERNALDATE too. `None`: neither
/// parses, which every mode but On Demand keeps.
pub(crate) fn email_date_ms(date: Option<&str>, internal_date: Option<&str>) -> Option<i64> {
    use mailvault_core::maildir::header_date_secs;
    date.and_then(header_date_secs)
        .or_else(|| internal_date.and_then(header_date_secs))
        .and_then(|secs| secs.checked_mul(1000))
}

/// Download the bodies of mail the IDLE watcher, or a JMAP account's push
/// (`jmap_push`), just announced and keep them the way an opened message is
/// kept (`auto_cache`), so a new message reads offline and is searchable by
/// its text within seconds. The account's download mode applies: none for a
/// hidden account or On Demand (no body is even fetched), none for a message
/// dated outside a Keep Recent / Index Only window (`auto_cache` decides that
/// once the date is known).
pub(crate) async fn cache_arrivals(state: &Arc<DaemonState>, stamp: AccountStamp, account: &crate::sync_engine::SyncAccount, mailbox: &str, uids: &[u32]) {
    if uids.is_empty() {
        return;
    }
    let app_dir = state.app_dir.clone();
    let account_id = account.id.clone();
    let Ok(Some(policy)) = blocking(move || download_policy(&app_dir, &account_id)).await else {
        return;
    };
    if policy.mode == FetchMode::OnDemand {
        return;
    }
    // A JMAP account's arrivals (its push, `jmap_push`): each body by blob
    // download over the account's session, by the mailbox's ledger uid; the
    // ledger is read once for the whole slice (`fetch_by_uids`).
    if account.imap_config.uses_jmap() {
        match crate::handlers::jmap_bridge::fetch_by_uids(state, &account.imap_config, &account.id, mailbox, uids).await {
            Ok(bodies) => {
                for (uid, body) in bodies {
                    match body {
                        Ok(body) => {
                            let dated = crate::handlers::jmap_bridge::dated_ms(&body.raw, body.received_at.as_deref());
                            let _ = auto_cache_with_ids(state, stamp.clone(), mailbox.to_string(), uid, body.raw, dated, false, Some(body.ids)).await;
                        }
                        Err(e) => warn!("[push] {}: arrival body {} not cached: {}", account.email, uid, e),
                    }
                }
            }
            Err(e) => warn!("[push] {}: arrival bodies not cached: {}", account.email, e),
        }
        return;
    }
    for &uid in uids {
        let fetch = state.imap_pool.run_read(&account.imap_config, false, |mut session| {
            let mb = mailbox.to_string();
            async move {
                let email = imap::fetch_email_by_uid_light(&mut session, &mb, uid).await?;
                Ok((email, session, Some(mb)))
            }
        });
        let email = match tokio::time::timeout(BODY_FETCH_TIMEOUT, fetch).await {
            Ok(Ok(Some(email))) => email,
            Ok(Ok(None)) => continue,
            Ok(Err(e)) => {
                warn!("[idle] {}: arrival body {} not cached: {}", account.email, uid, e);
                continue;
            }
            Err(_) => {
                warn!("[idle] {}: arrival body {} timed out", account.email, uid);
                continue;
            }
        };
        let dated = email_date_ms(email.date.as_deref(), email.internal_date.as_deref());
        let _ = auto_cache(state, stamp.clone(), mailbox.to_string(), email.uid, email.raw_source_bytes, dated, false).await;
    }
}

/// The persisted `mailvault-settings.state` object of `frontend-settings.json`,
/// read fresh through the daemon's one reader (`settings_doc`). `Err` when the
/// file is missing, unreadable, mid-write garbage, or holds no state object:
/// a caller that DELETES on the answer (the eviction worker) must stop there,
/// because `FetchPolicy::from_settings` over an empty state is an evicting
/// Keep Recent, which would clear a Hoarder account's copies.
pub(crate) fn read_settings_state(app_dir: &std::path::Path) -> Result<Value, String> {
    let settings = mailvault_core::settings_doc::SettingsDoc::shared(app_dir).read()?;
    match mailvault_core::settings_doc::app_state(&settings) {
        Some(state) if state.is_object() => Ok(state.clone()),
        _ => Err("settings hold no mailvault-settings.state object".to_string()),
    }
}

/// The download mode of `account_id` (Track H). `Ok(None)`: a hidden
/// account, which gets no body kept at all. `Err`: see `read_settings_state`.
pub(crate) fn fetch_policy(app_dir: &std::path::Path, account_id: &str) -> Result<Option<FetchPolicy>, String> {
    Ok(FetchPolicy::from_settings(&read_settings_state(app_dir)?, account_id))
}

/// `fetch_policy` for the download gates. Unreadable settings (missing,
/// caught mid-write) keep every body: a gate that cannot tell the mode must
/// not drop a Hoarder account's mail, and a body written in error is only a
/// cache copy the eviction worker removes on a pass that can read the mode.
/// The Premium flag stays off, so no proactive worker starts on a guess.
pub(crate) fn download_policy(app_dir: &std::path::Path, account_id: &str) -> Option<FetchPolicy> {
    fetch_policy(app_dir, account_id).unwrap_or(Some(FetchPolicy { mode: FetchMode::Hoarder, window_months: 0, hoarder_premium: false }))
}

/// Why a body is being fetched, from the `intent` param of
/// `imap_get_email_light` / `graph_cache_mime`: `backfill` (the app's
/// download-ahead pipeline) follows the download window; `open` (the
/// default, any other value included) and `export` are a message the user
/// asked for, cached in every mode but On Demand.
pub(crate) fn opened_intent(params: &Value) -> bool {
    params.get("intent").and_then(Value::as_str) != Some("backfill")
}

/// The `limitReached` answer of `imap_get_email_light` for a download-ahead
/// fetch (`intent: backfill`) when the account's daily download limit is spent
/// for the UTC day, else `None`. Needs the app's account id (the limit is
/// keyed by it); a call without one cannot be judged and goes through.
/// Shape: `{success: false, limitReached: true, limitBytes, resumeAfterMs,
/// uid, mailbox}`, `resumeAfterMs` being the next UTC midnight in epoch ms.
pub(crate) async fn backfill_refusal(state: &Arc<DaemonState>, account_id: Option<&str>, host: &str, uid: u32, mailbox: &str) -> Option<Value> {
    let account_id = account_id?.to_string();
    let (app_dir, host, now) = (state.app_dir.clone(), host.to_string(), state.clock.now_ms());
    let status = blocking(move || mailvault_core::transfer_limits::background_status_at(&app_dir, &account_id, &host, now))
        .await
        .ok()
        .flatten()
        .filter(|a| a.is_spent())?;
    Some(json!({
        "success": false,
        "limitReached": true,
        "limitBytes": status.limit_bytes,
        "resumeAfterMs": mailvault_core::transfer_limits::next_utc_midnight_ms(now),
        "uid": uid,
        "mailbox": mailbox,
    }))
}

/// Ported from `commands.rs` verbatim: a pooled socket the peer closed while
/// it sat idle answers its first command with a connection-lost error, which
/// reads to the user as the server refusing a message that's sitting right
/// there. Translate that specific case; anything else is the server's own
/// answer and stays as-is.
fn conn_lost_message(err: &str, account: &ImapConfig, uid: u32) -> String {
    if imap::pool::is_connection_lost(err) {
        format!("E_CONN_LOST: The connection to {} dropped while loading message {}", account.host, uid)
    } else {
        err.to_string()
    }
}

pub(crate) fn account_arg(id: &Value, params: &Value) -> Result<ImapConfig, RpcResponse> {
    params
        .get("account")
        .and_then(|v| serde_json::from_value::<ImapConfig>(v.clone()).ok())
        .ok_or_else(|| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, "Missing or invalid account".to_string()))
}

/// Mirrors `commands.rs`'s local `SearchFilters` (`imap_search_emails`) —
/// small enough that a second copy here beats promoting it to core for one
/// caller on each side.
#[derive(Clone, Debug, Default, serde::Deserialize)]
pub(crate) struct SearchFilters {
    pub(crate) from: Option<String>,
    pub(crate) subject: Option<String>,
    pub(crate) since: Option<String>,
    pub(crate) before: Option<String>,
}

impl SearchFilters {
    pub(crate) fn for_mail_search(
        from: Option<String>,
        date_from: Option<i64>,
        date_to: Option<i64>,
    ) -> Self {
        let day = |timestamp| {
            chrono::DateTime::<chrono::Utc>::from_timestamp(timestamp, 0)
                .map(|value| value.date_naive())
        };
        let since = date_from
            .and_then(day)
            .map(|date| date.format("%Y-%m-%d").to_string());
        // IMAP BEFORE is exclusive; advance the user's inclusive end day.
        let before = date_to
            .and_then(day)
            .and_then(|date| date.succ_opt())
            .map(|date| date.format("%Y-%m-%d").to_string());

        Self {
            from,
            subject: None,
            since,
            before,
        }
    }
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if let Some(resp) = crate::handlers::jmap_bridge::intercept(state, method, &id, params).await { return Some(resp); }
    route_imap(state, method, params, id).await
}

// Keep the native IMAP match's poll frame off a JMAP request's worker stack.
async fn route_imap(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "imap_get_mailboxes" => {
            let account = req!(account_arg(&id, params));
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let result = imap::list_mailboxes(&mut session)
                    .await
                    .map_err(|e| format!("Failed to fetch mailboxes: {}", e))?;
                Ok((result, session, None))
            })
            .await;
            match result {
                Ok(mailboxes) => RpcResponse::success(id, json!({"success": true, "mailboxes": mailboxes})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_get_emails" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let page = opt_u32_arg(params, "page").unwrap_or(1);
            let limit = opt_u32_arg(params, "limit").unwrap_or(200);
            let origin = imap::NativeHeaderIdentity::new(&account, params["account"]["id"].as_str().unwrap_or(""), &mailbox, None);
            let expected = crate::handlers::cache::native_header_seed(state, &origin.account_id, &mailbox).await;
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let result = imap::fetch_emails_page_bound(&mut session, &mailbox, page, limit)
                    .await
                    .map_err(|e| format!("Failed to fetch emails: {}", e))?;
                Ok((result, session, Some(mailbox)))
            })
            .await;
            match result {
                Ok(((emails, total, has_more, skipped_uids), validity)) => RpcResponse::success(
                    id,
                    crate::handlers::cache::with_native_expectation(json!({
                        "nativeIdentity": imap::NativeHeaderIdentity { uid_validity: validity, ..origin }, "uidValidity": validity,
                        "success": true, "emails": emails, "total": total, "page": page,
                        "limit": limit, "hasMore": has_more, "skippedUids": skipped_uids,
                    }), expected),
                ),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_check_mailbox_status" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            match observation_probe_status(state, &account, &mailbox).await {
                Ok(status) => RpcResponse::success(id, status),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_folder_status" => {
            let account = req!(account_arg(&id, params));
            let mailboxes = req!(vec_arg::<String>(&id, params, "mailboxes"));
            match observation_folder_status(state, &account, &mailboxes).await {
                Ok(statuses) => match serde_json::to_value(&statuses) {
                    Ok(v) => RpcResponse::success(id, v),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()),
                },
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_search_all_uids" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let acct = &account;
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let has_esearch = state.imap_pool.has_capability(acct, "ESEARCH").await;
                let result = imap::search_all_uids(&mut session, &mailbox, has_esearch).await?;
                Ok((result, session, Some(mailbox)))
            })
            .await;
            match result {
                Ok(uids) => RpcResponse::success(id, json!({"uids": uids})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_fetch_headers_by_uids" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            let origin = imap::NativeHeaderIdentity::new(&account, params["account"]["id"].as_str().unwrap_or(""), &mailbox, None);
            let expected = crate::handlers::cache::native_header_seed(state, &origin.account_id, &mailbox).await;
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let result = imap::fetch_headers_by_uids_bound(&mut session, &mailbox, &uids).await?;
                Ok((result, session, Some(mailbox)))
            })
            .await;
            match result {
                Ok(((emails, total), validity)) => RpcResponse::success(id, crate::handlers::cache::with_native_expectation(json!({"emails": emails, "total": total, "uidValidity": validity, "nativeIdentity": imap::NativeHeaderIdentity { uid_validity: validity, ..origin }}), expected)),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_fetch_changed_flags" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let since_modseq = req!(u64_arg(&id, params, "sinceModseq"));
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let result = imap::fetch_changed_flags(&mut session, &mailbox, since_modseq).await?;
                Ok((result, session, Some(mailbox)))
            })
            .await;
            match result {
                Ok(changed) => {
                    let changes: Vec<Value> =
                        changed.into_iter().map(|(uid, flags)| json!({"uid": uid, "flags": flags})).collect();
                    RpcResponse::success(id, json!({"changes": changes}))
                }
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_get_email" => {
            let account = req!(account_arg(&id, params));
            let uid = req!(u32_arg(&id, params, "uid"));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let mb_name = mailbox.clone();
            let result = state
                .imap_pool
                .run_read(&account, true, |mut session| {
                    let mailbox = mailbox.clone();
                    async move {
                        let result = imap::fetch_email_by_uid(&mut session, &mailbox, uid)
                            .await
                            .map_err(|e| format!("Failed to fetch email: {}", e))?;
                        Ok((result, session, Some(mailbox)))
                    }
                })
                .await;
            match result {
                Ok(Some(email)) => RpcResponse::success(id, json!({"success": true, "email": email})),
                // Not an error: the server proved the uid is gone (see
                // `uid_still_present` in mailvault_core::imap), so the
                // caller can prune the row instead of showing a failure.
                // Matches the app's E_UID_GONE convention verbatim.
                Ok(None) => RpcResponse::error(
                    id,
                    ipc::INTERNAL_ERROR,
                    format!("E_UID_GONE: Message UID {} is no longer in {}", uid, mb_name),
                ),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, conn_lost_message(&e, &account, uid)),
            }
        }

        "imap_get_email_light" => {
            let account = req!(account_arg(&id, params));
            let uid = req!(u32_arg(&id, params, "uid"));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let account_id = opt_str_arg(params, "accountId");
            let authority_id = account_id.as_deref().unwrap_or(&account.email);
            let body_stamp = match state.account_lifecycle.capture(authority_id) {
                Ok(stamp) => stamp,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            // Prefetch of the next rows is background work — left on the
            // priority lane it would take one of that account's 5 permits,
            // queueing the click the user actually made behind up to five
            // whole message bodies.
            let use_background = params.get("background").and_then(Value::as_bool).unwrap_or(false);
            let opened = opened_intent(params);
            // The daily download limit governs the download-ahead pipeline
            // (`intent: backfill`), which is background work: once the day's
            // allowance is spent the answer is a typed `limitReached` payload
            // (like `gone`, not an RPC error) and the app pauses caching until
            // the reset. A message the user opened, exported or was announced
            // by IDLE (`cache_arrivals`) is everyday mail: never refused here.
            if !opened {
                if let Some(refusal) = backfill_refusal(state, account_id.as_deref(), &account.host, uid, &mailbox).await {
                    return Some(RpcResponse::success(id, refusal));
                }
            }
            // The download-ahead may be fetching this very message: wait for
            // its copy instead of downloading the same bytes beside it.
            let message = (authority_id.to_string(), mailbox.clone(), uid);
            let lock = state.raw_messages.lock_for(&message);
            let mut held = Arc::clone(&lock).try_lock_owned().ok();
            if held.is_none() {
                if crate::raw_message::saved_by_other(state, &message, &lock, crate::raw_message::JOIN_WAIT).await {
                    let local = json!({"accountId": authority_id, "mailbox": mailbox, "uid": uid});
                    let read = Box::pin(super::vault_files::route(state, "maildir_read_light", &local, id.clone())).await;
                    if let Some(email) = read.and_then(|r| r.result).filter(|email| !email.is_null()) {
                        return Some(RpcResponse::success(id, json!({"success": true, "email": email, "cached": true})));
                    }
                }
                held = Arc::clone(&lock).try_lock_owned().ok();
            }
            let _held = held;
            let mb_clone = mailbox.clone();
            let started = std::time::Instant::now();
            // Written through by `checkout` (permit/connect/reuse) and by
            // `fetch_email_by_uid_light_timed` (select/fetch/bytes) as each
            // stage finishes, so a value is there to log even when the
            // `tokio::time::timeout` below drops the fetch before it resolves
            // — a plain `Ok`/`Err` from `run_read` cannot carry that. Task A1.
            let timings = std::sync::Mutex::new(imap::pool::ReadTimings::default());

            let deleted = state.delete_queue.until_submitted(authority_id, &mailbox, uid);
            let fetch = state.imap_pool.run_read_timed(&account, !use_background, |mut session| {
                let mb = mailbox.clone();
                let timings = &timings;
                async move {
                    let result = imap::fetch_email_by_uid_light_timed(&mut session, &mb, uid, timings)
                        .await
                        .map_err(|e| format!("Failed to fetch email: {}", e))?;
                    Ok((result, session, Some(mb)))
                }
            }, Some(&timings));

            let outcome = tokio::select! {
                outcome = tokio::time::timeout(BODY_FETCH_TIMEOUT, fetch) => outcome,
                _ = deleted => {
                    tracing::info!("[CMD] imap_get_email_light: uid={} mailbox={} deleted while loading, given up after {}ms", uid, mb_clone, started.elapsed().as_millis());
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, format!("Message UID {uid} was deleted while it was loading")));
                }
            };
            let t = *timings.lock().expect("timings mutex poisoned");
            let timing_fields = format!(
                "permit_wait_ms={} connect_ms={} reused={} idle_secs_since_last_use={} noop_ms={} select_ms={} fetch_ms={} bytes={} attempt={}",
                t.permit_wait_ms, t.connect_ms, t.reused, t.idle_secs_since_last_use, t.noop_ms, t.select_ms, t.fetch_ms, t.bytes, t.attempt
            );

            let email = match outcome {
                Ok(Ok(email)) => email,
                Ok(Err(e)) => {
                    tracing::info!(
                        "[CMD] imap_get_email_light: FAILED uid={} mailbox={} background={} after {}ms {}: {}",
                        uid, mb_clone, use_background, started.elapsed().as_millis(), timing_fields, e
                    );
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, conn_lost_message(&e, &account, uid)));
                }
                Err(_) => {
                    let msg = body_fetch_timed_out(uid, &mb_clone);
                    tracing::info!("[CMD] imap_get_email_light: {} {}", msg, timing_fields);
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, msg));
                }
            };

            tracing::info!(
                "[CMD] imap_get_email_light: uid={} mailbox={} background={} found={} in {}ms {}",
                uid, mb_clone, use_background, email.is_some(), started.elapsed().as_millis(), timing_fields
            );

            match email {
                Some(e) => {
                    // Auto-cache to Maildir so attachments/rawSource can be
                    // loaded on-demand later — moves unchanged from
                    // `main.rs`'s `maildir_store_raw`, minus its base64
                    // encode/decode round trip: the bytes are already here.
                    // `overwrite: false` (skip if a file for this uid already
                    // exists) is `maildir_store_raw`'s semantics, NOT
                    // `maildir_store`'s (which always overwrites) — the two
                    // must not be conflated.
                    //
                    // Non-fatal by design, matching the app: a cache failure
                    // (including "vault unavailable") must not fail the fetch
                    // the user is staring at, only warn.
                    // `e.uid` (the server's answer), not the request's `uid` —
                    // matches `maildir_store_raw`'s original call, which
                    // stored under the fetched email's own uid.
                    let store_uid = e.uid;
                    let mb = mb_clone.clone();
                    // `store` answered Ok: written now, or a file was already there.
                    let dated = email_date_ms(e.date.as_deref(), e.internal_date.as_deref());
                    let cached = match auto_cache(state, body_stamp.clone(), mb.clone(), store_uid, e.raw_source_bytes.clone(), dated, opened).await {
                        Ok(cached) => cached,
                        Err(err) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, err)),
                    };
                    // Not kept on disk (On Demand): the attachment and inline
                    // image reads that follow this open are served from
                    // memory (`raw_message`). A backfill body is not an open.
                    if !cached && opened {
                        let _permit = match state.account_lifecycle.try_commit(std::slice::from_ref(&body_stamp)) {
                            Ok(permit) => permit,
                            Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
                        };
                        state.raw_messages.remember(&body_stamp, &mb, store_uid, e.raw_source_bytes.clone());
                    }
                    // OpenPGP: decrypted in memory whatever the cache did; the
                    // decrypted copy is kept only when the vault holds the message.
                    let raw = e.raw_source_bytes.clone();
                    let state2 = Arc::clone(state);
                    let render_stamp = body_stamp.clone();
                    let rendered = blocking(move || crate::handlers::pgp::render(&state2, render_stamp, &mb, store_uid, raw, cached)).await;
                    let mut email = json!(e);
                    if let Ok((bytes, status)) = rendered {
                        crate::handlers::pgp::overlay(&mut email, &bytes, store_uid, status);
                    }
                    RpcResponse::success(id, json!({"success": true, "email": email, "cached": cached}))
                }
                // Proven absence (a tagged OK on the second probe), not an
                // error — `success:false, gone:true` is what api.js's
                // `fetchEmailLight` matches to throw `MessageGoneError`.
                None => RpcResponse::success(id, json!({"success": false, "gone": true, "uid": uid, "mailbox": mb_clone})),
            }
        }

        "imap_search_emails" => {
            let account = req!(account_arg(&id, params));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let query = opt_str_arg(params, "query");
            let filters: SearchFilters =
                params.get("filters").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
            let origin = imap::NativeHeaderIdentity::new(&account, params["account"]["id"].as_str().unwrap_or(""), &mailbox, None);
            let expected = crate::handlers::cache::native_header_seed(state, &origin.account_id, &mailbox).await;
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let search = imap::ServerSearch { query: query.as_deref(), from: filters.from.as_deref(), subject: filters.subject.as_deref(), since: filters.since.as_deref(), before: filters.before.as_deref(), ..Default::default() };
                let result = imap::search_emails_bound(&mut session, &mailbox, &search).await?;
                Ok((result, session, Some(mailbox)))
            })
            .await;
            match result {
                Ok(((emails, total, _), validity)) => RpcResponse::success(id, crate::handlers::cache::with_native_expectation(json!({"uidValidity": validity, "nativeIdentity": imap::NativeHeaderIdentity { uid_validity: validity, ..origin }, "success": true, "emails": emails, "total": total}), expected)),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        // ── Task 5.4b: write-path + lifecycle ───────────────────────────

        "imap_test_connection" => {
            let account = req!(account_arg(&id, params));
            tracing::info!(
                "[test-connection] Testing {} → {}:{}",
                account.email, account.host, account.effective_port()
            );
            // `imap::test_connection` owns its own per-attempt budget, one
            // retry on a stalled attempt, and a fire-and-forget LOGOUT — no
            // timeout wrapper here: one would cut off the retry it just
            // earned, and the RPC layer's own ceiling is already ≥45s
            // (imap_get_email_light's BODY_FETCH_TIMEOUT), well above the
            // ~40s worst case of two attempts. The INBOX count adds at most 5s
            // to a first attempt that passed, and is skipped after a retry, so
            // that worst case stands.
            // A pass says what it reached, for the add-account summary: the
            // server, INBOX's message count (null when it could not be read)
            // and the address mail will be sent as.
            match imap::test_connection(&account, &state.imap_pool).await {
                Ok(message_count) => RpcResponse::success(id, json!({
                    "success": true,
                    "message": "Connection successful",
                    "host": account.host,
                    "port": account.effective_port(),
                    "messageCount": message_count,
                    "fromAddress": account.from_address(),
                })),
                Err(e) => RpcResponse::success(id, super::common::failed_connection_test(&e, None, &account.host, account.effective_port())),
            }
        }

        "imap_set_flags" => {
            let account = req!(account_arg(&id, params));
            let uid = req!(u32_arg(&id, params, "uid"));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let flags = req!(vec_arg::<String>(&id, params, "flags"));
            let action = opt_str_arg(params, "action").unwrap_or_else(|| "add".to_string());
            // `written` is what PERMANENTFLAGS let through — empty is a
            // success the caller has to see, not an error: the server simply
            // cannot keep the flag. A dead pooled socket is asked again on a
            // new connection (`run_uid_store`: re-sending ±FLAGS is a no-op).
            let (mailbox, flags, action) = (&mailbox, &flags, &action);
            let result = state.imap_pool.run_uid_store(&account, true, |mut session| async move {
                let written = imap::set_flags(&mut session, mailbox, uid, flags, action)
                    .await
                    .map_err(|e| format!("Failed to update flags: {}", e))?;
                Ok((written, session, Some(mailbox.clone())))
            })
            .await;
            match result {
                Ok(written) => RpcResponse::success(id, json!({"success": true, "written": written})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        // A bulk mark read / star: one SELECT and one STORE per 500 uids on
        // one pooled session, instead of one `imap_set_flags` round trip per
        // message. An import-range uid (a local-only mbox import) is never
        // sent: no server holds it, and Outlook refuses the whole set over
        // it. It comes back in `skipped`; `done` is every other uid, the
        // server having taken the STORE (or PERMANENTFLAGS letting none of
        // the flags through, `written: []`, as the single arm answers).
        "imap_set_flags_batch" => {
            let account = req!(account_arg(&id, params));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let flags = req!(vec_arg::<String>(&id, params, "flags"));
            let action = opt_str_arg(params, "action").unwrap_or_else(|| "add".to_string());
            let (skipped, sent): (Vec<u32>, Vec<u32>) =
                uids.into_iter().partition(|uid| mailvault_core::message_store::is_import_uid(*uid));
            if sent.is_empty() {
                tracing::info!(
                    "[set_flags_batch] {} {}: 0 done, {} skipped (import), {:?} {}",
                    account.email, mailbox, skipped.len(), flags, action
                );
                return Some(RpcResponse::success(id, json!({"success": true, "written": [], "done": [], "skipped": skipped})));
            }
            let (mailbox_ref, flags_ref, action_ref, sent_ref) = (&mailbox, &flags, &action, &sent);
            let result = state.imap_pool.run_uid_store(&account, true, |mut session| async move {
                let written = imap::set_flags_batch(&mut session, mailbox_ref, sent_ref, flags_ref, action_ref)
                    .await
                    .map_err(|e| format!("Failed to update flags: {}", e))?;
                Ok((written, session, Some(mailbox_ref.clone())))
            })
            .await;
            match result {
                Ok(written) => {
                    tracing::info!(
                        "[set_flags_batch] {} {}: {} done, {} skipped (import), {:?} {} (written {:?})",
                        account.email, mailbox, sent.len(), skipped.len(), flags, action, written
                    );
                    RpcResponse::success(id, json!({"success": true, "written": written, "done": sent, "skipped": skipped}))
                }
                Err(e) => {
                    warn!(
                        "[set_flags_batch] {} {}: {} uid(s) {:?} {} failed: {}",
                        account.email, mailbox, sent.len(), flags, action, e
                    );
                    RpcResponse::error(id, ipc::INTERNAL_ERROR, e)
                }
            }
        }

        "imap_delete_email" => {
            use crate::message_delete::{delete_one, Mode, Provider, Refusal};
            let account = req!(account_arg(&id, params));
            let uid = req!(u32_arg(&id, params, "uid"));
            let mailbox = opt_str_arg(params, "mailbox").unwrap_or_else(|| "INBOX".to_string());
            let mode = match Mode::from_params(params) {
                Ok(mode) => mode,
                Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, e)),
            };
            // Into the deleted-mail bin first (`handlers::deleted`), unless
            // the caller opts out (a purge of every copy, a cleanup rule over
            // mail the vault already holds) or names no account to keep it
            // under. The sequence is the delete core's (`message_delete`).
            let account_id = params.get("account").and_then(|a| a.get("id")).and_then(Value::as_str);
            let bin = account_id.is_some() && params.get("bin").and_then(Value::as_bool).unwrap_or(true);
            match delete_one(state, Provider::Imap(&account), account_id.unwrap_or_default(), &mailbox, uid, mode, bin).await {
                // Where the message went, so the caller can offer an undo
                // instead of a search: both null for a permanent delete.
                // `binId` names its bin copy, for an undo the server cannot do.
                Ok(out) => RpcResponse::success(id, json!({"success": true, "trash": out.trash, "trashUid": out.trash_uid, "binId": out.bin_id})),
                Err(Refusal::BinCapture(e)) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.wire()),
                Err(Refusal::Server(e)) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
                // Unreachable: no generation is checked outside the delete queue.
                Err(Refusal::Renumbered) => RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.bulkIdentityChanged".to_string()),
            }
        }

        "imap_ensure_sent_mailbox" => {
            let account = req!(account_arg(&id, params));
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let path = imap::ensure_sent_mailbox(&mut session).await?;
                Ok((path, session, None))
            })
            .await;
            match result {
                // Bare string, matching the deleted Tauri command's
                // `Result<String, String>` — api.js uses the reply directly
                // as the resolved mailbox path, not a `{path: ...}` wrapper.
                Ok(path) => RpcResponse::success(id, json!(path)),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        // All three folder-management routes report `None` as the pooled
        // session's last-selected mailbox: CREATE changes the hierarchy
        // under it, and RENAME/DELETE send CLOSE, so whatever the socket had
        // selected before is no longer selected.
        "imap_create_mailbox" => {
            let account = req!(account_arg(&id, params));
            let path = req!(str_arg(&id, params, "path"));
            let result = with_priority(&state.imap_pool, &account, |mut session| async move {
                imap::create_mailbox(&mut session, &path).await?;
                Ok(((), session, None))
            })
            .await;
            match result {
                Ok(()) => RpcResponse::success(id, json!({"success": true})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_rename_mailbox" => {
            let account = req!(account_arg(&id, params));
            let from = req!(str_arg(&id, params, "from"));
            let to = req!(str_arg(&id, params, "to"));
            let result = with_priority(&state.imap_pool, &account, |mut session| async move {
                imap::rename_mailbox(&mut session, &from, &to).await?;
                Ok(((), session, None))
            })
            .await;
            match result {
                Ok(()) => RpcResponse::success(id, json!({"success": true})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_delete_mailbox" => {
            let account = req!(account_arg(&id, params));
            let paths = req!(vec_arg::<String>(&id, params, "paths"));
            let result = with_priority(&state.imap_pool, &account, |mut session| async move {
                let n = imap::delete_mailbox(&mut session, &paths).await?;
                Ok((n, session, None))
            })
            .await;
            match result {
                Ok(deleted) => RpcResponse::success(id, json!({"success": true, "deleted": deleted})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_find_message_id" => {
            let account = req!(account_arg(&id, params));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let stop_on_first = params.get("stopOnFirst").and_then(Value::as_bool).unwrap_or(true);
            let result = with_background(&state.imap_pool, &account, |mut session| async move {
                let result = imap::find_message_id(&mut session, &message_id, stop_on_first).await?;
                // A sweep SELECTs many folders and can end on one whose
                // SELECT was refused, so it has no single answer for the
                // pool's bookkeeping — None says so rather than naming a
                // folder that may not be selected.
                Ok((result, session, None))
            })
            .await;
            match result {
                // Bare serialized probe struct
                // ({messageId, found, searched, failed, complete}) — api.js
                // returns this straight through, no wrapper.
                Ok(probe) => match serde_json::to_value(&probe) {
                    Ok(v) => RpcResponse::success(id, v),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, format!("Serialize probe: {}", e)),
                },
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "imap_disconnect" => {
            let account = req!(account_arg(&id, params));
            state.imap_pool.disconnect(&account).await;
            RpcResponse::success(id, json!({"success": true}))
        }

        "imap_move_emails" => {
            let account = req!(account_arg(&id, params));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            let source_mailbox = req!(str_arg(&id, params, "sourceMailbox"));
            let target_mailbox = req!(str_arg(&id, params, "targetMailbox"));
            // Capabilities are cached when a session is CREATED, so read them
            // inside the closure, after checkout — a read before it sees an
            // empty map on the first call of a process and takes the slow
            // COPY path.
            //
            // A dead pooled socket at the opening SELECT is asked again on a
            // new connection (`run_retrying_unsent`); past it the MOVE, or a
            // COPY that may have landed, is never re-sent.
            let pool_ref: &ImapPool = &state.imap_pool;
            let acct = &account;
            let owner = params.get("account").and_then(|a| a.get("id")).and_then(Value::as_str).unwrap_or_default();
            let stamp = state.account_lifecycle.capture(owner);
            // Parallel to `uids`: where an undo puts the saved copies back, when
            // the message was listed in another folder than the one it was in.
            #[derive(serde::Deserialize)]
            struct CopiesTo {
                mailbox: String,
                uids: Vec<u32>,
            }
            let copies_to: Option<CopiesTo> = params.get("copiesTo").and_then(|v| serde_json::from_value(v.clone()).ok());
            // Parallel to `uids`: what a message the folder no longer holds is found by.
            let message_ids: Vec<Option<String>> =
                params.get("messageIds").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
            let (source_mailbox, target_mailbox, uids) = (&source_mailbox, &target_mailbox, &uids);
            let result = state.imap_pool.run_retrying_unsent(&account, true, |mut session| async move {
                let has_move = pool_ref.has_capability(acct, "MOVE").await;
                let has_uidplus = pool_ref.has_capability(acct, "UIDPLUS").await;
                let result = imap::move_uids(&mut session, source_mailbox, target_mailbox, uids, has_move, has_uidplus).await?;
                Ok((result, session, Some(source_mailbox.clone())))
            })
            .await;
            match result {
                // `newUids` is null on a server without UIDPLUS: it reported
                // no COPYUID, and a guessed destination uid addresses the
                // wrong message.
                Ok(outcome) => {
                    let lost: Vec<(u32, String)> = uids
                        .iter()
                        .zip(message_ids)
                        .filter(|(uid, _)| outcome.missing.contains(uid))
                        .filter_map(|(uid, mid)| Some((*uid, mid?)))
                        .collect();
                    // Its own session: what the first command moved stays moved,
                    // and is reported, whatever happens to this one.
                    let found = if lost.is_empty() {
                        Vec::new()
                    } else {
                        with_priority(pool_ref, acct, |mut session| async move {
                            let has_move = pool_ref.has_capability(acct, "MOVE").await;
                            let has_uidplus = pool_ref.has_capability(acct, "UIDPLUS").await;
                            let found = imap::move_missing(&mut session, source_mailbox, target_mailbox, &lost, has_move, has_uidplus).await?;
                            Ok((found, session, None))
                        })
                        .await
                        .unwrap_or_else(|e| {
                            warn!("[move] could not look for the messages {} no longer holds: {}", source_mailbox, e);
                            Vec::new()
                        })
                    };
                    let missing: Vec<u32> =
                        outcome.missing.into_iter().filter(|uid| !found.iter().any(|f| f.uid == *uid)).collect();
                    let new_uid: std::collections::HashMap<u32, u32> =
                        outcome.pairs.into_iter().chain(found.iter().filter_map(|f| Some((f.uid, f.new_uid?)))).collect();
                    let moved = uids.iter().enumerate().filter(|(_, uid)| !missing.contains(uid));
                    let from = |uid: &u32| (source_mailbox.clone(), *uid);
                    match copies_to.filter(|c| c.uids.len() == uids.len()) {
                        Some(c) => {
                            let back = moved.map(|(i, uid)| (from(uid), (c.mailbox.clone(), c.uids[i]))).collect();
                            crate::copy_follow::follow(state, stamp, back).await;
                        }
                        None => {
                            let moved = moved.map(|(_, uid)| (from(uid), new_uid.get(uid).copied())).collect();
                            crate::copy_follow::follow_imap(state, acct, stamp, target_mailbox, moved).await;
                        }
                    }
                    RpcResponse::success(
                        id,
                        json!({
                            "success": true, "moved": outcome.moved + found.len() as u32,
                            "newUids": outcome.new_uids, "missing": missing, "found": found,
                        }),
                    )
                }
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mock_imap::state::{synthetic_mailbox, Mailbox, Message};
    use mock_imap::{MockImap, Scenario};

    fn st(mail_dir_ok: bool) -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-imap-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = DaemonState::for_test(dir.clone(), dir, mail_dir_ok);
        seed_test_accounts(&state);
        state
    }

    fn seed_test_accounts(state: &Arc<DaemonState>) {
        std::fs::write(state.app_dir.join("accounts.json"), r#"[{"id":"acc1"},{"id":"user@example.com"}]"#).unwrap();
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap(),
        );
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    /// Every test dials a real (mock) socket, so this must be set before the
    /// connection is attempted — same env var, same reasoning as
    /// `server.rs`'s own sync.now test. Always "1", so unlike
    /// `MAILVAULT_TEST_CREDENTIALS` (a per-test path) two tests racing this
    /// set is harmless.
    fn plaintext() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    }

    fn account_json(server: &MockImap) -> Value {
        json!({
            "email": "user@example.com",
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
        })
    }

    #[tokio::test]
    async fn get_mailboxes_lists_the_servers_folders() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")).mailbox(Mailbox::new("Archive")));
        let s = st(true);

        let resp = call(&s, "imap_get_mailboxes", json!({"account": account_json(&server)})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        let names: Vec<String> =
            result["mailboxes"].as_array().unwrap().iter().map(|m| m["path"].as_str().unwrap().to_string()).collect();
        assert!(names.contains(&"INBOX".to_string()));
        assert!(names.contains(&"Archive".to_string()));
    }

    #[tokio::test]
    async fn get_emails_pages_the_selected_mailbox() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);

        let resp = call(&s, "imap_get_emails", json!({"account": account_json(&server), "mailbox": "INBOX"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["total"], json!(3));
        assert_eq!(result["emails"].as_array().unwrap().len(), 3);
        assert_eq!(result["page"], json!(1));
        assert_eq!(result["limit"], json!(200));
        assert_eq!(result["uidValidity"], json!(1));
        assert_eq!(result["nativeIdentity"]["mailbox"], json!("INBOX"));
        assert_eq!(result["nativeIdentity"]["originHash"].as_str().map(str::len), Some(64));
    }

    #[tokio::test]
    async fn native_batch_uses_its_own_select_not_an_earlier_status() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let s = st(true);
        let account = account_json(&server);
        let status = call(&s, "imap_check_mailbox_status", json!({"account": account, "mailbox": "INBOX"})).await.result.unwrap();
        assert_eq!(status["uidValidity"], 1);
        server.mutate(|state| state.mailboxes[0].uid_validity = 42);
        let batch = call(&s, "imap_get_emails", json!({"account": account, "mailbox": "INBOX"})).await.result.unwrap();
        assert_eq!(batch["nativeIdentity"]["uidValidity"], 42);
        assert_eq!(batch["uidValidity"], 42);
    }

    #[tokio::test]
    async fn check_mailbox_status_answers_exists_and_uid_next() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let s = st(true);

        let resp = call(&s, "imap_check_mailbox_status", json!({"account": account_json(&server), "mailbox": "INBOX"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["exists"], json!(2));
        assert_eq!(result["uidNext"], json!(3));
    }

    #[tokio::test]
    async fn folder_status_is_a_bare_array_not_wrapped() {
        plaintext();
        let server =
            MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)).mailbox(synthetic_mailbox("Archive", 2)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_folder_status",
            json!({"account": account_json(&server), "mailboxes": ["INBOX", "Archive"]}),
        )
        .await;
        let result = resp.result.expect("success");
        assert!(result.is_array(), "must be a bare array, api.js returns it directly: {result:?}");
        let paths: Vec<String> = result.as_array().unwrap().iter().map(|m| m["path"].as_str().unwrap().to_string()).collect();
        assert!(paths.contains(&"INBOX".to_string()) && paths.contains(&"Archive".to_string()));
    }

    #[tokio::test]
    async fn search_all_uids_returns_every_uid_ascending() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);

        let resp = call(&s, "imap_search_all_uids", json!({"account": account_json(&server), "mailbox": "INBOX"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["uids"], json!([1, 2, 3]));
    }

    #[tokio::test]
    async fn fetch_headers_by_uids_returns_only_the_asked_uids() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_fetch_headers_by_uids",
            json!({"account": account_json(&server), "mailbox": "INBOX", "uids": [1, 3]}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["total"], json!(3));
        let uids: Vec<u32> = result["emails"].as_array().unwrap().iter().map(|e| e["uid"].as_u64().unwrap() as u32).collect();
        assert_eq!(uids.len(), 2);
        assert_eq!(result["uidValidity"], json!(1));
        assert_eq!(result["nativeIdentity"]["uidValidity"], json!(1));
        assert!(uids.contains(&1) && uids.contains(&3));
    }

    fn mailbox_with_modseqs() -> Mailbox {
        let mut mb = Mailbox::new("INBOX");
        for (uid, modseq) in [(1u32, 10u64), (2, 20), (3, 30), (4, 40)] {
            mb.add(
                Message::new(
                    uid,
                    format!("From: a@example.com\nSubject: Msg {uid}\n\nBody {uid}\n"),
                )
                .with_modseq(modseq),
            );
        }
        mb.highest_modseq = 40;
        mb
    }

    #[tokio::test]
    async fn fetch_changed_flags_filters_out_uids_at_or_before_since() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mailbox_with_modseqs()));
        let s = st(true);

        let resp = call(
            &s,
            "imap_fetch_changed_flags",
            json!({"account": account_json(&server), "mailbox": "INBOX", "sinceModseq": 20}),
        )
        .await;
        let result = resp.result.expect("success");
        let uids: Vec<u32> = result["changes"].as_array().unwrap().iter().map(|c| c["uid"].as_u64().unwrap() as u32).collect();
        assert_eq!(uids, vec![3, 4], "MODSEQ <= since must be filtered out");
    }

    #[tokio::test]
    async fn get_email_returns_the_full_body() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let s = st(true);

        let resp = call(&s, "imap_get_email", json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["email"]["uid"], json!(1));
    }

    #[tokio::test]
    async fn get_email_for_a_gone_uid_is_an_e_uid_gone_error() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let s = st(true);

        let resp = call(&s, "imap_get_email", json!({"account": account_json(&server), "uid": 99, "mailbox": "INBOX"})).await;
        let err = resp.error.expect("must be an error");
        assert!(err.message.starts_with("E_UID_GONE:"), "{}", err.message);
    }

    fn write_settings(dir: &std::path::Path, state: Value) {
        std::fs::write(dir.join("frontend-settings.json"), json!({"mailvault-settings": {"state": state}}).to_string()).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_prepared_body_cannot_recreate_retired_new_mailbox() {
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(dir.path().join("vault"), dir.path().to_path_buf(), true);
        std::fs::write(dir.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path())).unwrap(),
        );
        write_settings(dir.path(), json!({"fetchMode": "hoarder"}));

        let (entered_rx, release_tx) = PREPARED_CACHE_GATES.hold(state.app_dir.clone());
        let held = Arc::clone(&state);
        let old_stamp = state.account_lifecycle.capture("a").unwrap();
        let old = tokio::spawn(async move {
            auto_cache(&held, old_stamp, "new-folder".into(), 7,
                b"From: a@example.test\r\nSubject: Old\r\n\r\nOld body".to_vec(), None, true).await
        });
        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).expect("real prepare_store finished");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
        let a_tree = state.data_dir.join("Maildir").join("a");
        let _ = std::fs::remove_dir_all(&a_tree);
        release_tx.send(()).unwrap();
        let cached = old.await.unwrap();
        let a_recreated = a_tree.exists();
        let b_cached = auto_cache(&state, state.account_lifecycle.capture("b").unwrap(), "INBOX".into(), 1,
            b"From: b@example.test\r\nSubject: B\r\n\r\nB body".to_vec(), None, true).await.unwrap();
        let b_exists = state.data_dir.join("Maildir").join("b").join("INBOX").join("cur").exists();
        assert!(!a_recreated, "old prepared body recreated retired account tree; cached={cached:?}, B cached={b_cached}, B exists={b_exists}");
        assert!(cached.is_err(), "revoked body must be refused, not reported cached");
        assert!(b_cached && b_exists, "independent B cache must still work");
    }

    #[tokio::test]
    async fn get_email_light_auto_caches_to_the_vault_and_nudges_the_index() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let (tmp, s) = {
            let dir = std::env::temp_dir().join(format!("mv-imap-light-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let state = DaemonState::for_test(dir.clone(), dir.clone(), true);
            seed_test_accounts(&state);
            (dir, state)
        };
        // The synthetic message is dated 2026-01-01: a mode that keeps every
        // body, so this test does not start failing as the calendar moves.
        write_settings(&tmp, json!({"fetchMode": "hoarder"}));

        let resp = call(
            &s,
            "imap_get_email_light",
            json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX", "accountId": "acc1"}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["email"]["uid"], json!(1));
        // `raw_source_bytes` is `#[serde(skip)]` on `LightFullEmail` — the
        // light payload must not carry it under any key. `email` itself must
        // still be an object with real fields, so this isn't vacuously true
        // of e.g. a null/missing `email`.
        assert!(result["email"].is_object() && !result["email"].as_object().unwrap().is_empty());
        let keys: Vec<&String> = result["email"].as_object().unwrap().keys().collect();
        assert!(
            keys.iter().all(|k| !k.to_lowercase().contains("raw")),
            "no raw-source key of any name may appear: {keys:?}"
        );

        let cur = tmp.join("Maildir").join("acc1").join("INBOX").join("cur");
        let files: Vec<_> = std::fs::read_dir(&cur).unwrap().collect();
        assert_eq!(files.len(), 1, "the light fetch must auto-cache the .eml to the vault: {cur:?}");
        assert_eq!(result["cached"], json!(true));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn light_state() -> (std::path::PathBuf, Arc<DaemonState>) {
        let dir = std::env::temp_dir().join(format!("mv-imap-mode-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = DaemonState::for_test(dir.clone(), dir.clone(), true);
        seed_test_accounts(&state);
        (dir, state)
    }

    fn cached_files(dir: &std::path::Path) -> Vec<String> {
        let cur = dir.join("Maildir").join("acc1").join("INBOX").join("cur");
        let mut names: Vec<String> = std::fs::read_dir(&cur)
            .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
            .unwrap_or_default();
        names.sort();
        names
    }

    fn dated_message(uid: u32, date: &str) -> Message {
        Message::new(uid, format!("From: a@example.com\r\nSubject: Msg {uid}\r\nDate: {date}\r\nMessage-ID: <m{uid}@example.com>\r\n\r\nBody {uid}\r\n"))
    }

    /// On Demand: the body is shown, never written to disk.
    #[tokio::test]
    async fn get_email_light_writes_nothing_for_an_on_demand_account() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let (dir, s) = light_state();
        write_settings(&dir, json!({"fetchMode": "onDemand", "localCacheDurationMonths": 3}));

        let resp = call(
            &s,
            "imap_get_email_light",
            json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX", "accountId": "acc1"}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true), "the body is still shown");
        assert_eq!(result["cached"], json!(false));
        assert!(cached_files(&dir).is_empty(), "On Demand writes no cache copy");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Keep Recent: a message the user opens is cached whatever its date
    /// (it reads offline and has its attachments); the backfill pipeline's
    /// fetch keeps only bodies inside the window.
    #[tokio::test]
    async fn get_email_light_caches_an_opened_message_and_backfills_only_inside_the_window() {
        plaintext();
        let recent = (chrono::Utc::now() - chrono::Duration::days(2)).to_rfc2822();
        let mut inbox = Mailbox::new("INBOX");
        inbox.add(dated_message(1, &recent));
        inbox.add(dated_message(2, "Thu, 01 Jan 2015 00:00:00 +0000"));
        inbox.add(dated_message(3, "Thu, 01 Jan 2015 00:00:00 +0000"));
        let server = MockImap::start(Scenario::new().mailbox(inbox));
        let (dir, s) = light_state();
        write_settings(&dir, json!({"fetchMode": "keepRecent", "localCacheDurationMonths": 3}));

        // (uid, intent, cached): an open (no intent, or "export") caches the
        // old message; the backfill pipeline caches only the recent one.
        for (uid, intent, cached) in [(2, None, true), (1, Some("backfill"), true), (3, Some("backfill"), false), (3, Some("export"), true)] {
            let mut params = json!({"account": account_json(&server), "uid": uid, "mailbox": "INBOX", "accountId": "acc1"});
            if let Some(intent) = intent {
                params["intent"] = json!(intent);
            }
            let resp = call(&s, "imap_get_email_light", params).await;
            let result = resp.result.expect("success");
            assert_eq!(result["success"], json!(true));
            assert_eq!(result["cached"], json!(cached), "uid {uid} intent {intent:?}");
        }
        let files = cached_files(&dir);
        assert_eq!(files.len(), 3, "{files:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }


    // ── The daily download limit: download-ahead is refused, opening is not ──

    const NOON: i64 = 1_773_144_000_000; // 2026-03-10T12:00:00Z
    const MIB: u64 = 1024 * 1024;

    /// Hoarder mode (every body is kept, so `cached` is about the limit and not
    /// the window) with a 1 MiB daily limit ON for `acc1`, all of it spent on
    /// the UTC day the state's clock is stopped at.
    fn spent_limit(dir: &std::path::Path, s: &Arc<DaemonState>) {
        s.clock.set(NOON);
        write_settings(dir, json!({
            "fetchMode": "hoarder",
            "transferLimits": {"acc1": {"capEnabled": true, "dailyDownLimitBytes": MIB}},
        }));
        mailvault_core::app_db::with(dir, |c| mailvault_core::app_db::stats::add(c, "acc1", "2026-03-10", "daemon", MIB, 0)).unwrap();
    }

    fn light_params(server: &MockImap, uid: u32, intent: Option<&str>) -> Value {
        let mut params = json!({"account": account_json(server), "uid": uid, "mailbox": "INBOX", "accountId": "acc1"});
        if let Some(intent) = intent {
            params["intent"] = json!(intent);
        }
        params
    }

    #[tokio::test]
    async fn download_ahead_is_refused_at_the_limit_but_an_opened_message_is_not() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let (dir, s) = light_state();
        spent_limit(&dir, &s);

        // Download-ahead: a typed success-shaped payload, no server contact.
        let resp = call(&s, "imap_get_email_light", light_params(&server, 1, Some("backfill"))).await;
        let refused = resp.result.expect("limitReached is a payload, not an RPC error");
        assert_eq!(refused["success"], json!(false));
        assert_eq!(refused["limitReached"], json!(true));
        assert_eq!(refused["limitBytes"], json!(MIB));
        assert_eq!(refused["resumeAfterMs"], json!(NOON + 12 * 60 * 60 * 1000), "the next UTC midnight");
        assert_eq!(refused["uid"], json!(1));
        assert_eq!(refused["mailbox"], json!("INBOX"));
        assert_eq!(server.count_commands("BODY.PEEK[]"), 0, "a refused fetch sends the server nothing");
        assert!(cached_files(&dir).is_empty());

        // The same message, opened (no intent) or exported: everyday mail.
        for (uid, intent) in [(1, None), (2, Some("export"))] {
            let resp = call(&s, "imap_get_email_light", light_params(&server, uid, intent)).await;
            let opened = resp.result.expect("success");
            assert_eq!(opened["success"], json!(true), "uid {uid} intent {intent:?} is never refused");
            assert_eq!(opened["cached"], json!(true));
        }
        assert_eq!(cached_files(&dir).len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn download_ahead_carries_on_after_the_clock_crosses_utc_midnight_and_with_the_cap_off() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let (dir, s) = light_state();
        spent_limit(&dir, &s);

        let refused = call(&s, "imap_get_email_light", light_params(&server, 1, Some("backfill"))).await.result.unwrap();
        assert_eq!(refused["limitReached"], json!(true));

        // Past midnight the day's tally is empty.
        s.clock.advance(13 * 60 * 60 * 1000);
        let next = call(&s, "imap_get_email_light", light_params(&server, 1, Some("backfill"))).await.result.unwrap();
        assert_eq!(next["success"], json!(true));
        assert_eq!(next["cached"], json!(true));

        // The cap switched off (same clock, same spent day): nothing is refused.
        s.clock.set(NOON);
        write_settings(&dir, json!({
            "fetchMode": "hoarder",
            "transferLimits": {"acc1": {"capEnabled": false, "dailyDownLimitBytes": MIB}},
        }));
        let off = call(&s, "imap_get_email_light", light_params(&server, 2, Some("backfill"))).await.result.unwrap();
        assert_eq!(off["success"], json!(true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// IDLE arrivals are everyday mail: `cache_arrivals` fetches and keeps
    /// them however spent the day's limit is.
    #[tokio::test]
    async fn idle_arrivals_are_cached_even_when_the_limit_is_spent() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let (dir, s) = light_state();
        spent_limit(&dir, &s);
        let account: crate::sync_engine::SyncAccount = serde_json::from_value(json!({
            "id": "acc1",
            "email": "user@example.com",
            "imapConfig": {
                "email": "user@example.com", "password": "hunter2",
                "imapHost": server.host(), "imapPort": server.port(),
            }
        }))
        .unwrap();

        cache_arrivals(&s, s.account_lifecycle.capture(&account.id).unwrap(), &account, "INBOX", &[1, 2]).await;

        assert_eq!(cached_files(&dir).len(), 2, "both arrivals were downloaded and kept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_that_cannot_be_read_are_an_error_never_defaults() {
        let dir = std::env::temp_dir().join(format!("mv-imap-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(fetch_policy(&dir, "acc1").is_err(), "missing file");
        std::fs::write(dir.join("frontend-settings.json"), "{\"mailvault-settings\": {\"sta").unwrap();
        assert!(fetch_policy(&dir, "acc1").is_err(), "a file caught mid-write");
        std::fs::write(dir.join("frontend-settings.json"), json!({"other": 1}).to_string()).unwrap();
        assert!(fetch_policy(&dir, "acc1").is_err(), "no mailvault-settings.state object");
        write_settings(&dir, json!({"fetchMode": "hoarder", "hiddenAccounts": {"hidden": true}}));
        assert_eq!(fetch_policy(&dir, "acc1").unwrap().map(|p| p.mode), Some(FetchMode::Hoarder));
        assert_eq!(fetch_policy(&dir, "hidden").unwrap(), None, "a hidden account has no policy");
        // The download gates alone fall back, and to keeping every body: a
        // gate that cannot read the mode must not drop a Hoarder account's
        // mail. No Premium worker starts on the guess.
        std::fs::remove_file(dir.join("frontend-settings.json")).unwrap();
        let fallback = download_policy(&dir, "acc1").expect("the gates still write");
        assert!(fallback.caches_fetched(false, Some(1_420_070_400_000), now_ms()), "an old body fetched ahead is kept");
        assert!(!fallback.runs_hoarder_worker());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn get_email_light_for_a_gone_uid_is_a_success_payload_not_an_error() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_get_email_light",
            json!({"account": account_json(&server), "uid": 99, "mailbox": "INBOX"}),
        )
        .await;
        let result = resp.result.expect("gone is a success payload, not an RPC error");
        assert_eq!(result["success"], json!(false));
        assert_eq!(result["gone"], json!(true));
        assert_eq!(result["uid"], json!(99));
    }

    /// A cache write that cannot land (vault unreachable) must not fail the
    /// fetch itself — the app's own `imap_get_email_light` only `warn!`s.
    #[tokio::test]
    async fn get_email_light_still_succeeds_when_the_vault_is_unavailable() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let s = st(false);

        let resp = call(&s, "imap_get_email_light", json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX"})).await;
        let result = resp.result.expect("the fetch must still succeed");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["cached"], json!(false), "a cache write that did not land is not reported as cached");
    }

    #[tokio::test]
    async fn search_emails_with_no_criteria_matches_nothing() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let s = st(true);

        let resp = call(&s, "imap_search_emails", json!({"account": account_json(&server), "mailbox": "INBOX"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["total"], json!(0));
        assert_eq!(result["emails"], json!([]));
    }

    // ── Task 5.4b: write-path + lifecycle ───────────────────────────────────

    #[tokio::test]
    async fn test_connection_succeeds_against_a_reachable_server() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(&s, "imap_test_connection", json!({"account": account_json(&server)})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
    }

    /// The add-account form says what the test reached: the server and port,
    /// how many messages INBOX holds, and the address mail will leave as (the
    /// send-as address when the account has one, not the login).
    #[tokio::test]
    async fn test_connection_success_says_what_it_reached() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);
        let mut account = account_json(&server);
        account["fromEmail"] = json!("alias@example.com");

        let resp = call(&s, "imap_test_connection", json!({"account": account})).await;

        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["host"], json!(server.host()));
        assert_eq!(result["port"], json!(server.port()));
        assert_eq!(result["messageCount"], json!(3));
        assert_eq!(result["fromAddress"], json!("alias@example.com"));
    }

    /// No INBOX to count: the test still passes, with a null count.
    #[tokio::test]
    async fn test_connection_success_without_an_inbox_count_is_still_success() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailboxes(vec![Mailbox::new("Archive")]));
        let s = st(true);

        let resp = call(&s, "imap_test_connection", json!({"account": account_json(&server)})).await;

        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["messageCount"], json!(null));
        assert_eq!(result["fromAddress"], json!("user@example.com"));
    }

    /// The account form says what failed: a closed port is "refused", with the
    /// host and port it was on, not the raw socket error as the whole message.
    #[tokio::test]
    async fn test_connection_to_a_closed_port_says_what_failed() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let s = st(true);
        let account = json!({"email": "a@b.co", "password": "x", "imapHost": "127.0.0.1", "imapPort": port});

        let resp = call(&s, "imap_test_connection", json!({"account": account})).await;

        let result = resp.result.expect("a failed test is a result, not an RPC error");
        assert_eq!(result["success"], json!(false));
        assert_eq!(result["errorCode"], json!("refused"), "error was: {}", result["error"]);
        assert_eq!(result["host"], json!("127.0.0.1"));
        assert_eq!(result["port"], json!(port));
        assert!(result["error"].as_str().is_some_and(|e| e.contains("127.0.0.1")), "the text stays");
    }

    /// The first connection stalls in the greeting past `GREETING_TIMEOUT`;
    /// the retry is a fresh connection the fault does not touch. The handler
    /// must not wrap this in its own timeout — that would cut the retry off
    /// before it gets a chance to succeed.
    #[tokio::test]
    async fn test_connection_retries_once_after_a_stalled_first_attempt() {
        plaintext();
        let server = MockImap::start(Scenario::new().fault(
            mock_imap::Trigger::OnNthConnect(1),
            mock_imap::Action::Delay(std::time::Duration::from_secs(16)),
        ));
        let s = st(true);

        let resp = call(&s, "imap_test_connection", json!({"account": account_json(&server)})).await;
        let result = resp.result.expect("success after one retry");
        assert_eq!(result["success"], json!(true));
        assert_eq!(server.connection_count(), 2, "expected exactly one retry (two connections)");
    }

    /// The verb of a logged command line (`A3 UID STORE ...` -> `UID STORE`).
    fn verbs(server: &MockImap, verb: &str) -> Vec<String> {
        server.commands().into_iter().filter(|c| c.to_uppercase().contains(&format!(" {verb} "))).collect()
    }

    fn seen_on(server: &MockImap, uid: u32) -> bool {
        server.state().find("INBOX").unwrap().by_uid(uid).unwrap().has_flag("\\Seen")
    }

    #[tokio::test]
    async fn set_flags_batch_selects_once_and_stores_every_uid_in_one_command() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_set_flags_batch",
            json!({"account": account_json(&server), "mailbox": "INBOX", "uids": [1, 2, 3], "flags": ["\\Seen"], "action": "add"}),
        )
        .await;
        let result = resp.result.unwrap_or_else(|| panic!("success: {:?}", resp.error.map(|e| e.message)));
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["written"], json!(["\\Seen"]));
        assert_eq!(result["done"], json!([1, 2, 3]));
        assert_eq!(result["skipped"], json!([]));
        assert_eq!(verbs(&server, "SELECT").len(), 1, "one SELECT: {:?}", server.commands());
        let stores = verbs(&server, "STORE");
        assert_eq!(stores.len(), 1, "one UID STORE: {stores:?}");
        assert!(stores[0].contains("UID STORE 1:3 +FLAGS.SILENT"), "{stores:?}");
        assert!((1..=3).all(|uid| seen_on(&server, uid)), "every uid carries \\Seen on the server");

        let resp = call(
            &s,
            "imap_set_flags_batch",
            json!({"account": account_json(&server), "mailbox": "INBOX", "uids": [1, 3], "flags": ["\\Seen"], "action": "remove"}),
        )
        .await;
        assert_eq!(resp.result.expect("success")["done"], json!([1, 3]));
        assert!(!seen_on(&server, 1) && seen_on(&server, 2) && !seen_on(&server, 3));
    }

    #[tokio::test]
    async fn set_flags_batch_never_sends_an_import_range_uid() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);
        let import = 0xC000_0001u32;

        let resp = call(
            &s,
            "imap_set_flags_batch",
            json!({"account": account_json(&server), "mailbox": "INBOX", "uids": [1, import, 3], "flags": ["\\Flagged"], "action": "add"}),
        )
        .await;
        let result = resp.result.unwrap_or_else(|| panic!("success: {:?}", resp.error.map(|e| e.message)));
        assert_eq!(result["done"], json!([1, 3]));
        assert_eq!(result["skipped"], json!([import]));
        let stores = verbs(&server, "STORE");
        assert_eq!(stores.len(), 1, "{stores:?}");
        assert!(stores[0].contains("UID STORE 1,3 "), "{stores:?}");
        assert!(!stores[0].contains(&import.to_string()), "the import uid reached the server: {stores:?}");
    }

    #[tokio::test]
    async fn set_flags_batch_of_only_import_uids_never_connects() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let s = st(true);
        let uids = [0xC000_0001u32, 0xC000_0002];

        let resp = call(
            &s,
            "imap_set_flags_batch",
            json!({"account": account_json(&server), "mailbox": "INBOX", "uids": uids, "flags": ["\\Seen"], "action": "add"}),
        )
        .await;
        let result = resp.result.unwrap_or_else(|| panic!("success: {:?}", resp.error.map(|e| e.message)));
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["done"], json!([]));
        assert_eq!(result["skipped"], json!(uids));
        assert_eq!(server.connection_count(), 0, "no connection for a batch with nothing to send");
        assert!(server.commands().is_empty(), "{:?}", server.commands());
    }

    #[tokio::test]
    async fn set_flags_adds_a_flag_and_reports_what_was_written() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_set_flags",
            json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX", "flags": ["\\Seen"]}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["written"], json!(["\\Seen"]));
    }

    #[tokio::test]
    async fn delete_email_permanent_reports_null_trash() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let s = st(true);

        let resp = call(
            &s,
            "imap_delete_email",
            json!({"account": account_json(&server), "uid": 1, "mailbox": "INBOX", "mode": "permanent"}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["trash"], json!(null), "permanent delete addresses nothing to undo to");
        assert_eq!(result["trashUid"], json!(null));
    }

    #[tokio::test]
    async fn ensure_sent_mailbox_returns_a_bare_string_not_an_object() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("Sent").with_attrs(&["\\Sent"])));
        let s = st(true);

        let resp = call(&s, "imap_ensure_sent_mailbox", json!({"account": account_json(&server)})).await;
        let result = resp.result.expect("success");
        assert_eq!(result, json!("Sent"), "the Tauri twin returned Result<String, _> bare, not {{path: ...}}");
    }

    #[tokio::test]
    async fn create_mailbox_makes_the_folder_on_the_server() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(&s, "imap_create_mailbox", json!({"account": account_json(&server), "path": "Projects/Alpha"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert!(server.state().find("Projects/Alpha").is_some());
    }

    #[tokio::test]
    async fn rename_mailbox_renames_on_the_server() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("Projects")));
        let s = st(true);

        let resp = call(&s, "imap_rename_mailbox", json!({"account": account_json(&server), "from": "Projects", "to": "Work"})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert!(server.state().find("Work").is_some() && server.state().find("Projects").is_none());
    }

    #[tokio::test]
    async fn delete_mailbox_deletes_and_reports_the_count() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("Old")));
        let s = st(true);

        let resp = call(&s, "imap_delete_mailbox", json!({"account": account_json(&server), "paths": ["Old"]})).await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["deleted"], json!(1));
        assert!(server.state().find("Old").is_none());
    }

    #[tokio::test]
    async fn find_message_id_returns_the_bare_probe_shape_not_wrapped() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")).mailbox(Mailbox::new("Archive")));
        let s = st(true);

        let resp = call(
            &s,
            "imap_find_message_id",
            json!({"account": account_json(&server), "messageId": "<gone@example.com>", "stopOnFirst": false}),
        )
        .await;
        let result = resp.result.expect("success");
        // Bare MessageIdProbe fields, no `success`/`result` wrapper key —
        // api.js's findMessageId returns this straight through.
        assert_eq!(result["messageId"], json!("<gone@example.com>"));
        assert_eq!(result["found"], json!([]));
        assert_eq!(result["searched"].as_array().unwrap().len(), 2);
        assert!(result["failed"].as_array().unwrap().is_empty());
        assert_eq!(result["complete"], json!(true), "two folders, both answered, neither had it");
    }

    #[tokio::test]
    async fn disconnect_is_a_success_no_op_when_nothing_is_pooled() {
        let s = st(true);
        let resp = call(
            &s,
            "imap_disconnect",
            json!({"account": {"email": "user@example.com", "password": "x", "imapHost": "127.0.0.1", "imapPort": 1}}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
    }

    #[tokio::test]
    async fn move_emails_moves_the_uid_and_reports_how_many() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)).mailbox(Mailbox::new("Archive")));
        let s = st(true);

        let resp = call(
            &s,
            "imap_move_emails",
            json!({"account": account_json(&server), "uids": [1], "sourceMailbox": "INBOX", "targetMailbox": "Archive"}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["moved"], json!(1));
        assert!(server.state().find("Archive").unwrap().by_uid(1).is_some(), "message must have actually landed in Archive");
    }

    /// The folder shown no longer holds it: it is found by Message-ID and moved
    /// from where it is. Without an id it is only reported missing.
    #[tokio::test]
    async fn move_emails_finds_a_message_that_left_the_folder() {
        plaintext();
        let mut elsewhere = Mailbox::new("Work");
        elsewhere.add(mock_imap::Message::new(1, b"Subject: s\r\nMessage-ID: <gone@x>\r\n\r\nbody\r\n".to_vec()));
        let server = MockImap::start(
            Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)).mailbox(elsewhere).mailbox(Mailbox::new("Junk")),
        );
        let s = st(true);
        let ask = |ids: Value| json!({"account": account_json(&server), "uids": [1, 47, 48], "messageIds": ids, "sourceMailbox": "INBOX", "targetMailbox": "Junk"});

        let r = call(&s, "imap_move_emails", ask(json!([null, "<gone@x>", null]))).await.result.expect("success");
        assert_eq!(r["moved"], json!(2));
        assert_eq!(r["newUids"], json!([1]));
        assert_eq!(r["found"], json!([{"uid": 47, "from": "Work", "newUid": 2}]));
        assert_eq!(r["missing"], json!([48]));
        assert_eq!(server.state().find("Junk").unwrap().messages.len(), 2);
    }

    fn mail(uid: u32, id: &str) -> Message {
        Message::new(uid, format!("Subject: {id}\r\nMessage-ID: <{id}@x>\r\n\r\n{id}\r\n").into_bytes())
    }

    fn folder(name: &str, mails: &[(u32, &str)]) -> Mailbox {
        let mut m = Mailbox::new(name);
        for (uid, id) in mails {
            m.add(mail(*uid, id));
        }
        m
    }

    fn own_account(server: &MockImap) -> Value {
        let mut account = account_json(server);
        account["id"] = json!("acc1");
        account
    }

    fn copies(list: &[(u32, &str)]) -> Vec<(u32, String)> {
        list.iter().map(|(uid, id)| (*uid, id.to_string())).collect()
    }

    use crate::test_support::{save_copy, saved_copies};

    /// The vault's copy goes to the folder its message went to, under the uid
    /// it has there whatever order the uids were asked in, and back on Undo.
    /// The backup drive's old copy does not bring it back to the source.
    #[tokio::test]
    async fn a_saved_copy_follows_a_move_and_its_undo() {
        plaintext();
        let server = MockImap::start(
            Scenario::new().mailbox(folder("INBOX", &[(1, "a"), (2, "b"), (3, "c")])).mailbox(folder("Archive", &[(1, "old")])),
        );
        let s = st(true);
        for (uid, id) in [(1, "a"), (2, "b"), (3, "c")] {
            save_copy(&s, "acc1", "INBOX", uid, id);
        }
        let mirror = tempfile::tempdir().unwrap();
        let drive = mirror.path().join("user@example.com").join("INBOX").join("cur");
        std::fs::create_dir_all(&drive).unwrap();
        for entry in std::fs::read_dir(mailvault_core::vault_files::cur_path(&s.data_dir, "acc1", "INBOX")).unwrap().flatten() {
            std::fs::copy(entry.path(), drive.join(entry.file_name())).unwrap();
        }

        let r = call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [2, 1], "sourceMailbox": "INBOX", "targetMailbox": "Archive"}))
            .await.result.expect("success");
        assert_eq!(r["newUids"], json!([2, 3]));
        assert_eq!(saved_copies(&s, "acc1", "Archive"), copies(&[(2, "a"), (3, "b")]));
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(3, "c")]));
        let entry = crate::custody::with_conn(&s, |c| mailvault_core::custody::entries::get(c, "acc1", "Archive", 2)).unwrap().unwrap();
        assert_eq!(entry["serverAbsent"], json!(false), "the server has it, here");

        mailvault_core::backup::presync_folder(&s.vault_registry, &s.data_dir, "acc1", "user@example.com", "INBOX", mirror.path()).unwrap();
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(3, "c")]), "the drive brought a moved copy back");

        call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [2, 3], "sourceMailbox": "Archive", "targetMailbox": "INBOX"}))
            .await.result.expect("success");
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(3, "c"), (4, "a"), (5, "b")]));
        assert!(saved_copies(&s, "acc1", "Archive").is_empty());
    }

    /// No UIDPLUS: the server names no destination uid, so the copy's own
    /// Message-ID is looked for in the target. Two there: no telling which.
    #[tokio::test]
    async fn a_saved_copy_follows_a_move_the_server_gave_no_uids_for() {
        plaintext();
        let server = MockImap::start(
            Scenario::new()
                .without_cap("UIDPLUS")
                .mailbox(folder("INBOX", &[(1, "a"), (2, "twice")]))
                .mailbox(folder("Archive", &[(1, "old"), (2, "twice")])),
        );
        let s = st(true);
        save_copy(&s, "acc1", "INBOX", 1, "a");
        save_copy(&s, "acc1", "INBOX", 2, "twice");
        let r = call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [1, 2], "sourceMailbox": "INBOX", "targetMailbox": "Archive"}))
            .await.result.expect("success");
        assert_eq!(r["newUids"], Value::Null);
        assert_eq!(saved_copies(&s, "acc1", "Archive"), copies(&[(3, "a")]));
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(2, "twice")]));
    }

    /// With no UIDPLUS the copy is found by its Message-ID, matched whole: the
    /// server's HEADER search matches "<xa@x>" for "a@x" too.
    #[tokio::test]
    async fn a_moved_copy_is_found_by_its_whole_message_id() {
        plaintext();
        let server = MockImap::start(
            Scenario::new().without_cap("UIDPLUS").mailbox(folder("INBOX", &[(1, "a")])).mailbox(folder("Archive", &[(1, "xa")])),
        );
        let s = st(true);
        save_copy(&s, "acc1", "INBOX", 1, "a");
        call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [1], "sourceMailbox": "INBOX", "targetMailbox": "Archive"}))
            .await.result.expect("success");
        assert_eq!(saved_copies(&s, "acc1", "Archive"), copies(&[(2, "a")]));
        assert!(saved_copies(&s, "acc1", "INBOX").is_empty());
    }

    /// "A/B" and "A_B" share one vault directory: a move between them under
    /// the same uid keeps the copy rather than storing it and deleting it.
    #[tokio::test]
    async fn a_move_between_folders_that_share_a_directory_keeps_the_copy() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(folder("A/B", &[(1, "a")])).mailbox(Mailbox::new("A_B")));
        let s = st(true);
        save_copy(&s, "acc1", "A/B", 1, "a");
        call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [1], "sourceMailbox": "A/B", "targetMailbox": "A_B"}))
            .await.result.expect("success");
        assert_eq!(saved_copies(&s, "acc1", "A_B"), copies(&[(1, "a")]));
    }

    /// A message filed elsewhere by another client: its copy sits under the
    /// folder it was listed in. It follows, and Undo names where it was.
    #[tokio::test]
    async fn a_saved_copy_follows_a_message_found_in_another_folder() {
        plaintext();
        let server = MockImap::start(
            Scenario::new().mailbox(folder("INBOX", &[(1, "a")])).mailbox(folder("Work", &[(5, "gone")])).mailbox(Mailbox::new("Junk")),
        );
        let s = st(true);
        save_copy(&s, "acc1", "INBOX", 47, "gone");
        let r = call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [47], "messageIds": ["<gone@x>"], "sourceMailbox": "INBOX", "targetMailbox": "Junk"}))
            .await.result.expect("success");
        assert_eq!(r["found"], json!([{"uid": 47, "from": "Work", "newUid": 1}]));
        assert_eq!(saved_copies(&s, "acc1", "Junk"), copies(&[(1, "gone")]));
        assert!(saved_copies(&s, "acc1", "INBOX").is_empty());

        call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [1], "sourceMailbox": "Junk", "targetMailbox": "Work", "copiesTo": {"mailbox": "INBOX", "uids": [47]}}))
            .await.result.expect("success");
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(47, "gone")]));
        assert!(saved_copies(&s, "acc1", "Junk").is_empty());
        assert!(saved_copies(&s, "acc1", "Work").is_empty());
    }

    /// The message moved: a vault that cannot be written says nothing about that.
    #[tokio::test]
    async fn a_move_succeeds_while_the_vault_is_closed() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(folder("INBOX", &[(1, "a")])).mailbox(Mailbox::new("Archive")));
        let s = st(true);
        save_copy(&s, "acc1", "INBOX", 1, "a");
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let r = call(&s, "imap_move_emails", json!({"account": own_account(&server), "uids": [1], "sourceMailbox": "INBOX", "targetMailbox": "Archive"}))
            .await.result.expect("success");
        assert_eq!(r["newUids"], json!([1]));
        s.vault_closed.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(saved_copies(&s, "acc1", "INBOX"), copies(&[(1, "a")]), "left where it was");
    }

    /// A Date header `dateparse` cannot read is unknown: INTERNALDATE, then
    /// `None`, never 1970 (which Keep Recent would call ancient).
    #[test]
    fn an_unreadable_date_falls_back_to_internal_date_then_unknown() {
        let internal = "2026-09-01T08:00:00+00:00";
        let internal_ms = chrono::DateTime::parse_from_rfc3339(internal).unwrap().timestamp_millis();
        assert_eq!(email_date_ms(Some("sometime"), Some(internal)), Some(internal_ms));
        assert_eq!(email_date_ms(Some(""), None), None);
        assert_eq!(email_date_ms(Some("sometime"), None), None);
        assert_eq!(email_date_ms(Some("Sat, 12 Sep 2026 10:00:00 +0000"), Some(internal)), Some(1_789_207_200_000));
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let s = st(true);
        assert!(route(&s, "sync.now", &json!({}), json!(1)).await.is_none());
    }

    /// A JMAP account's arrivals (its push, Task 9c): the body by blob
    /// download, by the INBOX ledger's uid, kept when the mode keeps it. On
    /// Demand downloads nothing. No IMAP is dialled.
    #[tokio::test]
    async fn jmap_cache_arrivals_downloads_the_new_body_when_the_mode_keeps_it() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (dir, s) = light_state();
        let ledger = crate::jmap_sessions::jmap_ledger_path(&dir, "acc1", "INBOX");
        std::fs::create_dir_all(ledger.parent().unwrap()).unwrap();
        std::fs::write(&ledger, br#"{"1":"e1","2":"e2"}"#).unwrap();
        let account: crate::sync_engine::SyncAccount = serde_json::from_value(json!({
            "id": "acc1", "email": "alice@example.test", "imapConfig": support::account_json(&m, port),
        }))
        .unwrap();
        let downloads = || m.requests().iter().filter(|r| r.path.starts_with("/jmap/download/")).count();

        write_settings(&dir, json!({"fetchMode": "onDemand"}));
        cache_arrivals(&s, s.account_lifecycle.capture(&account.id).unwrap(), &account, "INBOX", &[2]).await;
        assert_eq!(downloads(), 0, "On Demand fetches no body");
        assert!(cached_files(&dir).is_empty());

        write_settings(&dir, json!({"fetchMode": "hoarder"}));
        cache_arrivals(&s, s.account_lifecycle.capture(&account.id).unwrap(), &account, "INBOX", &[2]).await;
        assert_eq!(downloads(), 1);
        let files = cached_files(&dir);
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(mailvault_core::maildir::vault_filename_uid(&files[0]), Some(2), "kept under the ledger uid: {files:?}");
        let kept = std::fs::read(dir.join("Maildir").join("acc1").join("INBOX").join("cur").join(&files[0])).unwrap();
        assert_eq!(kept, support::raw("e2", "two").as_bytes());
        assert!(trap.accept().is_err(), "no IMAP dial");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Several arrivals in one slice (a push sync's): each body is kept under
    /// its own ledger uid, with the ledger read and the emails read back once
    /// for the slice, then one blob download per message.
    #[tokio::test]
    async fn jmap_cache_arrivals_reads_the_slice_once_and_downloads_each_body() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (dir, s) = light_state();
        let ledger = crate::jmap_sessions::jmap_ledger_path(&dir, "acc1", "INBOX");
        std::fs::create_dir_all(ledger.parent().unwrap()).unwrap();
        std::fs::write(&ledger, br#"{"1":"e1","2":"e2"}"#).unwrap();
        let account: crate::sync_engine::SyncAccount = serde_json::from_value(json!({
            "id": "acc1", "email": "alice@example.test", "imapConfig": support::account_json(&m, port),
        }))
        .unwrap();
        write_settings(&dir, json!({"fetchMode": "hoarder"}));

        // uid 7 was never issued: left out, not an error.
        cache_arrivals(&s, s.account_lifecycle.capture(&account.id).unwrap(), &account, "INBOX", &[1, 2, 7]).await;

        let mut uids: Vec<u32> = cached_files(&dir).iter().filter_map(|f| mailvault_core::maildir::vault_filename_uid(f)).collect();
        uids.sort();
        assert_eq!(uids, vec![1, 2]);
        assert_eq!(m.requests().iter().filter(|r| r.path.starts_with("/jmap/download/")).count(), 2);
        assert_eq!(m.count_calls("Email/get"), 1, "one read-back for the slice");
        assert!(trap.accept().is_err(), "no IMAP dial");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Plan A Task 14: a push arrival kept in a JMAP-format vault is a record
    /// carrying the server's ids.
    #[tokio::test]
    async fn jmap_cache_arrivals_records_server_ids_in_a_jmap_vault() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (_trap, port) = support::imap_trap();
        let (dir, s) = light_state();
        mailvault_core::message_store::set_vault_format(&dir, mailvault_core::message_store::Format::Jmap).unwrap();
        let ledger = crate::jmap_sessions::jmap_ledger_path(&dir, "acc1", "INBOX");
        std::fs::create_dir_all(ledger.parent().unwrap()).unwrap();
        std::fs::write(&ledger, br#"{"1":"e1","2":"e2"}"#).unwrap();
        let account: crate::sync_engine::SyncAccount = serde_json::from_value(json!({
            "id": "acc1", "email": "alice@example.test", "imapConfig": support::account_json(&m, port),
        }))
        .unwrap();
        write_settings(&dir, json!({"fetchMode": "hoarder"}));

        cache_arrivals(&s, s.account_lifecycle.capture(&account.id).unwrap(), &account, "INBOX", &[2]).await;

        let record = mailvault_core::message_store::mailbox_dir(&dir, "acc1", "INBOX").join("jmap").join("2.json");
        let rec: Value = serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
        assert_eq!((rec["server"]["emailId"].clone(), rec["server"]["threadId"].clone()), (json!("e2"), json!("Te2")));
        assert_eq!(rec["email"]["threadId"], json!("Te2"));
        assert!(cached_files(&dir).is_empty(), "no Maildir file in a JMAP vault");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
