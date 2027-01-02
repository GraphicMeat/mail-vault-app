//! Guarded account backups over the existing IMAP/Graph/JMAP engines.
//!
//! Legacy kickoff keeps its immediate account-shaped ACK. Native scheduling
//! consumes the actual joined result and internally captured terminal-limit
//! metadata; progress events are output, never completion authority. Every
//! entrypoint shares the account claim with gap-save. A supervisor retains its
//! real guard on uncertain drain, and only normal joined completion releases
//! admission. External-location authorization remains a native shell concern.

use mailvault_core::imap::Transport;
use crate::handlers::common;
use crate::handlers::vault_flags as vault_flags_handler;
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::backup::{self, BackupPlan, BackupProgress, BackupRunContext};
use mailvault_core::backup_schedule;
use mailvault_core::settings_doc::SettingsDoc;
use mailvault_core::transfer_limits::BackgroundLimit;
use mailvault_core::vault_flags::{Applied, FlagChange};
use serde_json::Value;

fn mailbox_concurrency(params: &Value) -> usize {
    params.get("mailboxConcurrency").and_then(Value::as_u64).unwrap_or(1).clamp(1, 5) as usize
}
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// RAII guard for one entry in `DaemonState.backup_runs`. Constructed right
/// after the entry is inserted and moved into the spawned run's async block,
/// so it is held across that task's whole body and its `Drop` removes the
/// entry on every exit path — normal completion, an early `?`-return inside
/// the run, or a panic unwinding through the block (`panic = "abort"` in
/// this crate's `[profile.release]` only; the test/dev profile unwinds, so
/// `Drop` runs there too, same posture `handlers::archive`'s `RunGuard`
/// panic tests document). Removes by `Arc::ptr_eq`, never by key alone, so a
/// guard from a finished run can never evict a newer run's token for the
/// same account (`backup_runs`'s doc comment in `server.rs`).
pub(crate) struct BackupRunGuard {
    state: Arc<DaemonState>,
    account_id: String,
    cancel: Arc<AtomicBool>,
}

impl BackupRunGuard {
    pub(crate) fn cancel(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel)
    }
}

/// Registers a run for `account_id` unless one is already in flight (`None`
/// then): the check and insert share one lock. Legacy, gap-save and native
/// scheduler entrypoints all use it; none can replace a live owner.
pub(crate) fn claim_run(state: &Arc<DaemonState>, account_id: &str) -> Option<BackupRunGuard> {
    claim_controlled(state, account_id, Arc::new(AtomicBool::new(false)))
}

pub(crate) fn claim_controlled(
    state: &Arc<DaemonState>,
    account_id: &str,
    cancel: Arc<AtomicBool>,
) -> Option<BackupRunGuard> {
    let mut runs = state.backup_runs.lock().unwrap_or_else(|p| p.into_inner());
    if runs.contains_key(account_id) {
        return None;
    }
    runs.insert(account_id.to_string(), cancel.clone());
    Some(BackupRunGuard {
        state: state.clone(),
        account_id: account_id.to_string(),
        cancel,
    })
}

/// The one terminal frame for a run that ended before its own terminal emit
/// (an early `?`-return: LIST or UID FETCH failing outright).
pub(crate) fn failed_frame(account_id: &str, error: String) -> BackupProgress {
    BackupProgress {
        account_id: account_id.to_string(),
        folder: "Error".to_string(),
        total_folders: 0,
        completed_folders: 0,
        total_emails: 0,
        completed_emails: 0,
        errors: 0,
        active: false,
        last_error: Some(error),
        missing_in_folder: 0,
        checked_in_folder: 0,
        to_check_in_folder: 0,
        // An early `?`-return isn't a user cancel, and it means the
        // run never got far enough to know its own external-copy
        // outcome — `false` is the conservative default so nothing
        // downstream mistakes "unknown" for "succeeded".
        cancelled: false,
        // The one frame that is neither a completion nor a cancel.
        // Explicit, because JS reads `success !== false` and would
        // otherwise file this dead run as a clean backup of zero
        // messages — see `BackupProgress::success` (Task 7b).
        success: false,
        external_copy_ok: false,
        external_copy_error: None,
        external_copy_failed_count: 0,
        stop_reason: None,
        limit_bytes: None,
        resume_after_ms: None,
        done_folders: 0,
        open_folders: Vec::new(),
        coverage: None,
    }
}

