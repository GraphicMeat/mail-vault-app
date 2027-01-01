//! Daemon routes for archive, bulk delete and verify (Task 3.4), calling into
//! `mailvault_core::archive` (Task 3.2) with the daemon's own sinks: the bus
//! for `emit`, an in-process custody upsert for `custody_append`, and the
//! vault registry (whose hook nudges the index). `bulk_delete_emails` is
//! intentionally ungated (it touches the IMAP server and `custody.db`, never a
//! vault file, inventory-archive-bulk §3.2);
//! `archive_emails` and `verify_archived_emails` go through
//! `common::vault_root` / `common::with_vault_write` like every other Phase 2
//! vault route.
//!
//! Cancel tokens are per-operation-kind daemon state (`DaemonState.run_tokens`,
//! Task 4.7). This fixes a pre-existing bug (inventory-archive-bulk N4): the
//! app's single global `ArchiveCancelToken` was shared by `archive_emails` and
//! `bulk_delete_emails`, each replacing the same `Arc` on entry, so
//! `cancel_archive` could stop a bulk delete, and starting a second run
//! orphaned the first uncancellably. `common::RunGuard` (Task 4.7 generalized
//! this module's own `CancelGuard` into that shared registry so migration and
//! restore reuse it instead of running a second, parallel one) registers one
//! fresh token per run under its kind and removes it again through `Drop` on
//! every exit path: success, error, cancellation, or a panic inside the run.
//!
//! ponytail: two live `ImapPool`s per account until Phase 5 unifies IMAP
//! connection handling: a migrated archive uses this daemon's pool
//! (`server.rs`'s `imap_pool`) while the app's own pool still serves
//! interactive IMAP. Documented, accepted ceiling (plan decision 6), not
//! something to fix here.
//!
//! A JMAP account's bulk delete never reaches either pool
//! (`bulk_delete_jmap_bound`): its captures carry the bytes (`Source::Jmap`, never
//! byte-less: a label taken off leaves no Trash copy to recover from), and
//! each email leaves the mailbox by the label semantics rule.

use crate::handlers::common::{self, blocking, cancel_kind, done, str_arg, vec_arg, with_vault_write, RunGuard};
use crate::account_lifecycle::{AccountStamp, OperationPermit};
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::archive::{self, ArchiveCtx, ArchiveGate, ArchiveSinks};
use mailvault_core::custody::entries;
use serde_json::Value;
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

// ── Context builder ──────────────────────────────────────────────────────

/// `root` is resolved once by the caller (`common::vault_root` for the gated
/// routes, an unused empty path for the ungated `bulk_delete_emails`, which
/// never reads `ctx.root`). The gate wraps `common::with_vault_write` so a
/// vault move started mid-run refuses the per-file write instead of landing
/// it in a stale root. Safe to take the vault-gate read lock here even
/// though `with_vault_write`'s own doc says "blocking thread only": the core
/// runner only ever calls `ctx.gate` from inside its own `spawn_blocking`
/// (`src-core/src/archive.rs:510-571`), never across a tokio `.await`.
pub(crate) fn archive_ctx(state: &Arc<DaemonState>, root: std::path::PathBuf) -> Arc<ArchiveCtx> {
    let bus = state.events.clone();
    let emit: Arc<dyn Fn(&str, Value) + Send + Sync> = Arc::new(move |name: &str, payload: Value| {
        bus.emit(name, payload);
    });

    let custody_state = Arc::clone(state);
    let custody_append: Arc<dyn Fn(&str, &str, String) -> Result<usize, String> + Send + Sync> =
        Arc::new(move |account_id: &str, mailbox: &str, entries_json: String| {
            let new_entries: Vec<Value> = serde_json::from_str(&entries_json).map_err(|e| e.to_string())?;
            // The same shared function `local_index_append` routes to
            // (`handlers::custody`), no second SQL implementation.
            crate::custody::with_conn(&custody_state, |c| {
                let (written, skipped) = entries::upsert(c, account_id, mailbox, &new_entries)?;
                if skipped > 0 {
                    warn!("archive: {account_id}/{mailbox}: {skipped} entries without a uid skipped");
                }
                Ok(written)
            })
        });

    let gate_state = Arc::clone(state);
    let gate: ArchiveGate = Arc::new(move |work: &mut dyn FnMut() -> Result<(), String>| {
        with_vault_write(&gate_state, |_root| work())
    });

    Arc::new(ArchiveCtx {
        root,
        pool: Arc::clone(&state.imap_pool),
        gate,
        sinks: ArchiveSinks { emit, custody_append },
        // Each stored file upserts its row; the registry's hook nudges the index.
        registry: Arc::clone(&state.vault_registry),
    })
}

/// The operation stays counted in the core runner and in either blocking
/// child after its RPC waiter has gone away.
pub(crate) fn archive_ctx_owned(state: &Arc<DaemonState>, root: std::path::PathBuf, owner: OperationPermit) -> Arc<ArchiveCtx> {
    let base = archive_ctx(state, root);
    let gate = base.gate.clone();
    let gate_owner = owner.clone();
    let custody_append = base.sinks.custody_append.clone();
    Arc::new(ArchiveCtx {
        root: base.root.clone(),
        pool: base.pool.clone(),
        gate: Arc::new(move |work| {
            let _owner = &gate_owner;
            gate(work)
        }),
        registry: base.registry.clone(),
        sinks: ArchiveSinks {
            emit: base.sinks.emit.clone(),
            custody_append: Arc::new(move |account, mailbox, rows| {
                let _owner = &owner;
                custody_append(account, mailbox, rows)
            }),
        },
    })
}

/// Every uid of a permanent bulk delete into the deleted-mail bin, five at a
/// time on the background lane. Returns the uids to delete (kept, or already
/// gone from the server) and how many were refused because no copy could be
/// kept. A cancel stops capturing; what was not reached is not deleted.
async fn capture_all(
    state: &Arc<DaemonState>,
    original: &AccountStamp,
    account_id: &str,
    config: &crate::imap::ImapConfig,
    mailbox: &str,
    uids: Vec<u32>,
    cancel: &std::sync::atomic::AtomicBool,
    identity:Option<&mailvault_core::bulk_worker::Identity>,
) -> (Vec<u32>, usize) {
    use futures::StreamExt;
    let total = uids.len();
    let kept: Vec<u32> = futures::stream::iter(uids)
        .map(|uid| async move {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return None;
            }
            let source = || {
                if let Some(identity)=identity {
                    return crate::handlers::deleted::Source::Bound{config,identity};
                }
                if config.uses_jmap() {
                    crate::handlers::deleted::Source::Jmap { config }
                } else {
                    crate::handlers::deleted::Source::Imap { config, permanent: true, priority: false, generation: None }
                }
            };
            let mut captured = crate::handlers::deleted::capture_stamped(state, original.clone(), account_id, mailbox, uid, source()).await;
            // A JMAP session that expired or was revoked read nothing: forgotten,
            // and the copy is tried once more on a fresh one.
            if config.uses_jmap() && matches!(&captured, Err(e) if crate::handlers::jmap_bridge::is_auth_error(&e.detail())) {
                state.jmap.forget(config);
                captured = crate::handlers::deleted::capture_stamped(state, original.clone(), account_id, mailbox, uid, source()).await;
            }
            match captured {
                Ok(_) => Some(uid),
                Err(e) => {
                    warn!("bulk_delete: UID {uid} not deleted, no copy could be kept: {e}");
                    None
                }
            }
        })
        .buffer_unordered(5)
        .filter_map(|uid| async move { uid })
        .collect()
        .await;
    let refused = if cancel.load(std::sync::atomic::Ordering::Relaxed) { 0 } else { total - kept.len() };
    (kept, refused)
}

/// What the app must stop showing once the server lost these uids: their
/// header-cache rows go (through the app's own `removedUids` write, so
/// `appRemovedSinceSync` keeps the list complete against the sync baseline),
/// and custody learns this app deleted the server copy of any vault copy it
/// holds, or a reopened folder lists them again as plain "archived" mail.
/// A due follow-up reminder pinned on one of the copies the server just lost
/// points at nothing now: it ends, and the app hears so off the `follow-up`
/// event. Only the uids the server really removed.
pub(crate) async fn end_follow_ups_at(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32]) {
    if uids.is_empty() { return; }
    let (st, account_id, mailbox, uids) = (Arc::clone(state), account_id.to_string(), mailbox.to_string(), uids.to_vec());
    let ended = blocking(move || {
        mailvault_core::app_db::with(&st.app_dir, |c| mailvault_core::app_db::follow_up::dismiss_at(c, &account_id, &mailbox, &uids))
    }).await.and_then(|r| r);
    match ended {
        Ok(ids) => for id in ids { crate::follow_up_worker::emit(state, &id, "dismissed"); },
        Err(e) => tracing::warn!("[bulk-delete] could not end the follow-up reminders of deleted copies: {e}"),
    }
}

pub(crate) async fn end_follow_ups_at_owned(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32], owner: &OperationPermit) {
    if uids.is_empty() {
        return;
    }
    let (st, account_id, mailbox, uids) = (Arc::clone(state), account_id.to_string(), mailbox.to_string(), uids.to_vec());
    let owner = owner.clone();
    let ended = blocking(move || {
        let _owner = owner;
        mailvault_core::app_db::with(&st.app_dir, |c| mailvault_core::app_db::follow_up::dismiss_at(c, &account_id, &mailbox, &uids))
    })
    .await
    .and_then(|r| r);
    match ended {
        Ok(ids) => {
            for id in ids {
                crate::follow_up_worker::emit(state, &id, "dismissed");
            }
        }
        Err(e) => tracing::warn!("[bulk-delete] could not end the follow-up reminders of deleted copies: {e}"),
    }
}

/// `bulk_delete_emails` for a JMAP account (`uses_jmap`), on the account's
/// session, never the IMAP pool. Each uid's email comes from the mailbox's
/// ledger and leaves the mailbox by the label semantics rule for a permanent
/// delete (`jmap::ops::remove_from`): only this mailbox's label comes off
/// when another mailbox holds it, else it is destroyed. An email already gone
/// (or a uid the ledger never issued) counts as deleted, as an IMAP uid the
/// server no longer has does. Five at a time, with the IMAP run's
/// `bulk-operation-progress` frames and reply.
async fn bulk_delete_jmap_bound(
    state:&Arc<DaemonState>,account_id:String,config:&crate::imap::ImapConfig,mailbox:String,uids:Vec<u32>,
    cancel:Arc<std::sync::atomic::AtomicBool>,identity:Option<&mailvault_core::bulk_worker::Identity>,
)->Result<(archive::ArchiveProgress,Vec<u32>),String> {
    use futures::StreamExt;
    use mailvault_core::jmap::{remove_from, RemoveOutcome};
    use std::sync::atomic::Ordering;
    let total = uids.len();
    let progress = |completed: usize, errors: usize, active: bool| {
        state.events.emit(
            "bulk-operation-progress",
            serde_json::json!({"phase": "delete", "total": total, "completed": completed, "errors": errors, "active": active}),
        );
    };
    progress(0, 0, true);
    let (mut completed, mut errors, mut deleted) = (0usize, 0usize, Vec::new());
    let mut pending = uids;
    // An expired or revoked session (`E_JMAP_AUTH:`) is forgotten and what it
    // refused runs once more on a fresh one: a pass over uids already
    // handled finds them gone, which counts as deleted.
    let mut retried = false;
    loop {
        let setup = async {
            let acct = state.jmap.get(config).await.map_err(|e| e.to_string())?;
            let boxes = acct.current().await.map_err(|e| e.to_string())?;
            let mailbox_id = boxes.ids.get(&mailbox).cloned().ok_or_else(|| format!("E_JMAP_PROTOCOL: no mailbox {mailbox}"))?;
            let trash_id = crate::handlers::jmap_bridge::role_mailbox(&boxes, "trash").map(|(_, id)| id);
            let pairs = acct.uid_to_id(state, &account_id, &mailbox, &pending, false).await?;
            if let Some(mailvault_core::bulk_worker::Identity::Jmap {mailbox_id: expected, ids}) = identity {
                if expected != &mailbox_id || pairs.iter().any(|(uid,id)| ids.get(uid).is_none() || ids.get(uid) != id.as_ref()) {
                    return Err("errors.bulkIdentityChanged".into());
                }
            }
            Ok::<_, String>((acct, mailbox_id, trash_id, pairs))
        }
        .await;
        let (acct, mailbox_id, trash_id, pairs) = match setup {
            Err(e) if !retried && crate::handlers::jmap_bridge::is_auth_error(&e) => {
                state.jmap.forget(config);
                retried = true;
                continue;
            }
            other => other?,
        };
        let (client, mailbox_ref, trash_ref, cancel_ref) = (&acct.client, mailbox_id.as_str(), trash_id.as_deref(), &cancel);
        let mut results = futures::stream::iter(pairs)
            .map(|(uid, email_id)| async move {
                if cancel_ref.load(Ordering::Relaxed) {
                    return None;
                }
                let outcome = match email_id {
                    None => Ok(RemoveOutcome::Gone),
                    Some(id) => remove_from(client, &id, mailbox_ref, trash_ref, true).await,
                };
                Some((uid, outcome))
            })
            .buffer_unordered(5);
        let mut refused = Vec::new();
        while let Some(done) = results.next().await {
            let Some((uid, outcome)) = done else { continue };
            match outcome {
                Ok(_) => {
                    deleted.push(uid);
                    completed += 1;
                }
                Err(e) if !retried && crate::handlers::jmap_bridge::is_auth_error(&e.to_string()) => refused.push(uid),
                Err(e) => {
                    errors += 1;
                    warn!("bulk_delete: UID {uid} failed: {e}");
                }
            }
            progress(completed, errors, !cancel.load(Ordering::Relaxed) && completed + errors + refused.len() < total);
        }
        drop(results);
        if refused.is_empty() {
            break;
        }
        state.jmap.forget(config);
        retried = true;
        pending = refused;
    }
    tracing::info!("bulk_delete: JMAP done, {completed}/{total} deleted, {errors} errors");
    Ok((
        archive::ArchiveProgress {
            total,
            completed,
            errors,
            active: false,
            last_error: None,
            last_uid: None,
            gone: Vec::new(),
            external_copy_failures: 0,
            bandwidth_limited: false,
            slow_drive_ms: None,
            operation: "bulk_delete",
            account_id,
            mailbox,
        },
        deleted,
    ))
}

/// The provider ids of `uids` of a Graph folder, from its ledger. With an
/// `identity` they must still be the ones the run was started on, and a uid the
/// ledger does not know is never a licence to delete.
pub(crate) async fn graph_ids_of(
    state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32],
    identity: Option<&mailvault_core::bulk_worker::Identity>,
) -> Result<std::collections::HashMap<u32, String>, String> {
    let (st, account, folder) = (Arc::clone(state), account_id.to_string(), mailbox.to_string());
    let ledger = blocking(move || {
        let root = common::vault_root(&st)?;
        let sidecar = mailvault_core::header_cache::sidecar_dir(&root, &account, &folder);
        mailvault_core::graph_ledger::load(&mailvault_core::graph_ledger::ledger_path(&sidecar, false))
    })
    .await??;
    let expected = match identity {
        Some(mailvault_core::bulk_worker::Identity::Graph { ids }) => Some(ids),
        Some(_) => return Err("errors.bulkIdentityChanged".into()),
        None => None,
    };
    uids.iter()
        .map(|uid| match (ledger.get(uid), expected.map(|ids| ids.get(uid))) {
            (Some(id), None) => Ok((*uid, id.clone())),
            (Some(id), Some(Some(e))) if e == id => Ok((*uid, id.clone())),
            _ => Err("errors.bulkIdentityChanged".to_string()),
        })
        .collect()
}

/// The bulk delete of a Graph account: each message is removed for good
/// (`permanentDelete`), as the IMAP and JMAP runs do, never moved to Deleted
/// Items. Already gone counts as deleted; a throttle is waited out.
async fn bulk_delete_graph(
    state: &Arc<DaemonState>, account_id: String, config: &crate::imap::ImapConfig, mailbox: String, uids: Vec<u32>,
    cancel: Arc<std::sync::atomic::AtomicBool>, identity: Option<&mailvault_core::bulk_worker::Identity>,
) -> Result<(archive::ArchiveProgress, Vec<u32>), String> {
    use futures::StreamExt;
    use std::sync::atomic::Ordering;
    let ids = graph_ids_of(state, &account_id, &mailbox, &uids, identity).await?;
    let token = config.access_token.as_deref().ok_or("errors.bulkAccountUnavailable")?;
    let client = mailvault_core::graph::GraphClient::new(token).for_account(&config.email);
    let total = uids.len();
    let progress = |completed: usize, errors: usize, active: bool| {
        state.events.emit(
            "bulk-operation-progress",
            serde_json::json!({"phase": "delete", "total": total, "completed": completed, "errors": errors, "active": active}),
        );
    };
    progress(0, 0, true);
    let (mut completed, mut errors, mut deleted, mut last_error) = (0usize, 0usize, Vec::new(), None);
    let (client, ids, cancel) = (&client, &ids, &cancel);
    let mut results = futures::stream::iter(uids)
        .map(|uid| async move {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let outcome = crate::handlers::graph::retry_throttled(|| client.permanent_delete(&ids[&uid]), |e: &String| crate::handlers::graph::throttle_of(e)).await;
            Some((uid, outcome))
        })
        .buffer_unordered(4);
    while let Some(done) = results.next().await {
        let Some((uid, outcome)) = done else { continue };
        match outcome {
            Err(e) if !(e.contains("failed (404)") && e.contains("ErrorItemNotFound")) => {
                errors += 1;
                warn!("bulk_delete: UID {uid} failed: {e}");
                last_error = Some(e);
            }
            _ => {
                deleted.push(uid);
                completed += 1;
            }
        }
        progress(completed, errors, !cancel.load(Ordering::Relaxed) && completed + errors < total);
    }
    if last_error.as_deref().is_some_and(mailvault_core::graph::GraphClient::is_token_expired) {
        state.tokens.rejected(&account_id, token);
    }
    Ok((
        archive::ArchiveProgress {
            total,
            completed,
            errors,
            active: false,
            last_error,
            last_uid: None,
            gone: Vec::new(),
            external_copy_failures: 0,
            bandwidth_limited: false,
            slow_drive_ms: None,
            operation: "bulk_delete",
            account_id,
            mailbox,
        },
        deleted,
    ))
}

/// Cleanup lists what is classified: a deleted message must leave that list.
async fn forget_classifications_at(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32], owner: &OperationPermit) {
    if uids.is_empty() {
        return;
    }
    let (app_dir, account_id, mailbox, uids) = (state.app_dir.clone(), account_id.to_string(), mailbox.to_string(), uids.to_vec());
    let owner = owner.clone();
    let _ = blocking(move || {
        let _owner = owner;
        crate::classification::forget_at(&app_dir, &account_id, &mailbox, &uids)
    }).await;
}

/// Everything local that follows the server losing `uids`: their follow-up
/// reminders end, cleanup forgets their classification, and
/// `record_server_deleted` prunes the header cache and stamps custody. The
/// bulk delete and the daemon's delete queue (`delete_queue`) both run it.
pub(crate) async fn after_server_delete(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32], owner: &OperationPermit) {
    end_follow_ups_at_owned(state, account_id, mailbox, uids, owner).await;
    forget_classifications_at(state, account_id, mailbox, uids, owner).await;
    record_server_deleted(state, account_id, mailbox, uids.to_vec(), owner).await;
}