impl Drop for BackupRunGuard {
    fn drop(&mut self) {
        let mut runs = self.state.backup_runs.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = runs.get(&self.account_id) {
            if Arc::ptr_eq(existing, &self.cancel) {
                runs.remove(&self.account_id);
            }
        }
    }
}

/// Builds the run context and spawns the run; returns immediately with
/// `{"runId": accountId}`. Callable directly (as this module's own tests do)
/// as well as through `route`, same split `handlers::vault_flags::apply_flags`
/// uses.
pub(crate) async fn backup_run_account(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, String> {
    let account_id = params
        .get("accountId")
        .and_then(Value::as_str)
        .ok_or("Missing accountId")?
        .to_string();
    let account_json = params
        .get("accountJson")
        .and_then(Value::as_str)
        .ok_or("Missing accountJson")?
        .to_string();
    let mirror_root = params
        .get("mirrorRoot")
        .and_then(Value::as_str)
        .map(str::to_string);
    let skip_folders = params
        .get("skipFolders")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let mailbox_concurrency = mailbox_concurrency(&params);

    let account: mailvault_core::imap::ImapConfig =
        serde_json::from_str(&account_json).map_err(|e| format!("Bad account JSON: {}", e))?;

    common::vault_root(state)?;
    let guard = claim_run(state, &account_id).ok_or("Backup already running")?;
    let state2 = state.clone();
    let id = account_id.clone();
    tokio::spawn(async move {
        let _ = run_claimed(
            state2,
            guard,
            id,
            account,
            Some(account_json),
            mirror_root,
            skip_folders,
            mailbox_concurrency,
            1,
            None,
            None,
            provider(),
        )
        .await;
    });

    Ok(serde_json::json!({"runId": account_id}))
}


/// What the account's settings say its backup keeps.
async fn saved_plan(state: &Arc<DaemonState>, account_id: &str) -> Result<BackupPlan, String> {
    let (path, id) = (state.app_dir.clone(), account_id.to_string());
    common::blocking(move || {
        let doc = SettingsDoc::shared(&path).get(None).map_err(|e| e.catalog_key().to_string())?;
        if doc.recovered.is_some() {
            return Err("errors.settingsNotLoaded".to_string());
        }
        Ok(doc.app_state().map(|settings| backup_schedule::backup_plan(settings, &id)).transpose()?.unwrap_or_default())
    })
    .await?
}

/// One context builder and provider dispatch for legacy and scheduled work.
/// Authorization remains the shell's concern; native lifecycle passes no path
/// until a native slot has been proved absent (slice 3 supplies scoped access).
fn run_context(
    state: &Arc<DaemonState>,
    account_id: String,
    account: mailvault_core::imap::ImapConfig,
    account_json: Option<String>,
    mirror_root: Option<String>,
    skip_folders: usize,
    mailbox_concurrency: usize,
    message_concurrency: usize,
    cancel: Arc<AtomicBool>,
    on_progress: Arc<dyn Fn(BackupProgress) + Send + Sync>,
    pulse: Arc<dyn Fn() + Send + Sync>,
    plan: BackupPlan,
) -> Result<BackupRunContext, String> {
    // Core's two archive calls now consume this already-resolved typed config.
    let account_json = account_json.unwrap_or_default();
    // Mailbox + changes only — account id/email, mirror root and
    // `sidecars: false` are all fixed for the whole run, so the closure
    // closes over them instead of the caller threading five args through
    // every catch-up call site.
    let apply_flags: Arc<dyn Fn(&str, &[FlagChange]) -> Result<Applied, String> + Send + Sync> = {
        let state = Arc::clone(state);
        let account_id = account_id.clone();
        let account_email = account.email.clone();
        let mirror_root = mirror_root.clone();
        Arc::new(move |mailbox: &str, changes: &[FlagChange]| {
            vault_flags_handler::apply_flags(
                &state,
                &account_id,
                mailbox,
                Some(&account_email),
                mirror_root.as_deref(),
                changes,
                false,
            )
        })
    };

    let custody_behind = {
        let (state, account_id) = (Arc::clone(state), account_id.clone());
        Arc::new(move |mailbox: &str, changes: &[FlagChange]| {
            let (behind, held) = crate::custody::timed_page(&state, |c| {
                mailvault_core::custody::entries::flags_behind(c, &account_id, mailbox, changes)
            })?;
            crate::custody::pause(held);
            Ok(behind)
        })
    };

    let custody_forget = {
        let (state, account_id) = (Arc::clone(state), account_id.clone());
        Arc::new(move |mailbox: &str, uids: Vec<u32>| {
            if let Err(e) = crate::custody::with_conn(&state, |c| mailvault_core::custody::entries::remove(c, &account_id, mailbox, &uids)) {
                tracing::warn!("backup: {}: entries of freed copies stay: {}", mailbox, e);
            }
        })
    };

    let follow_numbering = {
        let (state, account_id) = (Arc::clone(state), account_id.clone());
        Arc::new(move |mailbox: &str, new: &backup::Renumbered| {
            let stamp = state.account_lifecycle.capture(&account_id).map_err(|_| "errors.keychainBusy".to_string())?;
            crate::handlers::custody::follow_numbering(&state, &stamp, mailbox, new)
        })
    };

    // The user's daily download limit governs this run (backup is background
    // work). Graph and JMAP traffic is not wire-counted, so neither run has
    // a limit. A JMAP account is checked first: it never reaches the IMAP
    // runner, which would dial `imapHost` with the JMAP credentials.
    let limit = (account.transport() == Transport::Imap).then(|| {
        BackgroundLimit::for_account(
            state.app_dir.clone(),
            account_id.clone(),
            account.host.clone(),
            state.clock.clone(),
        )
    });

    // Every runner (IMAP, Graph, JMAP) saves each message under this gate.
    let mut archive_ctx = crate::handlers::archive::archive_ctx(state, common::vault_root(state)?);
    if let Some(ctx) = Arc::get_mut(&mut archive_ctx) {
        let (gate, saved) = (ctx.gate.clone(), pulse.clone());
        ctx.gate = Arc::new(move |work| gate(work).inspect(|_| saved()));
    }

    Ok(BackupRunContext {
        account_id: account_id.clone(),
        account_json,
        account,
        app_dir: state.app_dir.clone(),
        mirror_root,
        cancel: Arc::clone(&cancel),
        skip_folders,
        mailbox_concurrency,
        message_concurrency,
        archive_ctx,
        on_progress,
        pulse,
        apply_flags,
        custody_behind,
        follow_numbering,
        limit,
        plan,
        custody_forget,
        watch: Default::default(),
    })
}

#[derive(Default)]
pub(crate) struct JoinedBackup {
    pub result: Option<Value>,
    pub terminal: Option<Value>,
    pub error: Option<String>,
    pub uncertain: bool,
}

pub(crate) type Provider = Arc<
    dyn Fn(
            BackupRunContext,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<backup::BackupResult, String>> + Send>,
        > + Send
        + Sync,
>;

pub(crate) fn provider() -> Provider {
    Arc::new(|ctx| {
        Box::pin(async move {
            let after = super::records::after_run(ctx.mirror_root.clone(), ctx.account.email.clone(), ctx.cancel.clone(), ctx.pulse.clone());
            let mut done = match ctx.account.transport() {
                Transport::Jmap => backup::run_jmap_account(ctx).await,
                Transport::Graph => backup::run_graph_account(ctx).await,
                Transport::Imap => backup::run_imap_account(ctx).await,
            };
            // The run still holds the backup folder here.
            if let (Ok(result), Some(wrong)) = (&mut done, after.await) {
                result.success = false;
                result.error_message.get_or_insert(wrong);
            }
            done
        })
    })
}

// A dropped/unwinding supervisor cannot claim its provider and nested blocking
// IO drained. Only a normal joined task result explicitly releases admission.
struct DrainClaim {
    state: Arc<DaemonState>,
    guard: Option<BackupRunGuard>,
}
impl Drop for DrainClaim {
    fn drop(&mut self) {
        if let Some(guard) = self.guard.take() {
            self.state.backup_worker.retain_uncertain(guard);
        }
    }
}

pub(crate) async fn run_claimed(
    state: Arc<DaemonState>,
    guard: BackupRunGuard,
    account_id: String,
    account: mailvault_core::imap::ImapConfig,
    account_json: Option<String>,
    mirror_root: Option<String>,
    skip_folders: usize,
    mailbox_concurrency: usize,
    message_concurrency: usize,
    correlation: Option<(String, String)>,
    // `None`: the settings are read here.
    plan: Option<BackupPlan>,
    runner: Provider,
) -> JoinedBackup {
    let terminal = Arc::new(std::sync::Mutex::new(None));
    // Saved mail is progress too: one huge folder (Gmail's All Mail) sends no
    // folder frame for hours, and the stall watchdog stopped it as dead.
    let pulse: Arc<dyn Fn() + Send + Sync> = {
        let state = state.clone();
        let execution = correlation.as_ref().map(|(_, execution)| execution.clone());
        Arc::new(move || {
            if let Some(execution) = &execution {
                state.backup_worker.observe_execution(execution, state.clock.now_ms());
            }
        })
    };
    let on_progress: Arc<dyn Fn(BackupProgress) + Send + Sync> = {
        let captured = terminal.clone();
        let state = state.clone();
        let account_id = account_id.clone();
        Arc::new(move |progress| {
            if progress.account_id != account_id {
                return;
            }
            if let Some((_, execution)) = &correlation {
                if !state
                    .backup_worker
                    .observe_execution(execution, state.clock.now_ms())
                {
                    return;
                }
            }
            if let Ok(mut value) = serde_json::to_value(&progress) {
                if !progress.active {
                    *captured.lock().unwrap_or_else(|p| p.into_inner()) = Some(value.clone());
                }
                if let Some((run, execution)) = &correlation {
                    value["runId"] = Value::String(run.clone());
                    value["executionId"] = Value::String(execution.clone());
                }
                state.events.emit("backup-progress", value);
            }
        })
    };
    let plan = match plan {
        Some(plan) => Ok(plan),
        None => saved_plan(&state, &account_id).await,
    };
    let ctx = match plan.and_then(|plan| run_context(
        &state,
        account_id.clone(),
        account,
        account_json,
        mirror_root,
        skip_folders,
        mailbox_concurrency,
        message_concurrency,
        guard.cancel(),
        on_progress.clone(),
        pulse,
        plan,
    )) {
        Ok(ctx) => ctx,
        Err(error) => {
            on_progress(failed_frame(&account_id, error.clone()));
            return JoinedBackup {
                error: Some(error),
                terminal: terminal.lock().unwrap_or_else(|p| p.into_inner()).clone(),
                ..Default::default()
            };
        }
    };
    let mut claim = DrainClaim {
        state: state.clone(),
        guard: Some(guard),
    };
    let joined = tokio::spawn(async move { runner(ctx).await }).await;
    let mut outcome = JoinedBackup::default();
    match joined {
        Ok(result) => {
            // The reused runners join their folder batches and each folder's
            // blocking IO. A terminal callback alone never reaches this line.
            drop(claim.guard.take());
            match result {
                Ok(result) => outcome.result = serde_json::to_value(result).ok(),
                Err(error) => {
                    if terminal.lock().unwrap_or_else(|p| p.into_inner()).is_none() {
                        on_progress(failed_frame(&account_id, error.clone()));
                    }
                    outcome.error = Some(error);
                }
            }
        }
        Err(_) => {
            outcome.uncertain = true;
            outcome.error = Some("errors.backupRunUncertain".into());
        }
    }
    outcome.terminal = terminal.lock().unwrap_or_else(|p| p.into_inner()).clone();
    outcome
}

/// Cancels one account's in-flight backup run by setting its `AtomicBool` in
/// `state.backup_runs`. Tolerant like the app-side `backup_cancel` it
/// replaces (`src-tauri/src/commands.rs`): that command always stores `true`
/// on whatever `BackupCancelToken` currently holds, never erroring whether a
/// run is active or not. Here, an unknown or already-finished `accountId`
/// (no entry in the map) is just a no-op — not an error — and the entry is
/// left in place either way; the run itself (or `BackupRunGuard`, on exit)
/// owns removing it, never this route.
pub(crate) async fn backup_cancel(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, String> {
    let account_id = params
        .get("accountId")
        .and_then(Value::as_str)
        .ok_or("Missing accountId")?
        .to_string();
    if let Some(cancel) = state
        .backup_runs
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&account_id)
    {
        if !state.backup_worker.owns_token(cancel) {
            cancel.store(true, Ordering::SeqCst);
        }
    }
    Ok(serde_json::json!({}))
}

// ── Status / purge / scan (Task 3) ───────────────────────────────────────────
//
// Unlike `backup_run_account` above, none of these three is long-running —
// each is a bounded IMAP/Graph round trip or a couple of `read_dir`s, so
// they run as ordinary blocking-style async handlers with no
// `tokio::spawn`/fire-and-forget and no cancel-token bookkeeping.
//
// All three take an already-resolved `mirrorRoot` (and, where the app-side
// behavior needs it, `externalStatus`/`externalError`) exactly like
// `backup_run_account`'s own `mirrorRoot` param: resolving a security-scoped
// bookmark stays a Tauri-shell concern (`external_location.rs`) the daemon
// has no API for — see `mailvault_core::backup`'s module doc.

/// Compare server email counts vs the vault/mirror backup counts for one
/// account. Calls into `mailvault_core::backup::get_backup_status`, reusing
/// this daemon's own `imap_pool` (no second pool, unlike the app-side
/// original's process-global `pool()` singleton — that duplication doesn't
/// exist here).
pub(crate) async fn backup_status(state: &Arc<DaemonState>, params: Value) -> Result<Value, String> {
    let account_id = params.get("accountId").and_then(Value::as_str).ok_or("Missing accountId")?.to_string();
    let account_json = params.get("accountJson").and_then(Value::as_str).ok_or("Missing accountJson")?.to_string();
    let mirror_root = params.get("mirrorRoot").and_then(Value::as_str).map(str::to_string);
    let external_status = params.get("externalStatus").and_then(Value::as_str).map(str::to_string);
    let external_error = params.get("externalError").and_then(Value::as_str).map(str::to_string);

    let account: mailvault_core::imap::ImapConfig =
        serde_json::from_str(&account_json).map_err(|e| format!("Bad account JSON: {}", e))?;

    let root = common::vault_root(state)?;
    let mirror_path = mirror_root.as_deref().map(Path::new);

    let plan = saved_plan(state, &account_id).await?;
    let mut status =
        backup::get_backup_status(&state.imap_pool, &account_id, &account, &root, mirror_path, external_status.clone(), external_error, &plan)
            .await?;

    // The account's card shows these counts. A run keeps its own, and a backup
    // folder that did not answer must not erase what is known of it.
    let running = state.backup_runs.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&account_id);
    if !running && external_status.as_deref() != Some("needs_reauth") {
        let (st, mirror) = (state.clone(), mirror_root.clone().map(PathBuf::from));
        let (counted, kept) = common::blocking(move || {
            let kept = common::with_vault_write(&st, |root| backup::keep_counts(root, &account_id, mirror.as_deref(), &status));
            (status, kept)
        })
        .await?;
        status = counted;
        if let Err(e) = kept {
            tracing::warn!("backup status: the counts were not kept: {e}");
        }
    }

    serde_json::to_value(status).map_err(|e| format!("serialize backup status: {}", e))
}

/// Delete (or queue, if the mirror is unreachable) a set of uids from the
/// external backup mirror. Calls into `mailvault_core::backup::purge_uids`.
pub(crate) async fn backup_purge_uids(state: &Arc<DaemonState>, params: Value) -> Result<Value, String> {
    let email = params.get("email").and_then(Value::as_str).ok_or("Missing email")?.to_string();
    let mailbox = params.get("mailbox").and_then(Value::as_str).ok_or("Missing mailbox")?.to_string();
    let uids: Vec<u32> = params
        .get("uids")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .ok_or("Missing or invalid uids")?;
    let mirror_root = params.get("mirrorRoot").and_then(Value::as_str).map(str::to_string);
    let external_status = params.get("externalStatus").and_then(Value::as_str).map(str::to_string);

    let app_dir = state.app_dir.clone();
    let outcome = common::blocking(move || {
        let mirror_path = mirror_root.as_deref().map(Path::new);
        backup::purge_uids(&app_dir, mirror_path, external_status.as_deref(), &email, &mailbox, &uids)
    })
    .await??;

    serde_json::to_value(outcome).map_err(|e| format!("serialize purge outcome: {}", e))
}

/// Copy vault files into the external backup mirror and verify each copy by
/// Message-ID. Calls into `mailvault_core::backup::copy_uids_to_mirror`.
///
/// Params: `accountId` (the vault folder), `email` (the mirror folder),
/// `mailbox`, `uids`, and the shell-resolved `mirrorRoot`. Unlike
/// `backup_purge_uids` there is no queue for an unreachable drive: a copy that
/// could not be made is an error the caller answers by keeping the mail on the
/// server, so a missing `mirrorRoot` is `Backup folder unavailable`, not an
/// empty success.
///
/// Reads the vault (checked through `common::vault_root`, the read-side gate
/// `backup_status` uses, so a vault move in progress refuses) and writes only
/// the mirror, one small file at a time, on the blocking pool: the drive may be
/// slow, and a runtime worker must keep polling the IMAP sockets meanwhile.
pub(crate) async fn backup_copy_uids(state: &Arc<DaemonState>, params: Value) -> Result<Value, String> {
    let account_id = params.get("accountId").and_then(Value::as_str).ok_or("Missing accountId")?.to_string();
    let email = params.get("email").and_then(Value::as_str).ok_or("Missing email")?.to_string();
    let mailbox = params.get("mailbox").and_then(Value::as_str).ok_or("Missing mailbox")?.to_string();
    let uids: Vec<u32> = params
        .get("uids")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .ok_or("Missing or invalid uids")?;
    let mirror_root = params.get("mirrorRoot").and_then(Value::as_str).map(str::to_string);

    let vault = common::vault_root(state)?;
    let mirror_root = mirror_root.ok_or("Backup folder unavailable")?;

    let outcome = common::blocking(move || {
        backup::copy_uids_to_mirror(&vault, Path::new(&mirror_root), &account_id, &email, &mailbox, &uids)
    })
    .await??;

    serde_json::to_value(outcome).map_err(|e| format!("serialize copy outcome: {}", e))
}

/// Which uids of `<email>/<mailbox>` are present in the external mirror, or
/// `null` if that can't be determined (no mirror resolved). Calls into
/// `mailvault_core::backup::scan_uids` — see that function's doc comment for
/// the `None`/`Some(vec![])` distinction this route must not blur: `null` vs
/// `[]` on the wire.
pub(crate) async fn backup_scan_uids(_state: &Arc<DaemonState>, params: Value) -> Result<Value, String> {
    let email = params.get("email").and_then(Value::as_str).ok_or("Missing email")?.to_string();
    let mailbox = params.get("mailbox").and_then(Value::as_str).ok_or("Missing mailbox")?.to_string();
    let mirror_root = params.get("mirrorRoot").and_then(Value::as_str).map(str::to_string);

    let mirror_path = mirror_root.as_deref().map(Path::new);
    let uids = backup::scan_uids(mirror_path, &email, &mailbox);

    serde_json::to_value(uids).map_err(|e| format!("serialize scan result: {}", e))
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "backup_run_account" => match backup_run_account(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        "backup_cancel" => match backup_cancel(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        "backup_status" => match backup_status(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        "backup_purge_uids" => match backup_purge_uids(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        "backup_copy_uids" => match backup_copy_uids(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        "backup_scan_uids" => match backup_scan_uids(state, params.clone()).await {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
        },
        // Phase 5 (D7): messages the vault is missing, and saving them.
        "vault_gap_count" => crate::vault_gap::count(state, params, id).await,
        "vault_gap_save" => crate::vault_gap::save(state, params, id).await,
        _ => return None,
    })
}

#[cfg(test)]
#[path = "backup_tests.rs"]
mod tests;