async fn record_server_deleted(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: Vec<u32>, owner: &OperationPermit) {
    if uids.is_empty() {
        return;
    }
    let st = Arc::clone(state);
    let owner = owner.clone();
    let (account_id, mailbox) = (account_id.to_string(), mailbox.to_string());
    let result = blocking(move || {
        let _owner = owner;
        crate::custody::with_conn(&st, |c| {
            mailvault_core::custody::cache::save_headers(c, &account_id, &mailbox, &serde_json::json!({ "removedUids": uids }).to_string())?;
            stamp_server_deleted(c, &account_id, &mailbox, &uids)
        })
    })
    .await
    .and_then(|r| r);
    if let Err(e) = result {
        warn!("bulk_delete: could not record the deleted uids in the header cache / custody: {e}");
    }
}

/// Mark the custody entries of `uids` "this app deleted the server copy":
/// what turns a vault row from "saved in your vault" into "your only copy".
/// A uid with no entry is left alone (no row is invented for it).
pub(crate) fn stamp_server_deleted(c: &mailvault_core::custody::Connection, account_id: &str, mailbox: &str, uids: &[u32]) -> Result<(), String> {
    let gone: std::collections::HashSet<u32> = uids.iter().copied().collect();
    let rows: Vec<Value> = entries::read(c, account_id, mailbox)?.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let stamped: Vec<Value> = rows
        .into_iter()
        .filter(|e| entries::uid_of(e).is_some_and(|u| gone.contains(&u)))
        .map(|mut e| {
            e["serverDeleted"] = Value::Bool(true);
            e
        })
        .collect();
    if !stamped.is_empty() {
        entries::upsert(c, account_id, mailbox, &stamped)?;
    }
    Ok(())
}

fn progress_reply(id: Value, result: Result<mailvault_core::archive::ArchiveProgress, String>) -> RpcResponse {
    match result {
        Ok(progress) => match serde_json::to_value(&progress) {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()),
        },
        Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
    }
}

/// Shared provider delete plus bin/cache/custody/reminder/classification work.
/// Only the exact successful UID set is returned as completion evidence.
pub(crate) async fn delete_with_outcomes(
    state: &Arc<DaemonState>,
    account_id: String,
    account_json: String,
    mailbox: String,
    uids: Vec<u32>,
    bin: bool,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    identity: Option<&mailvault_core::bulk_worker::Identity>,
    original: AccountStamp,
    owner: OperationPermit,
) -> Result<(archive::ArchiveProgress, Vec<u32>), String> {
    let config: crate::imap::ImapConfig =
        serde_json::from_str(&account_json).map_err(|e| e.to_string())?;
    delete_with_config(
        state, account_id, config, mailbox, uids, bin, cancel, identity, original, owner,
    )
    .await
}

pub(crate) async fn delete_with_config(
    state: &Arc<DaemonState>,
    account_id: String,
    config: crate::imap::ImapConfig,
    mailbox: String,
    uids: Vec<u32>,
    bin: bool,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    identity: Option<&mailvault_core::bulk_worker::Identity>,
    original: AccountStamp,
    owner: OperationPermit,
) -> Result<(archive::ArchiveProgress, Vec<u32>), String> {
    if original.id() != account_id { return Err("errors.keychainBusy".into()); }
    if identity.is_some_and(|identity| !identity.matches_transport(&config)) {
        return Err("errors.bulkIdentityChanged".into());
    }
    // JMAP dispatch takes precedence, as in the archive runner. A Graph uid
    // means something only through its provider id, so the run is bound to one
    // before anything is read.
    let graph = if !config.uses_jmap() && config.uses_graph() {
        Some(mailvault_core::bulk_worker::Identity::Graph { ids: graph_ids_of(state, &account_id, &mailbox, &uids, identity).await? })
    } else {
        None
    };
    let identity = graph.as_ref().or(identity);
    // A bulk delete is permanent: the bin copy is required unless the caller
    // opted out (`message_delete::capture_policy`, the single delete's rule).
    use crate::message_delete::{capture_policy, CapturePolicy, Mode};
    let (uids, refused) = match capture_policy(Mode::Permanent, bin) {
        CapturePolicy::Required => capture_all(
            state,
            &original,
            &account_id,
            &config,
            &mailbox,
            uids,
            &cancel,
            identity,
        )
        .await,
        CapturePolicy::Skip => (uids, 0),
        // `capture_all` counts every failure as a refusal, which is the
        // `Required` rule; a permanent delete is never best effort.
        CapturePolicy::BestEffort => unreachable!("a permanent delete never has a best-effort capture"),
    };
    let (acct, mb) = (account_id.clone(), mailbox.clone());
    let (mut p, deleted) = delete_provider_only(state,account_id,config,mailbox,uids,cancel,identity,owner.clone()).await?;
    after_server_delete(state, &acct, &mb, &deleted, &owner).await;
    p.total += refused;
    p.errors += refused;
    Ok((p, deleted))
}

/// Provider completion only. The purge worker durably records these exact
/// successful UIDs before any local bookkeeping or mirror work.
pub(crate) async fn delete_provider_only(
    state: &Arc<DaemonState>, account_id:String, config:crate::imap::ImapConfig,
    mailbox:String,uids:Vec<u32>,cancel:Arc<std::sync::atomic::AtomicBool>,
    identity:Option<&mailvault_core::bulk_worker::Identity>,
    owner: OperationPermit,
) -> Result<(archive::ArchiveProgress,Vec<u32>),String> {
    if identity.is_some_and(|i| !i.matches_transport(&config)) { return Err("errors.bulkIdentityChanged".into()); }
    let result = if config.uses_jmap() {
        bulk_delete_jmap_bound(state, account_id, &config, mailbox, uids, cancel, identity).await
    } else if config.uses_graph() {
        bulk_delete_graph(state, account_id, &config, mailbox, uids, cancel, identity).await
    } else {
        let (validity, ids) = match identity {
            Some(mailvault_core::bulk_worker::Identity::Imap {
                validity,
                message_ids,
            }) => (Some(*validity), Some(message_ids.clone())),
            None => (None, None),
            _ => return Err("errors.bulkIdentityChanged".into()),
        };
        archive::bulk_delete_config(
            archive_ctx_owned(state, std::path::PathBuf::new(), owner.clone()),
            account_id,
            config,
            mailbox,
            uids,
            cancel,
            validity,
            ids,
        )
        .await
    };
    drop(owner);
    result
}

/// `delete_provider_only` for several uids of one IMAP folder in one exact
/// UID delete (`archive::delete_exact_batch`), each bound to the generation
/// and Message-ID in `identity`. IMAP only; answers the uids the server no
/// longer holds.
pub(crate) async fn delete_provider_batch(
    state: &Arc<DaemonState>, config: &crate::imap::ImapConfig, mailbox: &str, uids: &[u32],
    identity: &mailvault_core::bulk_worker::Identity, owner: OperationPermit,
) -> Result<Vec<u32>, String> {
    let mailvault_core::bulk_worker::Identity::Imap { validity, message_ids } = identity else { return Err("errors.bulkIdentityChanged".into()) };
    if config.uses_jmap() || config.uses_graph() { return Err("errors.bulkIdentityChanged".into()); }
    let result = archive::delete_exact_batch(&state.imap_pool, config, mailbox, uids, *validity, message_ids).await;
    drop(owner);
    result
}

// ── Routes ───────────────────────────────────────────────────────────────

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "archive_emails" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let account_json = req!(str_arg(&id, params, "accountJson"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            // A selection or a cleanup rule (`background: true`) must not
            // take the priority sessions a click needs; a save the user just
            // asked for stays in front.
            let background = params.get("background").and_then(Value::as_bool).unwrap_or(false);
            let state = Arc::clone(state);
            let original = match state.account_lifecycle.capture(&account_id) {
                Ok(stamp) => stamp,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let owner = match state.account_lifecycle.try_operation(&[original]) {
                Ok(owner) => owner,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let root = match common::vault_root(&state) {
                Ok(r) => r,
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };
            let ctx = archive_ctx_owned(&state, root, owner);
            let guard = RunGuard::register(&state, "archive");
            let cancel = guard.cancel();
            let result = archive::run(ctx, account_id, account_json, mailbox, uids, cancel, background).await;
            drop(guard);
            progress_reply(id, result)
        }
        // Ungated by design (inventory-archive-bulk §3.2): a bulk delete
        // never touches a vault file, only the IMAP server, then records what
        // it deleted in the header cache and custody
        // (`record_server_deleted`). `root` stays an unused empty path rather than
        // resolving `vault_root` (which would gate a route that has nothing
        // to gate) or falling back to `state.app_dir`.
        "bulk_delete_emails" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let account_json = req!(str_arg(&id, params, "accountJson"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            let state = Arc::clone(state);
            let original = match state.account_lifecycle.capture(&account_id) {
                Ok(stamp) => stamp,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let owner = match state.account_lifecycle.try_operation(std::slice::from_ref(&original)) {
                Ok(owner) => owner,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let guard = RunGuard::register(&state, "bulk_delete");
            let result = delete_with_outcomes(&state,account_id,account_json,mailbox,uids,params.get("bin").and_then(Value::as_bool).unwrap_or(true),guard.cancel(),None,original,owner).await.map(|(p,_)|p);
            drop(guard);
            progress_reply(id, result)
        }
        "verify_archived_emails" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            // `null` (api.js's default when the caller omits it) and an
            // absent key both read as "no expected ids", not a parse error.
            let expected_ids: Option<std::collections::HashMap<u32, String>> = match params.get("expectedIds") {
                None | Some(Value::Null) => None,
                Some(v) => match serde_json::from_value(v.clone()) {
                    Ok(m) => Some(m),
                    Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, format!("Invalid expectedIds: {e}"))),
                },
            };
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = common::vault_root(&state)?;
                    let (verified, missing, mismatched) =
                        mailvault_core::message_store::verify_archived(&root, &account_id, &mailbox, &uids, expected_ids.as_ref());
                    Ok(serde_json::json!({
                        "verified": verified,
                        "missing": missing,
                        "mismatched": mismatched,
                    }))
                })
                .await
                .and_then(|r| r),
            )
        }
        // Ungated, no vault: same shape as the app's `cancel_archive` (one
        // atomic store), except it reaches every run currently registered
        // under its own kind instead of a single shared token.
        "cancel_archive" => RpcResponse::success(id, serde_json::json!({"cancelled": cancel_kind(state, "archive")})),
        "cancel_bulk_delete" => RpcResponse::success(id, serde_json::json!({"cancelled": cancel_kind(state, "bulk_delete")})),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::handle_request_for_test;
    use mailvault_core::daemon_ipc::parse_event;
    use serde_json::json;
    use std::sync::atomic::Ordering;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p4_archive_custody_child_outlives_waiter() {
        use std::sync::{mpsc, Mutex};
        use std::time::Duration;
        struct ChildDrain {
            release: Option<mpsc::Sender<()>>,
            done: Option<mpsc::Receiver<String>>,
        }
        impl ChildDrain {
            fn finish(&mut self) -> String {
                self.release.take().unwrap().send(()).unwrap();
                let result = self.done.as_ref().unwrap().recv_timeout(Duration::from_secs(5));
                let Ok(result) = result else { std::process::abort(); };
                self.done.take();
                result
            }
        }
        impl Drop for ChildDrain {
            fn drop(&mut self) {
                if let Some(release) = self.release.take() { let _ = release.send(()); }
                if let Some(done) = self.done.take() {
                    if done.recv_timeout(Duration::from_secs(5)).is_err() { std::process::abort(); }
                }
            }
        }
        let (v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with_one(9)));
        let stamp = s.account_lifecycle.capture("acc").unwrap();
        let owner = s.account_lifecycle.try_operation(&[stamp]).unwrap();
        let original = archive_ctx_owned(&s, v.path().to_path_buf(), owner);
        let append = original.sinks.custody_append.clone();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Mutex::new(release_rx);
        let ctx = Arc::new(ArchiveCtx {
            root: original.root.clone(), pool: original.pool.clone(), gate: original.gate.clone(),
            registry: original.registry.clone(),
            sinks: ArchiveSinks {
                emit: original.sinks.emit.clone(),
                custody_append: Arc::new(move |account, mailbox, rows| {
                    let _ = entered_tx.send(());
                    release_rx.lock().unwrap().recv().map_err(|e| e.to_string())?;
                    append(account, mailbox, rows)
                }),
            },
        });
        drop(original);
        let (done_tx, done_rx) = mpsc::channel();
        let account_json = account_json_for(&server);
        let waiter = tokio::spawn(async move {
            let result = archive::run(ctx, "acc".into(), account_json, "INBOX".into(), vec![9],
                Arc::new(std::sync::atomic::AtomicBool::new(false)), false).await;
            let _ = done_tx.send(format!("{:?}", result.map(|progress| progress.completed)));
        });
        let mut child = ChildDrain { release: Some(release_tx), done: Some(done_rx) };
        entered_rx.recv_timeout(Duration::from_secs(5)).expect("actual core custody child entered");
        drop(waiter);
        assert_eq!(vault_names(v.path(), "acc", "INBOX").len(), 1, "real archive file landed before custody child");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() },
        );
        let close = s.account_lifecycle.try_close(lease, "acc");
        let busy = matches!(&close, Err(crate::account_lifecycle::LifecycleError::Busy));
        if let Ok(mut claim) = close {
            let drained = claim.wait_local_until(tokio::time::Instant::now() + Duration::from_secs(5)).await.unwrap();
            claim.mark_effects_started(drained).unwrap();
            claim.finish_retired().unwrap();
        }
        let result = child.finish();
        let rows = crate::custody::with_conn(&s, |c| entries::read(c, "acc", "INBOX")).unwrap().unwrap_or_default();
        assert!(rows.contains("9"), "custody child did not perform real SQL write: {result:?} {rows}");
        assert!(s.account_lifecycle.try_operation(&[s.account_lifecycle.capture("other").unwrap()]).is_ok());
        assert!(busy, "close succeeded before surviving custody child wrote SQL after retirement: {rows}");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() },
        );
        assert!(s.account_lifecycle.try_close(lease, "acc").is_ok(), "last actual child drop releases owner");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p4_archive_custody_child_survives_parent_abort() {
        use std::sync::{mpsc, Mutex};
        use std::time::Duration;
        struct TaskDone(mpsc::Sender<()>);
        impl Drop for TaskDone { fn drop(&mut self) { let _ = self.0.send(()); } }
        struct Drain { release: Option<mpsc::Sender<()>>, done: Option<mpsc::Receiver<()>> }
        impl Drain {
            fn finish(&mut self) {
                self.release.take().unwrap().send(()).unwrap();
                let result = self.done.as_ref().unwrap().recv_timeout(Duration::from_secs(5));
                if result.is_err() { std::process::abort(); }
                self.done.take();
            }
        }
        impl Drop for Drain {
            fn drop(&mut self) {
                if let Some(release) = self.release.take() { let _ = release.send(()); }
                if let Some(done) = self.done.take() {
                    if done.recv_timeout(Duration::from_secs(5)).is_err() { std::process::abort(); }
                }
            }
        }
        let (vault, state) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with_one(9)));
        let stamp = state.account_lifecycle.capture("acc").unwrap();
        let owner = state.account_lifecycle.try_operation(&[stamp]).unwrap();
        let original = archive_ctx_owned(&state, vault.path().to_path_buf(), owner);
        let append = original.sinks.custody_append.clone();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let task_done = TaskDone(done_tx);
        let release_rx = Mutex::new(release_rx);
        let ctx = Arc::new(ArchiveCtx {
            root: original.root.clone(), pool: original.pool.clone(), gate: original.gate.clone(),
            registry: original.registry.clone(),
            sinks: ArchiveSinks {
                emit: original.sinks.emit.clone(),
                custody_append: Arc::new(move |account, mailbox, rows| {
                    let _ = &task_done;
                    let _ = entered_tx.send(());
                    release_rx.lock().unwrap().recv().map_err(|e| e.to_string())?;
                    append(account, mailbox, rows)
                }),
            },
        });
        drop(original);
        let account_json = account_json_for(&server);
        let parent = tokio::spawn(async move {
            archive::run(ctx, "acc".into(), account_json, "INBOX".into(), vec![9],
                Arc::new(std::sync::atomic::AtomicBool::new(false)), false).await
        });
        let mut drain = Drain { release: Some(release_tx), done: Some(done_rx) };
        entered_rx.recv_timeout(Duration::from_secs(5)).expect("real custody child entered");
        parent.abort();
        let cancelled = match parent.await { Err(err) => err.is_cancelled(), Ok(_) => false };
        assert!(cancelled, "outer run must actually be destroyed");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() });
        assert!(matches!(state.account_lifecycle.try_close(lease, "acc"), Err(crate::account_lifecycle::LifecycleError::Busy)),
            "started child lost ownership when its parent was cancelled");
        drain.finish();
        let rows = crate::custody::with_conn(&state, |c| entries::read(c, "acc", "INBOX")).unwrap().unwrap_or_default();
        assert!(rows.contains("9"), "started child did not publish its actual custody SQL");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let lease = crate::account_workflows::AccountLease::detached_for_test(
                crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() });
            if state.account_lifecycle.try_close(lease, "acc").is_ok() { break; }
            assert!(tokio::time::Instant::now() < deadline, "actual child completion did not release owner");
            tokio::task::yield_now().await;
        }
    }

    fn st(mail_dir_ok: bool) -> (tempfile::TempDir, Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap().keep();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir, mail_dir_ok);
        std::fs::write(s.app_dir.join("accounts.json"), r#"[{"id":"acc"},{"id":"acct1"},{"id":"other"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (vault, s)
    }

    fn admitted(s: &Arc<DaemonState>, id: &str) -> (AccountStamp, OperationPermit) {
        let stamp = s.account_lifecycle.capture(id).unwrap();
        let owner = s.account_lifecycle.try_operation(std::slice::from_ref(&stamp)).unwrap();
        (stamp, owner)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    fn cancels_snapshot(s: &Arc<DaemonState>) -> std::collections::HashMap<&'static str, usize> {
        s.run_tokens
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (*k, v.len()))
            .collect()
    }

    // ── Registry: routing isolation (the N4 fix, at the real registry) ──────

    #[tokio::test]
    async fn cancel_archive_does_not_touch_a_live_bulk_delete_token() {
        let (_v, s) = st(true);
        let bulk_guard = RunGuard::register(&s, "bulk_delete");
        let n = cancel_kind(&s, "archive");
        assert_eq!(n, 0, "no archive token is registered");
        assert!(!bulk_guard.cancel().load(Ordering::Relaxed), "cancel_archive must not cancel a live bulk delete");
    }

    #[tokio::test]
    async fn cancel_bulk_delete_does_not_touch_a_live_archive_token() {
        let (_v, s) = st(true);
        let archive_guard = RunGuard::register(&s, "archive");
        let n = cancel_kind(&s, "bulk_delete");
        assert_eq!(n, 0);
        assert!(!archive_guard.cancel().load(Ordering::Relaxed), "cancel_bulk_delete must not cancel a live archive");
    }

    #[tokio::test]
    async fn a_second_archive_run_does_not_orphan_the_first() {
        // The other half of N4: today's single-slot design replaces the Arc
        // on the second run, silently orphaning the first (uncancellable).
        let (_v, s) = st(true);
        let g1 = RunGuard::register(&s, "archive");
        let t1 = g1.cancel();
        let _g2 = RunGuard::register(&s, "archive");
        let n = cancel_kind(&s, "archive");
        assert_eq!(n, 2, "both concurrent archive runs are individually tracked");
        assert!(t1.load(Ordering::Relaxed), "the first run must still be cancellable after a second one starts");
    }

    // ── RAII: every exit path removes exactly its own token ─────────────────

    #[tokio::test]
    async fn guard_drops_on_normal_completion() {
        let (_v, s) = st(true);
        {
            let _guard = RunGuard::register(&s, "archive");
            assert_eq!(cancels_snapshot(&s).get("archive"), Some(&1));
        }
        assert_eq!(cancels_snapshot(&s).get("archive"), None, "the map must not keep a present-but-empty entry");
    }

    #[tokio::test]
    async fn guard_drops_when_the_run_returns_an_error() {
        let (_v, s) = st(true);
        async fn run_that_fails(state: &Arc<DaemonState>) -> Result<(), String> {
            let _guard = RunGuard::register(state, "archive");
            Err("boom".to_string())
        }
        let _ = run_that_fails(&s).await;
        assert_eq!(cancels_snapshot(&s).get("archive"), None);
    }

    #[tokio::test]
    async fn guard_drops_when_the_run_is_cancelled() {
        let (_v, s) = st(true);
        {
            let guard = RunGuard::register(&s, "archive");
            guard.cancel().store(true, Ordering::Relaxed);
            // the run notices cancellation and returns early here; the guard
            // still drops on the way out, same as any other exit.
        }
        assert_eq!(cancels_snapshot(&s).get("archive"), None);
    }

    #[tokio::test]
    async fn guard_drops_when_the_task_holding_it_panics() {
        let (_v, s) = st(true);
        let s2 = Arc::clone(&s);
        let handle = tokio::spawn(async move {
            let _guard = RunGuard::register(&s2, "archive");
            panic!("deliberate registry-holder panic");
        });
        let joined = handle.await;
        assert!(joined.is_err(), "the spawned task must have panicked");
        assert_eq!(cancels_snapshot(&s).get("archive"), None, "a panicking run must not leak its cancel token");
    }

    /// The panic path through the real sink, not just a bare `RunGuard`:
    /// `archive::run`'s very first act is `(sinks.emit)(...)`: a sink that
    /// panics there must still leave the registry clean once the panic
    /// unwinds through the guard's `Drop`. `panic = "abort"` in this crate's
    /// Cargo.toml is scoped to `[profile.release]` only; the test profile
    /// unwinds, so `Drop` runs and `tokio::spawn`'s `JoinHandle` observes an
    /// `Err` instead of the process aborting.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_panicking_sink_still_frees_the_runs_cancel_token() {
        let (_v, s) = st(true);
        let panicking_emit: Arc<dyn Fn(&str, Value) + Send + Sync> = Arc::new(|_, _| panic!("deliberate sink panic"));
        let ctx = Arc::new(ArchiveCtx {
            root: std::env::temp_dir(),
            pool: Arc::clone(&s.imap_pool),
            gate: Arc::new(|work: &mut dyn FnMut() -> Result<(), String>| work()),
            sinks: ArchiveSinks {
                emit: panicking_emit,
                custody_append: Arc::new(|_, _, _| Ok(0)),
            },
            registry: Arc::clone(&s.vault_registry),
        });
        let s2 = Arc::clone(&s);
        let handle = tokio::spawn(async move {
            let guard = RunGuard::register(&s2, "archive");
            let cancel = guard.cancel();
            let _ = archive::run(ctx, "acct".into(), "{\"email\":\"a\",\"imapHost\":\"h\"}".into(), "INBOX".into(), vec![1], cancel, false).await;
        });
        let joined = handle.await;
        assert!(joined.is_err(), "the sink's panic must have propagated out of the run");
        assert_eq!(cancels_snapshot(&s).get("archive"), None, "cancel token leaked after the sink panicked");
    }

    // ── Routes: gating ───────────────────────────────────────────────────

    #[tokio::test]
    async fn archive_emails_is_gated_while_the_vault_is_being_moved() {
        let (_v, s) = st(true);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": "{}", "mailbox": "INBOX", "uids": [1]})).await;
        let err = r.error.unwrap();
        assert!(err.message.starts_with("E_VAULT_UNAVAILABLE:"), "{}", err.message);
        // No token was leaked by a route that returned before ever
        // registering one.
        assert_eq!(cancels_snapshot(&s).get("archive"), None);
    }

    #[tokio::test]
    async fn verify_archived_emails_is_gated_while_the_vault_is_being_moved() {
        let (_v, s) = st(true);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let r = call(&s, "verify_archived_emails", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1]})).await;
        let err = r.error.unwrap();
        assert!(err.message.starts_with("E_VAULT_UNAVAILABLE:"), "{}", err.message);
    }

    #[tokio::test]
    async fn bulk_delete_emails_succeeds_while_the_vault_is_being_moved() {
        // The mirror image of the two tests above: an ungated route must NOT
        // be refused by the vault gate at all. The IMAP delete itself fails
        // fast (no server at this address), which is fine: the assertion is
        // about the RPC layer, not about the delete outcome.
        let (_v, s) = st(true);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let r = call(
            &s,
            "bulk_delete_emails",
            json!({"accountId": "acc", "accountJson": "{\"email\":\"a\",\"imapHost\":\"127.0.0.1\",\"imapPort\":1}", "mailbox": "INBOX", "uids": [1]}),
        )
        .await;
        assert!(r.error.is_none(), "bulk_delete_emails must not be gated by vault_closed: {:?}", r.error);
    }

    #[tokio::test]
    async fn cancel_archive_and_cancel_bulk_delete_are_ungated() {
        let (_v, s) = st(true);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(call(&s, "cancel_archive", json!({})).await.result.unwrap(), json!({"cancelled": 0}));
        assert_eq!(call(&s, "cancel_bulk_delete", json!({})).await.result.unwrap(), json!({"cancelled": 0}));
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let (_v, s) = st(true);
        assert!(route(&s, "search_index_status", &json!({}), json!(1)).await.is_none());
    }

    // ── Routes: reach the router through handle_request ──────────────────

    #[tokio::test]
    async fn archive_emails_reaches_this_router_through_handle_request() {
        let (_v, s) = st(true);
        // Bad JSON: proves the request reached mailvault_core::archive's own
        // parse error rather than falling through to "unknown method" (which
        // would mean the wiring in server.rs never reached this router).
        let resp = handle_request_for_test(&s, "archive_emails", json!({"accountId": "acc", "accountJson": "not json", "mailbox": "INBOX", "uids": []})).await;
        let err = resp.error.expect("must be an error");
        assert_ne!(err.code, ipc::METHOD_NOT_FOUND, "archive_emails did not reach handlers::archive::route");
        assert!(err.message.contains("Bad account JSON"), "{}", err.message);
    }

    // ── verify_archived_emails: shape parity with the old app command ────

    fn seed_file(root: &std::path::Path, account: &str, mailbox: &str, uid: u32, flags: &[&str]) {
        seed_file_with_body(root, account, mailbox, uid, flags, b"body");
    }

    fn seed_file_with_body(root: &std::path::Path, account: &str, mailbox: &str, uid: u32, flags: &[&str], body: &[u8]) {
        let flags: Vec<String> = flags.iter().map(|s| s.to_string()).collect();
        let cur = mailvault_core::vault_files::cur_path(root, account, mailbox);
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(mailvault_core::vault_files::build_maildir_filename(uid, &flags)), body).unwrap();
    }

    #[tokio::test]
    async fn verify_archived_emails_matches_verified_missing_mismatched_shape() {
        let (v, s) = st(true);
        seed_file(v.path(), "acc", "INBOX", 1, &["archived"]);
        let r = call(&s, "verify_archived_emails", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1, 2]})).await;
        assert_eq!(r.result.unwrap(), json!({"verified": [1], "missing": [2], "mismatched": []}));
    }

    /// A working-cache copy (no `A`) is not an archive: the delete that
    /// follows a verify must not trust it, since eviction may remove it.
    #[tokio::test]
    async fn verify_archived_emails_does_not_verify_a_cache_copy() {
        let (v, s) = st(true);
        seed_file(v.path(), "acc", "INBOX", 1, &["seen"]);
        seed_file(v.path(), "acc", "INBOX", 2, &["archived", "seen"]);
        let r = call(&s, "verify_archived_emails", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1, 2]})).await;
        assert_eq!(r.result.unwrap(), json!({"verified": [2], "missing": [1], "mismatched": []}));
    }

    #[tokio::test]
    async fn verify_archived_emails_expected_ids_mismatch_case() {
        let (v, s) = st(true);
        // A real Message-ID on disk, deliberately different from the one the
        // caller expects: present-but-different is `mismatched`, not
        // `verified` (a fixture with no Message-ID at all would fall through
        // to `verified` instead, per `maildir::verify_listed`).
        seed_file_with_body(v.path(), "acc", "INBOX", 1, &["archived"], b"Message-ID: <on-disk@example.com>\r\n\r\nbody\r\n");
        let r = call(
            &s,
            "verify_archived_emails",
            json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1], "expectedIds": {"1": "<some-other-id@example.com>"}}),
        )
        .await;
        assert_eq!(r.result.unwrap(), json!({"verified": [], "missing": [], "mismatched": [1]}));
    }

    #[tokio::test]
    async fn verify_archived_emails_null_expected_ids_is_not_a_parse_error() {
        let (v, s) = st(true);
        seed_file(v.path(), "acc", "INBOX", 1, &["archived"]);
        let r = call(&s, "verify_archived_emails", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1], "expectedIds": null})).await;
        assert_eq!(r.result.unwrap(), json!({"verified": [1], "missing": [], "mismatched": []}));
    }

    // ── bulk_delete_emails: never touches the vault ───────────────────────

    #[tokio::test]
    async fn bulk_delete_emails_never_touches_the_vault() {
        let (v, s) = st(true);
        seed_file(v.path(), "acc", "INBOX", 1, &[]);
        let before = std::fs::read_dir(mailvault_core::vault_files::cur_path(v.path(), "acc", "INBOX"))
            .unwrap()
            .count();

        let _ = call(
            &s,
            "bulk_delete_emails",
            json!({"accountId": "acc", "accountJson": "{\"email\":\"a\",\"imapHost\":\"127.0.0.1\",\"imapPort\":1}", "mailbox": "INBOX", "uids": [1]}),
        )
        .await;

        let after = std::fs::read_dir(mailvault_core::vault_files::cur_path(v.path(), "acc", "INBOX"))
            .unwrap()
            .count();
        assert_eq!(before, after, "bulk_delete_emails must not change a single vault file");
    }

    // ── bulk_delete_emails: what the app must stop showing ────────────────
    //
    // The delete touches no vault file, but the header cache still listed the
    // deleted uids and custody never learned the server copy was deleted by
    // this app, so a reopened folder showed them again as "archived".

    fn inbox_with(uids: &[u32]) -> mock_imap::state::Mailbox {
        let mut mb = mock_imap::state::Mailbox::new("INBOX");
        for &uid in uids {
            mb.add(mock_imap::Message::new(
                uid,
                format!("From: s@example.com\r\nTo: user@example.com\r\nSubject: m{uid}\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <m{uid}@example.com>\r\n\r\nbody\r\n"),
            ));
        }
        mb
    }

    fn cached_uids(s: &Arc<DaemonState>) -> Vec<u32> {
        let mut v: Vec<u32> = crate::custody::with_conn(s, |c| mailvault_core::custody::cache::uid_set(c, "acc", "INBOX")).unwrap().into_iter().collect();
        v.sort();
        v
    }

    fn seed_headers(s: &Arc<DaemonState>, uids: &[u32]) {
        let rows: Vec<Value> = uids.iter().map(|u| json!({"uid": u, "subject": format!("m{u}"), "flags": []})).collect();
        crate::custody::with_conn(s, |c| mailvault_core::custody::cache::save_headers(c, "acc", "INBOX", &json!({"emails": rows, "syncTotalEmails": uids.len()}).to_string())).unwrap();
    }

    async fn bulk_delete(s: &Arc<DaemonState>, server: &mock_imap::MockImap, uids: &[u32]) -> Value {
        let r = call(
            s,
            "bulk_delete_emails",
            json!({"accountId": "acc", "accountJson": account_json_for(server), "mailbox": "INBOX", "uids": uids, "bin": false}),
        )
        .await;
        r.result.expect("bulk_delete_emails must succeed")
    }

    /// Gmail: the bulk delete's in-place expunge of INBOX only took the label
    /// off, and All Mail kept the message. It goes through Trash, whose copy
    /// is expunged; the other message stays everywhere.
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_delete_emails_on_gmail_leaves_no_copy_in_all_mail() {
        use mock_imap::state::{GmailMsg, GMAIL_ALL_MAIL, GMAIL_TRASH};
        let (_v, s) = st(true);
        let raw = |n: u32| format!("From: s@example.com\r\nSubject: m{n}\r\nMessage-ID: <m{n}@example.com>\r\n\r\nbody\r\n");
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::gmail()
                .gmail_message(GmailMsg::new(raw(1)).labels(&["\\Inbox"]))
                .gmail_message(GmailMsg::new(raw(2)).labels(&["\\Inbox"])),
        );
        bulk_delete(&s, &server, &[1]).await;
        let state = server.state();
        let holds = |mailbox: &str, n: u32| {
            state.find(mailbox).unwrap().messages.iter().any(|m| String::from_utf8_lossy(&m.raw).contains(&format!("<m{n}@example.com>")))
        };
        for mailbox in ["INBOX", GMAIL_ALL_MAIL, GMAIL_TRASH] {
            assert!(!holds(mailbox, 1), "{mailbox} still holds it: {:?}", server.commands());
        }
        assert!(holds("INBOX", 2) && holds(GMAIL_ALL_MAIL, 2), "the other message stays");
    }

    /// Email Cleanup: Delete on a Newsletter group finished, and every row
    /// stayed listed. The deleted copies' classifications go with them; a uid
    /// the server kept, and the same uid in another folder, stay.
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_delete_emails_forgets_the_classification_of_a_deleted_copy() {
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with(&[7, 8])));
        crate::classification::seed_for_test(&s.app_dir, "acc", &[("<m7>", "INBOX", 7), ("<m8>", "INBOX", 8), ("<a7>", "Archive", 7)]);

        bulk_delete(&s, &server, &[7]).await;

        assert_eq!(crate::classification::keys_for_test(&s.app_dir, "acc"), vec!["<a7>".to_string(), "<m8>".to_string()]);
    }

    /// A due follow-up reminder points at a Sent copy by uid. The bulk delete
    /// that removed that copy ends the reminder too, and says so; a uid the
    /// server kept leaves its reminder alone.
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_delete_emails_ends_the_reminder_of_a_deleted_copy() {
        use mailvault_core::app_db::{self, follow_up};
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with(&[7, 8])));
        app_db::with(&s.app_dir, |c| {
            for (id, uid) in [("gone", 7u32), ("kept", 8u32)] {
                follow_up::insert(c, id, "acc", &format!("<m{uid}@example.com>"), "", "", "INBOX", &[], 1, 2)?;
                follow_up::record_outcome(c, id, &follow_up::Outcome::NoReply { sent_mailbox: "INBOX".into(), sent_uid: uid }, 3)?;
            }
            Ok(())
        })
        .unwrap();
        let mut events = s.events.subscribe();

        bulk_delete(&s, &server, &[7]).await;

        let state_of = |id: &str| app_db::with(&s.app_dir, |c| follow_up::get(c, id)).unwrap().unwrap().state;
        assert_eq!(state_of("gone"), "dismissed");
        assert_eq!(state_of("kept"), "due");
        let mut sent = Vec::new();
        while let Ok(line) = events.try_recv() {
            if let Some((name, payload)) = mailvault_core::daemon_ipc::parse_event(&line) {
                if name == "follow-up" {
                    sent.push(payload);
                }
            }
        }
        assert_eq!(sent, vec![json!({"id": "gone", "state": "dismissed"})]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_delete_emails_takes_the_deleted_uids_out_of_the_header_cache() {
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with(&[7, 8])));
        seed_headers(&s, &[7, 8]);

        let result = bulk_delete(&s, &server, &[7]).await;

        assert_eq!(result["completed"], json!(1));
        assert_eq!(cached_uids(&s), vec![8], "only the uid the server lost leaves the list");
        // The app's own removal tally, so the list stays complete against the
        // sync's baseline (`syncTotalEmails - appRemovedSinceSync`).
        let meta = crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::load_meta(c, "acc", "INBOX")).unwrap().unwrap();
        let meta: Value = serde_json::from_str(&meta).unwrap();
        assert_eq!(meta["appRemovedSinceSync"], json!(1));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_delete_emails_marks_the_archived_copy_as_deleted_from_the_server() {
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with(&[7, 8])));
        crate::custody::with_conn(&s, |c| {
            entries::upsert(c, "acc", "INBOX", &[
                json!({"uid": 7, "source": "local", "subject": "m7"}),
                json!({"uid": 8, "source": "local", "subject": "m8"}),
            ])
        })
        .unwrap();

        bulk_delete(&s, &server, &[7]).await;

        let rows: Vec<Value> = serde_json::from_str(&crate::custody::with_conn(&s, |c| entries::read(c, "acc", "INBOX")).unwrap().unwrap()).unwrap();
        let of = |uid: u64| rows.iter().find(|e| e["uid"] == json!(uid)).unwrap().clone();
        assert_eq!(of(7)["serverDeleted"], json!(true), "custody reads this as 'we deleted it'");
        assert_eq!(of(7)["subject"], json!("m7"), "the rest of the entry is kept");
        assert!(of(8).get("serverDeleted").is_none(), "a uid this run did not delete is not stamped");
    }

    // ── Archive against a live mock IMAP server ───────────────────────────
    //
    // Reuses the pattern `sync_engine.rs`'s own tests already use
    // (`mock_imap::{MockImap, Scenario}`, a synthetic mailbox) rather than
    // building a second harness.

    fn account_json_for(server: &mock_imap::MockImap) -> String {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        serde_json::json!({
            "email": "user@example.com",
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
        })
        .to_string()
    }

    fn inbox_with_one(uid: u32) -> mock_imap::state::Mailbox {
        let mut mb = mock_imap::state::Mailbox::new("INBOX");
        mb.add(mock_imap::Message::new(
            uid,
            "From: sender@example.com\r\nTo: user@example.com\r\nSubject: hi\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <m1@example.com>\r\n\r\nbody\r\n".to_string(),
        ));
        mb
    }

    fn manual_nudge_channel(st: &Arc<crate::search_index::SearchIndexState>) -> std::sync::mpsc::Receiver<mailvault_core::search_index::plan::Signal> {
        // Same seam `search_index.rs`'s own tests use: install a manual
        // channel so `nudge`'s `send` has somewhere to land without needing
        // the real background worker running.
        let (tx, rx) = std::sync::mpsc::channel();
        *st.signals.lock().unwrap() = Some(tx);
        rx
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_writes_under_the_gate_and_nudges_in_process() {
        let (v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with_one(7)));
        let rx = manual_nudge_channel(&s.search_index);

        let r = call(
            &s,
            "archive_emails",
            json!({"accountId": "acc", "accountJson": account_json_for(&server), "mailbox": "INBOX", "uids": [7]}),
        )
        .await;

        let result = r.result.expect("archive_emails must succeed");
        assert_eq!(result["completed"], json!(1));
        assert_eq!(result["errors"], json!(0));

        let cur = mailvault_core::vault_files::cur_path(v.path(), "acc", "INBOX");
        let written: Vec<_> = std::fs::read_dir(&cur).unwrap().collect();
        assert_eq!(written.len(), 1, "the .eml landed under the vault root the gate was given");

        match rx.recv_timeout(std::time::Duration::from_secs(2)) {
            Ok(mailvault_core::search_index::plan::Signal::Nudge { account_id, .. }) => {
                assert_eq!(account_id, "acc");
            }
            other => panic!("archive_emails must nudge the search index in-process: {other:?}"),
        }
    }

    #[tokio::test]
    async fn archive_emails_is_refused_mid_write_when_the_vault_closes_under_it() {
        // Pins the "held across the write, not merely checked" property from
        // the daemon side: a move that starts after the route already read
        // `vault_root` but before the gate's write must still be refused.
        let (_v, s) = st(true);
        let ctx = archive_ctx(&s, s.data_dir.clone());
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let mut wrote = false;
        let err = (ctx.gate)(&mut || {
            wrote = true;
            Ok(())
        })
        .unwrap_err();
        assert!(err.starts_with("E_VAULT_UNAVAILABLE:"), "{err}");
        assert!(!wrote, "the gate must refuse before running the write closure");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_progress_reaches_a_channel_subscriber_with_operation_and_camel_case() {
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with_one(9)));
        let mut sub = s.events.subscribe();

        let _ = call(
            &s,
            "archive_emails",
            json!({"accountId": "acc", "accountJson": account_json_for(&server), "mailbox": "INBOX", "uids": [9]}),
        )
        .await;

        let mut saw_final = false;
        while let Ok(line) = tokio::time::timeout(std::time::Duration::from_secs(2), sub.recv()).await {
            let Ok(line) = line else { break };
            let Some((name, payload)) = parse_event(&line) else { continue };
            if name != "archive-progress" {
                continue;
            }
            assert_eq!(payload["operation"], json!("archive"));
            assert_eq!(payload["accountId"], json!("acc"));
            assert_eq!(payload["mailbox"], json!("INBOX"));
            // camelCase key present (this field has no skip_serializing_if,
            // so it is always on the wire) and the pre-3.3 snake_case
            // spelling never is.
            assert!(payload.get("bandwidthLimited").is_some(), "{payload}");
            assert!(payload.get("bandwidth_limited").is_none(), "{payload}");
            assert!(payload.get("last_error").is_none());
            if payload["active"] == json!(false) {
                saw_final = true;
                break;
            }
        }
        assert!(saw_final, "never observed the final archive-progress frame");
    }

    // ── archive_emails on an Outlook.com (Graph) account ─────────────────
    //
    // Its token carries Graph scopes only, so the run must fetch each body
    // from Graph by the uid's ledger id, never dial IMAP with it (discussion
    // 23: every message failed). `imapHost` points at a port nothing listens
    // on, so a run that still dials IMAP fails at once instead of hanging.

    const GRAPH_MIME: &str = "From: sender@example.com\r\nTo: user@outlook.com\r\nSubject: hi\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <g7@example.com>\r\n\r\nbody\r\n";

    fn graph_account_json() -> String {
        serde_json::json!({
            "email": "user@outlook.com",
            "imapHost": "127.0.0.1",
            "imapPort": 1,
            "authType": "oauth2",
            "oauth2Transport": "graph",
            "oauth2AccessToken": "tok",
        })
        .to_string()
    }

    fn seed_ledger(root: &std::path::Path, account: &str, mailbox: &str, ledger: Value) {
        let dir = root.join("email_cache").join(mailvault_core::header_cache::cache_base_name(account, mailbox));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(mailvault_core::graph_ledger::LEDGER_FILE), ledger.to_string()).unwrap();
    }

    fn vault_names(root: &std::path::Path, account: &str, mailbox: &str) -> Vec<String> {
        let cur = mailvault_core::vault_files::cur_path(root, account, mailbox);
        std::fs::read_dir(&cur)
            .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_fetches_a_graph_account_from_graph_not_imap() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7": "gid-7"}));
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(200, GRAPH_MIME.to_string())]);

        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": graph_account_json(), "mailbox": "INBOX", "uids": [7]})).await;

        let result = r.result.expect("archive_emails must succeed");
        assert_eq!(result["errors"], json!(0), "{result}");
        assert_eq!(result["completed"], json!(1), "{result}");
        let names = vault_names(v.path(), "acc", "INBOX");
        assert_eq!(names.len(), 1, "{names:?}");
        assert!(mailvault_core::maildir::carries_archived(&names[0]), "stored as archived: {names:?}");
        let cur = mailvault_core::vault_files::cur_path(v.path(), "acc", "INBOX");
        assert_eq!(std::fs::read(cur.join(&names[0])).unwrap(), GRAPH_MIME.as_bytes());
        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert!(requests[0].path.ends_with("/me/messages/gid-7/$value"), "{}", requests[0].path);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_replaces_the_opened_graph_copy_with_the_archived_one() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7": "gid-7"}));
        // What `graph_cache_mime` leaves when the user opened the message.
        seed_file_with_body(v.path(), "acc", "INBOX", 7, &[], GRAPH_MIME.as_bytes());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(200, GRAPH_MIME.to_string())]);

        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": graph_account_json(), "mailbox": "INBOX", "uids": [7]})).await;

        let result = r.result.expect("archive_emails must succeed");
        assert_eq!(result["completed"], json!(1), "{result}");
        let names = vault_names(v.path(), "acc", "INBOX");
        assert_eq!(names.len(), 1, "one file per uid: {names:?}");
        assert!(mailvault_core::maildir::carries_archived(&names[0]), "{names:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_fails_a_graph_uid_the_ledger_does_not_know() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7": "gid-7"}));
        let _graph = crate::handlers::graph::test_graph_mock_with(Vec::new());

        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": graph_account_json(), "mailbox": "INBOX", "uids": [8]})).await;

        let result = r.result.expect("archive_emails must reply");
        assert_eq!(result["errors"], json!(1), "{result}");
        let last = result["lastError"].as_str().unwrap_or_default();
        assert!(!last.contains("IMAP"), "never dialled IMAP: {last}");
        assert!(last.contains("UID 8"), "names the uid: {last}");
        assert!(crate::handlers::graph::test_graph_requests().is_empty());
        assert!(vault_names(v.path(), "acc", "INBOX").is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_waits_out_a_graph_429_and_stores_the_message() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7": "gid-7"}));
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(429, String::new()), (200, GRAPH_MIME.to_string())]);

        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": graph_account_json(), "mailbox": "INBOX", "uids": [7]})).await;

        let result = r.result.expect("archive_emails must succeed");
        assert_eq!(result["completed"], json!(1), "{result}");
        assert_eq!(crate::handlers::graph::test_graph_requests().len(), 2);
        assert_eq!(vault_names(v.path(), "acc", "INBOX").len(), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn archive_emails_does_not_read_a_lasting_graph_429_as_the_daily_limit() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7": "gid-7"}));
        let throttled = r#"{"error":{"code":"ApplicationThrottled","message":"Application is over its MailboxConcurrency limit."}}"#;
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(429, throttled.to_string()); 3]);

        let r = call(&s, "archive_emails", json!({"accountId": "acc", "accountJson": graph_account_json(), "mailbox": "INBOX", "uids": [7]})).await;

        let result = r.result.expect("archive_emails must reply");
        assert_eq!(result["errors"], json!(1), "{result}");
        assert_eq!(result["bandwidthLimited"], json!(false), "{result}");
        assert!(result["lastError"].as_str().unwrap_or_default().contains("429"), "{result}");
        assert_eq!(crate::handlers::graph::test_graph_requests().len(), 3, "two retries, then give up");
    }
    /// The delete step of a JMAP bulk delete on a session that expired after
    /// it connected (the server answers 401 once): it connects again once and
    /// every uid still counts, none as an error.
    #[tokio::test]
    async fn jmap_bulk_delete_connects_again_once_when_the_session_expired() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (_v, s) = st(true);
        let listing = handle_request_for_test(&s, "imap_get_emails", json!({"account": support::account_json(&m, port), "mailbox": "INBOX", "page": 1, "limit": 50}))
            .await
            .result
            .expect("listed");
        let uids: Vec<u32> = listing["emails"].as_array().unwrap().iter().map(|e| e["uid"].as_u64().unwrap() as u32).collect();
        assert_eq!(uids.len(), 2);
        let fetches = m.requests().iter().filter(|r| r.path.starts_with("/jmap/session")).count();
        m.mutate(|st| st.faults.push(mock_jmap::Fault::UnauthorizedOnce));

        let config = support::config(&m, port);
        let (p, deleted) = bulk_delete_jmap_bound(&s, "acct1".into(), &config, "INBOX".into(), uids.clone(), Arc::new(std::sync::atomic::AtomicBool::new(false)), None)
            .await
            .expect("ran");

        assert_eq!((p.completed, p.errors), (2, 0));
        let mut deleted = deleted;
        deleted.sort();
        let mut want = uids;
        want.sort();
        assert_eq!(deleted, want);
        assert_eq!(m.requests().iter().filter(|r| r.path.starts_with("/jmap/session")).count(), fetches + 1, "exactly one reconnect");
        assert!(trap.accept().is_err(), "no IMAP dial");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_bound_delete_checks_generation_on_the_deletion_connection() {
        use mailvault_core::bulk_worker::Identity;
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::new().mailbox(inbox_with(&[7, 8]).with_uid_validity(2)),
        );
        let proof = Identity::Imap {
            validity: 1,
            message_ids: std::collections::HashMap::new(),
        };
        let (original, owner) = admitted(&s, "acc");
        let (p, deleted) = delete_with_outcomes(
            &s,
            "acc".into(),
            account_json_for(&server),
            "INBOX".into(),
            vec![7],
            false,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await
        .unwrap();
        assert_eq!((p.completed, p.errors), (0, 1));
        assert!(deleted.is_empty());
        assert!(
            server
                .commands()
                .iter()
                .all(|c| !c.contains("UID STORE") && !c.contains("EXPUNGE")),
            "mismatched generation must refuse before mutation"
        );
    }
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_bound_delete_returns_exact_uids_and_keeps_other_folders() {
        use mailvault_core::bulk_worker::Identity;
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::new()
                .mailbox(inbox_with(&[7, 8]))
                .mailbox({
                    let mut m = inbox_with(&[7]);
                    m.name = "Sent".into();
                    m
                }),
        );
        seed_headers(&s, &[7, 8]);
        let proof = Identity::Imap {
            validity: 1,
            message_ids: std::collections::HashMap::new(),
        };
        let (original, owner) = admitted(&s, "acc");
        let (p, deleted) = delete_with_outcomes(
            &s,
            "acc".into(),
            account_json_for(&server),
            "INBOX".into(),
            vec![7],
            false,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await
        .unwrap();
        assert_eq!((p.completed, p.errors), (1, 0));
        assert_eq!(deleted, vec![7]);
        assert_eq!(cached_uids(&s), vec![8]);
        let commands = server.commands();
        assert!(commands.iter().any(|c| c.contains("UID EXPUNGE 7")));
        assert!(commands
            .iter()
            .all(|c| !c.contains("MOVE") && !c.contains("UID COPY")));
        assert!(server.state().mailboxes.iter().find(|mailbox|mailbox.name=="Sent").unwrap()
            .messages
            .iter()
            .any(|m| m.uid == 7));
    }
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_bound_delete_without_uidplus_refuses_broad_expunge() {
        use mailvault_core::bulk_worker::Identity;
        let (_v, s) = st(true);
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::new()
                .without_cap("UIDPLUS")
                .mailbox(inbox_with(&[7, 8])),
        );
        let proof = Identity::Imap {
            validity: 1,
            message_ids: std::collections::HashMap::new(),
        };
        let (original, owner) = admitted(&s, "acc");
        let (p, deleted) = delete_with_outcomes(
            &s,
            "acc".into(),
            account_json_for(&server),
            "INBOX".into(),
            vec![7],
            false,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await
        .unwrap();
        assert_eq!((p.completed, p.errors), (0, 1));
        assert!(deleted.is_empty());
        assert!(server
            .commands()
            .iter()
            .all(|c| !c.contains("UID STORE") && !c.contains("EXPUNGE")));
    }
    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_graph_delete_keeps_a_bin_copy_then_removes_for_good() {
        const RAW: &str = "From: a@b.test\r\nSubject: Hi\r\nMessage-ID: <g7@x>\r\n\r\nbody\r\n";
        let gone = || (404, json!({"error":{"code":"ErrorItemNotFound"}}).to_string());
        // (mode, answers, deleted, errors, binned)
        for (mode, answers, done, errors, binned) in [
            ("removed", vec![(200, RAW.into()), (204, String::new())], 1, 0, 1),
            ("throttled", vec![(200, RAW.into()), (429, String::new()), (204, String::new())], 1, 0, 1),
            ("gone", vec![gone(), gone()], 1, 0, 0),
            ("no copy", vec![(400, "refused".into())], 0, 1, 0),
            ("refused", vec![(200, RAW.into()), (400, "refused".into())], 0, 1, 1),
        ] {
            let _graph = crate::handlers::graph::test_graph_mock_with(answers);
            let (v, s) = st(true);
            seed_ledger(v.path(), "acc", "INBOX", json!({"7": "graph-A"}));
            let (original, owner) = admitted(&s, "acc");
            let (p, deleted) = delete_with_outcomes(
                &s, "acc".into(), graph_account_json(), "INBOX".into(), vec![7], true,
                Arc::new(std::sync::atomic::AtomicBool::new(false)), None, original, owner,
            )
            .await
            .unwrap();
            assert_eq!((p.completed, p.errors, deleted.len()), (done, errors, done), "{mode}");
            let bin = handle_request_for_test(&s, "deleted.list", json!({})).await.result.unwrap();
            assert_eq!(bin.as_array().unwrap().len(), binned, "{mode}");
            let requests = crate::handlers::graph::test_graph_requests();
            let removes = requests.iter().filter(|r| r.path.ends_with("/messages/graph-A/permanentDelete")).count();
            assert_eq!(removes, match mode { "throttled" => 2, "no copy" => 0, _ => 1 }, "{mode}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_graph_delete_refuses_a_rebound_or_unknown_uid_before_any_request() {
        for (ledger, identity) in [(json!({"7": "graph-B"}), Some("graph-A")), (json!({"7": "graph-A"}), Some("")), (json!({}), None)] {
            let _graph = crate::handlers::graph::test_graph_mock_with(vec![]);
            let (v, s) = st(true);
            seed_ledger(v.path(), "acc", "INBOX", ledger);
            let (original, owner) = admitted(&s, "acc");
            let identity = identity.map(|id| mailvault_core::bulk_worker::Identity::Graph {
                ids: (!id.is_empty()).then(|| (7, id.to_string())).into_iter().collect(),
            });
            let result = delete_with_outcomes(
                &s, "acc".into(), graph_account_json(), "INBOX".into(), vec![7], true,
                Arc::new(std::sync::atomic::AtomicBool::new(false)), identity.as_ref(), original, owner,
            )
            .await;
            assert!(matches!(result, Err(ref e) if e == "errors.bulkIdentityChanged"));
            assert!(crate::handlers::graph::test_graph_requests().is_empty());
        }
    }

    #[tokio::test]
    async fn bulk_bound_jmap_preserves_remove_label_and_destroy_if_last() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (_v, s) = st(true);
        let listing = handle_request_for_test(
            &s,
            "imap_get_emails",
            json!({"account":support::account_json(&m,port),"mailbox":"INBOX","page":1,"limit":50}),
        )
        .await
        .result
        .unwrap();
        let uids: Vec<u32> = listing["emails"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["uid"].as_u64().unwrap() as u32)
            .collect();
        let config = support::config(&m, port);
        let account = s.jmap.get(&config).await.unwrap();
        let ids = account
            .uid_to_id(&s, "acct1", "INBOX", &uids, false)
            .await
            .unwrap()
            .into_iter()
            .filter_map(|(u, id)| id.map(|id| (u, id)))
            .collect();
        let proof = mailvault_core::bulk_worker::Identity::Jmap {
            mailbox_id: "mb-inbox".into(),
            ids,
        };
        let (original, owner) = admitted(&s, "acct1");
        let (p, deleted) = delete_with_config(
            &s,
            "acct1".into(),
            config,
            "INBOX".into(),
            uids,
            true,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await
        .unwrap();
        assert_eq!((p.completed, p.errors), (2, 0));
        assert_eq!(deleted.len(), 2);
        m.read(|state| {
            assert_eq!(
                state.email("acc1", "e1").unwrap().mailbox_ids,
                std::collections::BTreeSet::from(["mb-work".into()])
            );
            assert!(state.email("acc1", "e2").is_none());
        });
        assert!(trap.accept().is_err());
    }
    #[tokio::test]
    async fn bulk_bound_jmap_absent_ledger_uid_is_not_deletion_authority() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (_v, s) = st(true);
        let config = support::config(&m, port);
        let proof = mailvault_core::bulk_worker::Identity::Jmap {
            mailbox_id: "mb-inbox".into(),
            ids: std::collections::HashMap::new(),
        };
        let (original, owner) = admitted(&s, "acct1");
        let result = delete_with_config(
            &s,
            "acct1".into(),
            config,
            "INBOX".into(),
            vec![10001],
            false,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await;
        assert!(matches!(result,Err(ref error) if error=="errors.bulkIdentityChanged"));
        assert_eq!(support::emails_in(&m, "mb-inbox").len(), 2);
        assert!(trap.accept().is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bulk_bound_delete_checks_original_message_on_the_effect_connection() {
        use mailvault_core::bulk_worker::Identity;
        let (_v, s) = st(true);
        let server =
            mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox_with(&[7])));
        let proof = Identity::Imap {
            validity: 1,
            message_ids: std::collections::HashMap::from([(
                7,
                "another-message@example.test".into(),
            )]),
        };
        let (original, owner) = admitted(&s, "acc");
        let (p, deleted) = delete_with_outcomes(
            &s,
            "acc".into(),
            account_json_for(&server),
            "INBOX".into(),
            vec![7],
            false,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(&proof),
            original, owner,
        )
        .await
        .unwrap();
        assert_eq!((p.completed, p.errors), (0, 1));
        assert!(deleted.is_empty());
        assert!(server
            .commands()
            .iter()
            .all(|c| !c.contains("UID STORE") && !c.contains("EXPUNGE")));
    }
    #[tokio::test]
    async fn bulk_bound_graph_archive_retains_existing_provider_support() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7":"gid-7"}));
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(200, GRAPH_MIME.into())]);
        let config = serde_json::from_str(&graph_account_json()).unwrap();
        let identity = mailvault_core::bulk_worker::Identity::Graph {
            ids: std::collections::HashMap::from([(7, "gid-7".into())]),
        };
        let (progress,_) = mailvault_core::archive::run_config(
            archive_ctx(&s, v.path().into()),
            "acc".into(),
            config,
            "INBOX".into(),
            vec![7],
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            true,
            identity,
        )
        .await
        .unwrap();
        assert_eq!((progress.completed, progress.errors), (1, 0));
        assert_eq!(vault_names(v.path(), "acc", "INBOX").len(), 1);
        assert_eq!(crate::handlers::graph::test_graph_requests().len(), 1);
    }
    #[tokio::test]
    async fn bulk_bound_graph_ledger_rebinding_refuses_before_fetch_or_write() {
        let (v, s) = st(true);
        seed_ledger(v.path(), "acc", "INBOX", json!({"7":"replacement-id"}));
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![]);
        let config = serde_json::from_str(&graph_account_json()).unwrap();
        let identity = mailvault_core::bulk_worker::Identity::Graph {
            ids: std::collections::HashMap::from([(7, "original-id".into())]),
        };
        let (progress,_) = mailvault_core::archive::run_config(
            archive_ctx(&s, v.path().into()),
            "acc".into(),
            config,
            "INBOX".into(),
            vec![7],
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            true,
            identity,
        )
        .await
        .unwrap();
        assert_eq!((progress.completed, progress.errors), (0, 1));
        assert!(vault_names(v.path(), "acc", "INBOX").is_empty());
        assert!(crate::handlers::graph::test_graph_requests().is_empty());
    }
}
