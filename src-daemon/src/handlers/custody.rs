//! Custody RPCs (Task 2.9a): the four commands `src-tauri/src/custody.rs` had
//! (`local_index_read/append/remove`, `custody_status`), plus the three
//! vault writers that could not move before custody did
//! (`maildir_delete_many`, `maildir_repair_generation`, `maildir_purge_orphans`
//! see inventory-maildir §1 rows 13, 19, 21). The Task 2.9b bridge method
//! `custody_entries_for_account` lived here too until Task 3.7 moved
//! insights into the daemon and left it with no caller at all.
//!
//! `local_index_read/append/remove` are gated only by the custody store's own
//! open/closed state (`crate::custody::with_conn`'s `custody store
//! unavailable: <reason>`, unchanged from the app version) — they touch no
//! vault file, so `common::vault_root` does not apply to them.
//! `custody_status` is fully ungated: it must answer even while the vault is
//! unreachable, same as `search_index_status`.
//!
//! `maildir_delete_many`/`repair_generation`/`purge_orphans` touch BOTH a
//! vault file and custody. `maildir_delete_many` takes the two sequentially
//! (file half under `common::with_vault_write`, then the custody prune on its
//! own). `maildir_repair_generation` DOES nest — its `local_uids`/`remap`
//! calls run inside the `with_vault_write` closure, because the repair has to
//! read what is composed-here and rewrite those rows against the same vault
//! state it just renamed files in. That nesting order (vault gate outer,
//! custody inner) is the same one `handlers::vault_flags`'s `apply_everywhere`
//! uses, and no route anywhere takes custody first and the vault gate second,
//! which is what would deadlock (2.9a review M2).
//! `maildir_purge_orphans` can be a whole-vault walk when `accountId` is
//! omitted, so — like Task 2.8's `maildir_clear_cache` — it re-checks the
//! gate once per mailbox directory rather than once for the whole call.
use crate::custody as daemon_custody;
use crate::handlers::common::{blocking, done, opt_str_arg, str_arg, u32_arg, vault_root, with_mailbox_write, with_vault_write};
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use crate::account_lifecycle::{AccountStamp, LifecycleError, LocalCommitPermit, OperationPermit};
use mailvault_core::custody::{cache, entries};
use mailvault_core::filename_safety::fs_safe;
use mailvault_core::{import_rehome, maildir, message_store, vault_files};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
use tracing::{debug, info, warn};
#[cfg(test)]
static P2_GATES: crate::test_gates::Gates<(std::path::PathBuf, &'static str)> = crate::test_gates::Gates::new();
#[cfg(test)]
fn p2_pause(path: &std::path::Path, method: &'static str) {
    P2_GATES.pause(&(path.to_path_buf(), method));
}

macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

fn commit(state: &DaemonState, stamp: &Result<AccountStamp, LifecycleError>) -> Result<LocalCommitPermit, String> {
    let stamp = stamp.as_ref().map_err(|_| "errors.keychainBusy".to_owned())?;
    state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())
}

fn rebind_uids_effect(
    state: &Arc<DaemonState>,
    stamp: &Result<AccountStamp, LifecycleError>,
    account_id: &str,
    mailbox: &str,
    pairs: &[(u32, u32)],
    owner: Option<OperationPermit>,
) -> Result<Value, String> {
    let _owner = owner;
    let _permit = commit(state, stamp)?;
    let rebound = with_mailbox_write(state, account_id, mailbox, |root| {
        let rebound = message_store::rebind_uids(root, account_id, mailbox, pairs);
        if !rebound.is_empty() {
            state.vault_registry.invalidate(account_id, mailbox);
            if let Err(e) = daemon_custody::with_conn(state, |c| entries::remap(c, account_id, mailbox, &rebound, &[])) {
                warn!("vault_rebind_uids: custody remap failed: {}", e);
            }
        }
        Ok(rebound)
    })?;
    Ok(serde_json::json!({ "rebound": rebound }))
}

pub(crate) async fn rebind_uids_owned(
    state: &Arc<DaemonState>,
    original: AccountStamp,
    mailbox: String,
    pairs: Vec<(u32, u32)>,
    owner: OperationPermit,
) -> Result<Value, String> {
    let account_id = original.id().to_owned();
    let state = Arc::clone(state);
    blocking(move || rebind_uids_effect(&state, &Ok(original), &account_id, &mailbox, &pairs, Some(owner)))
        .await.and_then(|r| r)
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "local_index_read" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let text = daemon_custody::with_conn(&state, |c| entries::read(c, &account_id, &mailbox))?;
                    Ok(text.map(Value::String).unwrap_or(Value::Null))
                })
                .await
                .and_then(|r| r),
            )
        }
        // `entriesJson` is parsed BEFORE the blocking task, same as the app
        // command: a bad payload answers `Failed to parse entries: ...`
        // without ever touching the custody connection.
        "local_index_append" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let entries_json = req!(str_arg(&id, params, "entriesJson"));
            let new_entries: Vec<Value> = match serde_json::from_str(&entries_json) {
                Ok(v) => v,
                Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, format!("Failed to parse entries: {}", e))),
            };
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    #[cfg(test)] p2_pause(&state.app_dir, "local_index_append");
                    let _permit = commit(&state, &stamp)?;
                    daemon_custody::with_conn(&state, |c| {
                        let (_, skipped) = entries::upsert(c, &account_id, &mailbox, &new_entries)?;
                        if skipped > 0 {
                            warn!("local_index_append {account_id}/{mailbox}: {skipped} entries without a uid skipped");
                        }
                        Ok(Value::Null)
                    })
                })
                .await
                .and_then(|r| r),
            )
        }
        "local_index_remove" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let _permit = commit(&state, &stamp)?;
                    daemon_custody::with_conn(&state, |c| entries::remove(c, &account_id, &mailbox, &[uid]).map(|_| Value::Null))
                })
                .await
                .and_then(|r| r),
            )
        }
        // Ungated, like `search_index_status`: it must answer with
        // `available: false` while the vault is unreachable or mid-move, not
        // refuse to answer at all.
        "custody_status" => {
            let state = Arc::clone(state);
            done(id, blocking(move || Ok(daemon_custody::status_json(&state))).await.and_then(|r| r))
        }
        "maildir_delete_many" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = req!(crate::handlers::common::vec_arg::<u32>(&id, params, "uids"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let _permit = commit(&state, &stamp)?;
                    let uid_set: HashSet<u32> = uids.into_iter().collect();
                    // The registry drops the removed uids, and its change hook
                    // nudges the index when anything went.
                    let (removed, kept) = with_mailbox_write(&state, &account_id, &mailbox, |root| {
                        Ok(vault_files::delete_maildir_files(&state.vault_registry, root, &account_id, &mailbox, &uid_set))
                    })?;
                    // Every requested uid is pruned from custody, not only the
                    // ones a file existed for (inventory-maildir row 13), less
                    // the ones the vault still holds.
                    let all_uids: Vec<u32> = uid_set.difference(&kept).copied().collect();
                    if let Err(e) = daemon_custody::with_conn(&state, |c| entries::remove(c, &account_id, &mailbox, &all_uids)) {
                        warn!("maildir_delete_many: custody prune failed: {}", e);
                    }
                    info!("maildir_delete_many: removed {} files from {}/{}", removed, account_id, mailbox);
                    if !kept.is_empty() {
                        return Err(format!("Failed to delete .eml file: {} of {}", kept.len(), uid_set.len()));
                    }
                    Ok(serde_json::json!({ "removed": removed }))
                })
                .await
                .and_then(|r| r),
            )
        }
        // An undone delete comes back out of Trash under a NEW uid: its vault
        // copy and custody entry are re-filed under it (`maildir::rebind_uids`,
        // `entries::remap`). Same locks and invalidation as the generation
        // repair below, which re-keys files the same way.
        "vault_rebind_uids" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let pairs = req!(crate::handlers::common::vec_arg::<(u32, u32)>(&id, params, "pairs"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    rebind_uids_effect(&state, &stamp, &account_id, &mailbox, &pairs, None)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_repair_generation" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let report = repair_generation_for(&state, &stamp, &mailbox)?;
                    serde_json::to_value(report).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        // A whole-account (or whole-vault, `accountId` omitted) walk: gated
        // once per mailbox directory, never once for the whole call — same
        // reasoning as Task 2.8's `maildir_clear_cache`. A vault-unavailable
        // error stops the walk immediately (nothing after a move started is
        // safe to touch); a plain filesystem error for one mailbox is warned
        // and the walk continues, same as the app command's original
        // per-directory `match`.
        "maildir_purge_orphans" => {
            let account_id = opt_str_arg(params, "accountId");
            let stamp = account_id.as_ref().map(|aid| state.account_lifecycle.capture(aid));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let base = crate::handlers::common::vault_root(&state)?.join("Maildir");
                    let mut removed = 0u64;
                    for mailbox_dir in vault_files::orphan_mailbox_dirs(&base, account_id.as_deref()) {
                        let _permit: Box<dyn std::any::Any> = if let Some(ref stamp) = stamp {
                            Box::new(commit(&state, stamp)?)
                        } else {
                            Box::new(state.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?)
                        };
                        // Only `orphaned/` is touched, never `cur/`: nothing the
                        // vault registry holds changes, so it is not told.
                        match with_vault_write(&state, |_| maildir::purge_orphans(&mailbox_dir)) {
                            Ok(n) => removed += n,
                            Err(e) if e.starts_with("E_VAULT_UNAVAILABLE:") => return Err(e),
                            Err(e) => warn!("maildir_purge_orphans: {}", e),
                        }
                    }
                    info!("maildir_purge_orphans: removed {} files", removed);
                    Ok(serde_json::json!(removed))
                })
                .await
                .and_then(|r| r),
            )
        }
        _ => return None,
    })
}

/// Drops the body-cache copies (not archived, not a draft, not composed or
/// imported here) of messages a fully listed folder no longer holds: a delete
/// to Trash, a move or a delete in another client, a Gmail archive. A sync
/// only drops a vanished uid's header row, so its cached file outlived it and
/// search listed it as "Server only" under a uid the server no longer had.
/// Archived copies are the vault and are never touched. Only when the header
/// cache lists every message the folder holds, under the generation the files
/// were written in, so "not listed" means "not on the server in this folder";
/// a uid past the newest listed one may be an arrival whose row is not in yet.
pub(crate) fn drop_stale_cache_copies(state: &Arc<DaemonState>, stamp: &AccountStamp, mailbox: &str) -> Result<usize, String> {
    let account_id = stamp.id();
    let _permit = commit(state, &Ok(stamp.clone()))?;
    // Read with no mailbox lock: a big folder's uids and files take seconds on
    // a slow drive, and opening the folder waits on that lock. Each chunk is
    // checked again under it before a file goes.
    let root = vault_root(state)?;
    let (validity, total) = daemon_custody::with_conn(state, |c| cache::sync_meta(c, account_id, mailbox))?;
    let (Some(validity), Some(total)) = (validity, total) else { return Ok(0) };
    let held = daemon_custody::cached_uid_set(state, account_id, mailbox)?;
    if (held.len() as u64) < total
        || maildir::read_generation(&message_store::mailbox_dir(&root, account_id, mailbox)) != Some(validity) {
        return Ok(0);
    }
    let Some(newest) = held.iter().copied().max() else { return Ok(0) };
    let (mut plain, mut kept) = (Vec::new(), HashSet::new());
    let Ok(listed) = message_store::list_maildir(&root, account_id, mailbox) else { return Ok(0) };
    for entry in listed {
        let uid = entry.uid;
        if held.contains(&uid) || uid >= newest { continue; }
        if entry.flags.iter().any(|f| f == "archived" || f == "draft") { kept.insert(uid); } else { plain.push((uid, entry.name)); }
    }
    plain.retain(|(uid, _)| !kept.contains(uid));
    #[cfg(test)] p2_pause(&state.app_dir, "drop_stale_listed");
    let mut removed = 0;
    for chunk in plain.chunks(STALE_CHUNK) {
        let Some(gone) = with_mailbox_write(state, account_id, mailbox, |root| drop_stale_chunk(state, root, account_id, mailbox, validity, chunk))? else { break };
        removed += gone;
    }
    Ok(removed)
}

/// Files `drop_stale_cache_copies` removes per hold of the mailbox lock.
const STALE_CHUNK: usize = 100;

/// One chunk of `drop_stale_cache_copies`, under the mailbox lock. A file goes
/// only under the name it was listed by (a flag change, archiving included,
/// renames it), its uid still has no header row and custody still holds no
/// local copy of it. `None`: the folder's generation changed, stop.
fn drop_stale_chunk(state: &Arc<DaemonState>, root: &std::path::Path, account_id: &str, mailbox: &str, validity: u32, chunk: &[(u32, String)]) -> Result<Option<usize>, String> {
    if maildir::read_generation(&message_store::mailbox_dir(root, account_id, mailbox)) != Some(validity) {
        return Ok(None);
    }
    let uids: Vec<u32> = chunk.iter().map(|(uid, _)| *uid).collect();
    let stale: HashSet<u32> = daemon_custody::with_conn(state, |c| {
        if cache::sync_meta(c, account_id, mailbox)?.0 != Some(validity) {
            return Ok(HashSet::new());
        }
        let listed: HashSet<u32> = cache::listed_before(c, account_id, mailbox, &uids, i64::MAX)?.into_iter().collect();
        let mut stale = HashSet::new();
        for (uid, _) in chunk {
            if listed.contains(uid) { continue; }
            let entry = entries::get(c, account_id, mailbox, *uid)?;
            let source = entry.as_ref().and_then(|e| e.get("source")).and_then(Value::as_str);
            if source.is_none_or(|source| source == "server") { stale.insert(*uid); }
        }
        Ok(stale)
    })?;
    if stale.is_empty() { return Ok(Some(0)); }
    let files: Vec<(u32, String)> = chunk.iter().filter(|(uid, _)| stale.contains(uid)).cloned().collect();
    // Only the uids whose files went lose their custody entry.
    let gone = vault_files::delete_listed_files(&state.vault_registry, root, account_id, mailbox, &files);
    if gone.is_empty() { return Ok(Some(0)); }
    if let Err(e) = daemon_custody::with_conn(state, |c| entries::remove(c, account_id, mailbox, &gone)) {
        warn!("drop_stale_cache_copies: custody prune failed: {}", e);
    }
    Ok(Some(gone.len()))
}

/// Re-keys the mailbox's vault files onto the server's current UIDVALIDITY
/// when the stored generation disagrees (`message_store::repair_generation`), and
/// remaps custody to match. Runs under the registry's per-mailbox lock (so a
/// verify never lists the folder mid-repair) and the vault gate. The caller
/// must not hold either, and must call any verifying registry read after
/// this returns, never inside it. A repair that moved anything, or hit any
/// error (a failed second-phase rename leaves a file under its temp name),
/// invalidates the mailbox, so the next read relists it.
pub(crate) fn repair_generation_for(state: &Arc<DaemonState>, stamp: &AccountStamp, mailbox: &str) -> Result<maildir::GenerationRepair, String> {
    let account_id = stamp.id();
    // The headers are read before the mailbox lock (opening the folder waits
    // on it), and the folder's stamp is checked again under it before any
    // file is renamed.
    let seen = daemon_custody::folder_stamp(state, account_id, mailbox).unwrap_or_default();
    let ((cached_uv, cached_total), _) = seen;
    let Some(uid_validity) = cached_uv else {
        return Ok(maildir::GenerationRepair::default());
    };
    if maildir::read_generation(&message_store::mailbox_dir(&vault_root(state)?, account_id, mailbox)) == Some(uid_validity) {
        return Ok(maildir::GenerationRepair { generation: uid_validity, ..Default::default() });
    }
    let Some(headers) = daemon_custody::read_headers_unchanged(state, account_id, mailbox).unwrap_or_default() else {
        debug!("maildir_repair_generation: {}/{}: the folder changed while it was read, waiting", account_id, mailbox);
        return Ok(maildir::GenerationRepair::default());
    };
    let (id_to_uid, cached) = cache::message_id_map_of(&headers);
    #[cfg(test)] p2_pause(&state.app_dir, "repair_generation_read");
    let total = cached_total.unwrap_or(0);
    if total == 0 || cached < total {
        debug!(
            "maildir_repair_generation: {}/{}: cache covers {}/{}, waiting for a fuller sync",
            account_id, mailbox, cached, total,
        );
        return Ok(maildir::GenerationRepair::default());
    }
    with_mailbox_write(state, account_id, mailbox, |root| -> Result<maildir::GenerationRepair, String> {
        let mailbox_dir = message_store::mailbox_dir(root, account_id, mailbox);
        if maildir::read_generation(&mailbox_dir) == Some(uid_validity) {
            return Ok(maildir::GenerationRepair { generation: uid_validity, ..Default::default() });
        }
        if daemon_custody::folder_stamp(state, account_id, mailbox).ok() != Some(seen) {
            info!("maildir_repair_generation: {}/{}: the folder changed since it was read, waiting", account_id, mailbox);
            return Ok(maildir::GenerationRepair::default());
        }
        let protected = match daemon_custody::with_conn(state, |c| entries::local_uids(c, account_id, mailbox)) {
            Ok(uids) => uids,
            Err(e) => {
                warn!("maildir_repair_generation: {}/{} skipped, {}", account_id, mailbox, e);
                return Ok(maildir::GenerationRepair::default());
            }
        };
        #[cfg(test)] p2_pause(&state.app_dir, "maildir_repair_generation");
        let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
        Ok(rekey(state, account_id, mailbox, root, uid_validity, &id_to_uid, &protected))
    })
}

/// The server numbered the folder anew and a backup saw it first
/// (`BackupRunContext::follow_numbering`). Header rows of the old numbering go
/// before anything is renamed: by them, the next read of the folder would file
/// the copies back.
pub(crate) fn follow_numbering(state: &Arc<DaemonState>, stamp: &AccountStamp, mailbox: &str, new: &mailvault_core::backup::Renumbered) -> Result<(), String> {
    let account_id = stamp.id();
    let cached = daemon_custody::with_conn(state, |c| cache::sync_meta(c, account_id, mailbox))?.0;
    if cached.is_some_and(|cached| cached != new.now) {
        let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
        daemon_custody::with_conn(state, |c| cache::clear_headers(c, Some(account_id), Some(mailbox)))?;
        crate::classification::forget_mailbox(&state.app_dir, account_id, mailbox);
    }
    with_mailbox_write(state, account_id, mailbox, |root| {
        let mailbox_dir = message_store::mailbox_dir(root, account_id, mailbox);
        if maildir::read_generation(&mailbox_dir).is_none() {
            maildir::write_generation(&mailbox_dir, new.was)?;
        }
        let protected = daemon_custody::with_conn(state, |c| entries::local_uids(c, account_id, mailbox))?;
        let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
        let report = rekey(state, account_id, mailbox, root, new.now, &new.ids, &protected);
        if report.errors > 0 || maildir::read_generation(&mailbox_dir) != Some(new.now) {
            return Err("some files could not be renamed".to_string());
        }
        Ok(())
    })
}

/// `message_store::repair_generation`, the registry and custody with it. Under
/// the mailbox lock.
fn rekey(
    state: &Arc<DaemonState>,
    account_id: &str,
    mailbox: &str,
    root: &std::path::Path,
    uid_validity: u32,
    id_to_uid: &std::collections::HashMap<String, u32>,
    protected: &HashSet<u32>,
) -> maildir::GenerationRepair {
    let mailbox_dir = message_store::mailbox_dir(root, account_id, mailbox);
    let report = message_store::repair_generation(&mailbox_dir, uid_validity, id_to_uid, protected);
    // A JMAP vault's folder holding Maildir files after a repair that
    // turned its records back into files: Settings offers to convert them
    // again (`message_store::LEFTOVER_KEY`). Not after a demotion a damaged
    // record stopped (`demoted` stays 0): that repair runs again on every
    // load, and would offer the folder again each time.
    if report.demoted > 0
        && message_store::vault_format(root) == message_store::Format::Jmap
        && message_store::uids_in_format_at(&mailbox_dir, message_store::Format::Maildir).is_ok_and(|left| !left.is_empty())
    {
        if let Err(e) = message_store::set_leftover(root, true) {
            warn!("maildir_repair_generation: {}/{}: the leftover hint was not written: {}", account_id, mailbox, e);
        }
    }
    // Files were renamed or set aside wholesale, or a rename failed
    // part way: the next read relists the folder. The change hook
    // nudges the index.
    if !report.rebound.is_empty() || !report.orphaned.is_empty() || !report.recovered.is_empty() || report.errors > 0 || report.demoted > 0 {
        state.vault_registry.invalidate(account_id, mailbox);
    }
    if !report.rebound.is_empty() || !report.orphaned.is_empty() {
        if let Err(e) = daemon_custody::with_conn(state, |c| entries::remap(c, account_id, mailbox, &report.rebound, &report.orphaned)) {
            warn!("maildir_repair_generation: custody remap failed: {}", e);
        }
    }
    report
}

/// Renames a pass carries out per hold of the mailbox lock: a read of the
/// folder waits at most one chunk.
const REHOME_CHUNK: usize = 1000;

#[cfg(test)]
struct RehomePause { entered: std::sync::mpsc::Sender<()>, release: std::sync::mpsc::Receiver<()> }
#[cfg(test)]
fn rehome_pauses() -> &'static std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, RehomePause>> {
    static ARMED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, RehomePause>>> = std::sync::OnceLock::new();
    ARMED.get_or_init(Default::default)
}
#[cfg(test)]
static REHOME_DONE_REGISTRY: crate::test_gates::Gates<std::path::PathBuf, std::sync::mpsc::Sender<()>> = crate::test_gates::Gates::new();
#[cfg(test)]
fn rehome_stamp_pause(state: &Arc<DaemonState>) {
    let gate = rehome_pauses().lock().unwrap().remove(&state.app_dir);
    if let Some(gate) = gate {
        let _ = gate.entered.send(());
        let _ = gate.release.recv();
    }
}

/// A folder's pass in flight, one at a time per folder whoever starts it; it
/// leaves the in-flight set however the pass ends, a panic included.
struct Running(Arc<DaemonState>, (String, String));

impl Running {
    /// `None` while another pass runs for the folder.
    fn claim(state: &Arc<DaemonState>, account_id: &str, mailbox: &str) -> Option<Self> {
        let key = (account_id.to_string(), mailbox.to_string());
        let claimed = state.import_rehome_running.lock().unwrap_or_else(|p| p.into_inner()).insert(key.clone());
        claimed.then(|| Running(Arc::clone(state), key))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.0.import_rehome_running.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.1);
    }
}

/// The folder's pass on a thread of its own at background QoS, never waited
/// for: a folder open must not stand behind a pass's header reads. A stamped
/// folder's pass reads one cached uid and stops there unless the server has
/// listed uids above its stamp since (`import_rehome::plan_above`). One whose
/// pass is already running spawns nothing.
pub(crate) fn rehome_imports_soon(state: &Arc<DaemonState>, account_id: &str, mailbox: &str) {
    let Ok(stamp) = state.account_lifecycle.capture(account_id) else { return };
    let Ok(root) = vault_root(state) else { return };
    let Some(mailbox_dir) = mailbox_dir(&root, account_id, mailbox) else { return };
    let Ok(owner) = state.account_lifecycle.try_operation(std::slice::from_ref(&stamp)) else { return };
    let Some(running) = Running::claim(state, account_id, mailbox) else { return };
    let spawned = std::thread::Builder::new().name("import-rehome".into()).spawn(move || {
        crate::mbox_upload_job::background_qos();
        #[cfg(test)]
        let done = REHOME_DONE_REGISTRY.take(&running.0.app_dir).map(crate::credentials::TestTaskDone);
        let _owner = owner;
        {
            let running = running;
            let (account_id, mailbox) = &running.1;
            if let Err(e) = rehome_pass(&running.0, &stamp, mailbox, true) {
                warn!("import rehome {account_id}/{mailbox}: {e}");
            }
        }
        drop(_owner);
        #[cfg(test)]
        drop(done);
    });
    if let Err(e) = spawned {
        warn!("import rehome {account_id}/{mailbox}: the pass did not start: {e}");
    }
}

fn mailbox_dir(root: &std::path::Path, account_id: &str, mailbox: &str) -> Option<std::path::PathBuf> {
    Some(message_store::mailbox_dir(root, account_id, mailbox))
}

/// The folder's pass (`import_rehome`), now, on the caller's thread: after an
/// upload, so the import copies of what it put on the server go aside. `None`
/// when nothing ran: another pass of the folder is running, the folder is a
/// vault-only one, or it is not ready (below).
pub(crate) fn rehome_imports_for(state: &Arc<DaemonState>, account_id: &str, mailbox: &str) -> Result<Option<import_rehome::Report>, String> {
    let stamp = state.account_lifecycle.capture(account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let owner = state.account_lifecycle.try_operation(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
    rehome_imports_for_owned(state, &stamp, &owner, mailbox)
}

pub(crate) fn rehome_imports_for_owned(state: &Arc<DaemonState>, original: &AccountStamp, _owner: &OperationPermit, mailbox: &str) -> Result<Option<import_rehome::Report>, String> {
    let Some(_running) = Running::claim(state, original.id(), mailbox) else { return Ok(None) };
    rehome_pass(state, original, mailbox, false)
}

/// Moves the folder's old mbox imports out of the server's uid range, and
/// sets aside import copies of mail the server now lists (`import_rehome`).
/// The stamp is written after a pass that saw the whole folder's headers and
/// hit no error, and holds the highest server uid it saw. A stamped folder's
/// server-range files are read again only above that uid, once the server
/// lists mail there: an old import at a uid the server had not given out
/// yet shadows the message it later gets. Its import copies are always
/// read (an upload can make new ones server mail at any time). A stamp an
/// earlier build wrote empty gets one more full pass. `open`: a folder open,
/// which stops at the stamp unless the server listed a uid above it.
///
/// A vault-only folder (its marker) is never touched: no server speaks for
/// it. Otherwise the generation repair runs first, as a folder read runs it;
/// the pass then waits, without a stamp, for what that repair waits for:
/// files keyed by the server's current UIDVALIDITY and a header cache that
/// covers the folder. The plan is made outside every lock; the ledger is
/// written in one hold of the mailbox lock and the renames follow a chunk
/// per hold. `None`: nothing ran.
fn rehome_pass(state: &Arc<DaemonState>, stamp: &AccountStamp, mailbox: &str, open: bool) -> Result<Option<import_rehome::Report>, String> {
    let account_id = stamp.id();
    let root = vault_root(state)?;
    let dir = mailbox_dir(&root, account_id, mailbox).ok_or("Maildir path has no parent")?;
    if let (Some(account_dir), Some(name)) = (dir.parent(), dir.file_name()) {
        if matches!(mailvault_core::local_folder::read_marker(account_dir, &name.to_string_lossy()), Ok(Some(_))) {
            return Ok(None);
        }
    }
    let before = import_rehome::read_stamp(&dir);
    if let (true, Some(Some(seen))) = (open, before) {
        let high = daemon_custody::with_conn(state, |c| cache::highest_uid(c, account_id, mailbox))?;
        if high.is_none_or(|high| high <= seen) {
            return Ok(None);
        }
    }
    repair_generation_for(state, stamp, mailbox)?;
    // A repair drops the stamp of the old numbers.
    let stamped = import_rehome::read_stamp(&dir);
    let (cached_uv, cached_total) = daemon_custody::with_conn(state, |c| cache::sync_meta(c, account_id, mailbox)).unwrap_or((None, None));
    let Some(uid_validity) = cached_uv else { return Ok(None) };
    if maildir::read_generation(&dir) != Some(uid_validity) {
        return Ok(None);
    }
    let cached = daemon_custody::with_conn(state, |c| cache::count(c, account_id, mailbox))? as u64;
    let total = cached_total.unwrap_or(0);
    if total == 0 || cached < total {
        return Ok(None);
    }
    // A folder that changed while it was read is left for the next open.
    let Some(rows) = daemon_custody::read_headers_unchanged(state, account_id, mailbox)? else { return Ok(None) };
    let protected = daemon_custody::with_conn(state, |c| entries::local_uids(c, account_id, mailbox))?;
    // The daemon holds no account list, and resolving the account's
    // credentials could raise the keychain prompt on a folder open: a Graph
    // folder is told by its header rows, the three marks
    // `insights::is_graph_header` reads.
    let is_graph = rows.iter().any(|r| {
        ["source", "provider"].iter().any(|k| r.get(*k).and_then(Value::as_str) == Some("graph"))
            || r.get("_graphId").and_then(Value::as_str).is_some_and(|id| !id.trim().is_empty())
    });
    let view = import_rehome::ServerView::from_headers(&rows);
    let high = rows
        .iter()
        .filter_map(|r| r.get("uid").and_then(Value::as_u64).and_then(|u| u32::try_from(u).ok()))
        .filter(|u| !message_store::is_import_uid(*u))
        .max()
        .unwrap_or(0);
    let current = matches!(stamped, Some(Some(seen)) if high <= seen);
    let plan = match stamped {
        Some(Some(seen)) if high <= seen => import_rehome::plan_import_twins(&dir, &view, is_graph, &protected),
        Some(Some(seen)) => import_rehome::plan_above(&dir, &view, is_graph, &protected, seen),
        _ => import_rehome::plan(&dir, &view, is_graph, &protected),
    };
    if current && plan.set_aside.is_empty() {
        return Ok(None);
    }
    if plan.suspicious {
        warn!(
            "import rehome {}/{}: left alone, none of {} archived files at server uids matched the server's Message-IDs",
            account_id, mailbox, plan.compared,
        );
        return Ok(None);
    }
    let (steps, skipped) = with_mailbox_write(state, account_id, mailbox, |root| {
        import_rehome::record(&mailbox_dir(root, account_id, mailbox).ok_or("Maildir path has no parent")?, &plan)
    })?;
    let mut report = import_rehome::Report { skipped, ..Default::default() };
    for chunk in steps.chunks(REHOME_CHUNK) {
        let part = with_mailbox_write(state, account_id, mailbox, |root| {
            let dir = mailbox_dir(root, account_id, mailbox).ok_or("Maildir path has no parent")?;
            let part = import_rehome::carry_out(&dir, chunk);
            let touched: Vec<u32> = part.moved.iter().map(|(from, _)| *from).chain(part.set_aside.iter().copied()).collect();
            if !touched.is_empty() || part.errors > 0 {
                state.vault_registry.invalidate(account_id, mailbox);
            }
            // The entry of a local copy goes with its file.
            let local = |uid: &u32| message_store::is_import_uid(*uid);
            let moved: Vec<(u32, u32)> = part.moved.iter().filter(|(from, _)| local(from)).copied().collect();
            let aside: Vec<u32> = part.set_aside.iter().filter(|uid| local(uid)).copied().collect();
            if !moved.is_empty() || !aside.is_empty() {
                if let Err(e) = daemon_custody::with_conn(state, |c| entries::remap(c, account_id, mailbox, &moved, &aside)) {
                    warn!("import rehome {account_id}/{mailbox}: custody remap failed: {e}");
                }
            }
            // An attachment saved from the import under U would open for the
            // server's own message U.
            if !touched.is_empty() {
                let prefixes: Vec<String> =
                    touched.iter().map(|u| format!("{}_{}_{}_", fs_safe(account_id), fs_safe(mailbox), u)).collect();
                for entry in std::fs::read_dir(root.join("attachment_cache")).into_iter().flatten().flatten() {
                    if prefixes.iter().any(|p| entry.file_name().to_string_lossy().starts_with(p.as_str())) {
                        let _ = vault_files::remove_cache_entry(&entry.path());
                    }
                }
            }
            Ok(part)
        })?;
        report.absorb(part);
    }
    if !current && report.errors == 0 && report.skipped == 0 {
        #[cfg(test)]
        rehome_stamp_pause(state);
        with_mailbox_write(state, account_id, mailbox, |root| {
            let dir = mailbox_dir(root, account_id, mailbox).ok_or("Maildir path has no parent")?;
            std::fs::write(dir.join(import_rehome::DONE_FILE), high.to_string()).map_err(|e| format!("Failed to write {}: {}", import_rehome::DONE_FILE, e))
        })?;
    }
    if !report.moved.is_empty() || !report.set_aside.is_empty() {
        crate::search_index::sweep_soon(&state.search_index);
    }
    info!(
        "import rehome {}/{}: {} compared, {} moved, {} set aside, {} skipped, {} errors",
        account_id, mailbox, plan.compared, report.moved.len(), report.set_aside.len(), report.skipped, report.errors,
    );
    Ok(Some(report))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn st(mail_dir_ok: bool) -> (tempfile::TempDir, Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap().keep();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir, mail_dir_ok);
        fs::write(s.app_dir.join("accounts.json"), r#"[{"id":"acc"},{"id":"a"},{"id":"b"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (vault, s)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_local_index_and_generation_repair_are_finite_owned_writes() {
        let (vault, state) = st(true);
        fs::write(state.app_dir.join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap());
        let _ = daemon_custody::open_into(&state);
        let cur = vault_files::cur_path(vault.path(), "a", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{}.eml", maildir::INFO_PREFIX)), b"From: a@b.test\r\nMessage-ID: <m@x.test>\r\n\r\nbody").unwrap();
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let headers = json!({"uidValidity":2,"totalEmails":1,"emails":[{"uid":5,"messageId":"<m@x.test>"}]});
        daemon_custody::with_conn(&state, |conn| cache::save_headers(conn, "a", "INBOX", &headers.to_string())).unwrap();
        let methods = ["local_index_append", "maildir_repair_generation"];
        let mut gates = Vec::new();
        for method in methods {
            let (entered_rx, release_tx) = P2_GATES.hold((state.app_dir.clone(), method));
            gates.push((entered_rx, release_tx));
        }
        let mut old = Vec::new();
        for method in methods {
            let held = Arc::clone(&state);
            old.push(tokio::spawn(async move {
                call(&held, method, json!({"accountId":"a","mailbox":"INBOX","entriesJson":"[{\"uid\":7,\"flags\":[\"draft\"]}]"})).await
            }));
        }
        for (entered, _) in &gates {
            entered.recv_timeout(std::time::Duration::from_secs(5)).expect("real local index/repair child reached write seam");
        }
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        fs::remove_dir_all(vault.path().join("Maildir").join("a")).unwrap();
        claim.finish_retired().unwrap();
        for (_, release) in gates { release.send(()).unwrap(); }
        let mut outcomes = Vec::new();
        for task in old { outcomes.push(task.await.unwrap()); }
        let a_index = daemon_custody::with_conn(&state, |conn| entries::read(conn, "a", "INBOX")).unwrap();
        let a_generation = message_store::mailbox_dir(vault.path(), "a", "INBOX").join(maildir::GENERATION_FILE);
        let b = call(&state, "local_index_append", json!({"accountId":"b","mailbox":"INBOX","entriesJson":"[{\"uid\":9}]"})).await;
        let b_index = daemon_custody::with_conn(&state, |conn| entries::read(conn, "b", "INBOX")).unwrap();
        assert!(a_index.is_none() && !a_generation.exists(), "old local index/repair recreated retired A SQL/generation; SQL={}, generation={}, outcomes={outcomes:?}, B={b:?}", a_index.is_some(), a_generation.exists());
        assert!(b.result.is_some() && b_index.is_some(), "independent B local index write works");
    }

    #[tokio::test]
    async fn local_index_read_append_remove_round_trip() {
        let (_v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        assert_eq!(call(&s, "local_index_read", json!({"accountId": "acc", "mailbox": "INBOX"})).await.result, Some(Value::Null));

        let entries_json = serde_json::to_string(&[json!({"uid": 7, "flags": ["draft"]})]).unwrap();
        let r = call(&s, "local_index_append", json!({"accountId": "acc", "mailbox": "INBOX", "entriesJson": entries_json})).await;
        assert_eq!(r.result, Some(Value::Null));

        let r = call(&s, "local_index_read", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        let text = r.result.unwrap();
        let parsed: Vec<Value> = serde_json::from_str(text.as_str().unwrap()).unwrap();
        assert_eq!(parsed[0]["uid"], 7);

        let r = call(&s, "local_index_remove", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        assert_eq!(r.result, Some(Value::Null));
        assert_eq!(call(&s, "local_index_read", json!({"accountId": "acc", "mailbox": "INBOX"})).await.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn local_index_append_a_bad_json_string_is_a_parse_error_before_touching_custody() {
        let (_v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let r = call(&s, "local_index_append", json!({"accountId": "acc", "mailbox": "INBOX", "entriesJson": "not json"})).await;
        let err = r.error.unwrap();
        assert!(err.message.starts_with("Failed to parse entries:"), "{}", err.message);
    }

    #[tokio::test]
    async fn local_index_read_while_closed_answers_the_verbatim_custody_error() {
        let (_v, s) = st(true);
        daemon_custody::close(&s); // as a vault move does, mid-run
        let r = call(&s, "local_index_read", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        assert_eq!(r.error.unwrap().message, "custody store unavailable: closed");
    }

    #[tokio::test]
    async fn custody_status_reports_available_then_closed_and_never_refuses() {
        let (_v, s) = st(false); // mail_dir_ok = false: custody_status must still answer
        let r = call(&s, "custody_status", json!({})).await.result.unwrap();
        assert_eq!(r, json!({"available": false, "error": null, "path": null}));

        let (v2, s2) = st(true);
        let _ = daemon_custody::open_into(&s2);
        let r = call(&s2, "custody_status", json!({})).await.result.unwrap();
        assert_eq!(r["available"], true);
        assert_eq!(r["path"], mailvault_core::custody::db::db_path(v2.path()).display().to_string());
    }

    fn seed_file(root: &std::path::Path, account: &str, mailbox: &str, uid: u32) {
        let cur = vault_files::cur_path(root, account, mailbox);
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(vault_files::build_maildir_filename(uid, &[])), b"body").unwrap();
    }

    /// A cached copy outlives its message's server copy only until the folder
    /// is fully listed again: then it goes, and nothing else does.
    #[tokio::test]
    async fn stale_cache_copies_go_once_the_folder_is_fully_listed() {
        for (total, generation, expect) in [(2u64, 1u32, vec![2u32, 4, 5, 6, 9]), (3, 1, vec![1, 2, 3, 4, 5, 6, 9]), (2, 2, vec![1, 2, 3, 4, 5, 6, 9])] {
            let (v, s) = st(true);
            let _ = daemon_custody::open_into(&s);
            let headers = json!({"uidValidity":1,"totalEmails":total,"emails":[{"uid":2},{"uid":8}]});
            daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
            // 1, 3: cached copies the folder no longer lists; 2: listed;
            // 4: archived; 5: a draft; 6: sent from here; 9: past the newest
            // listed uid, an arrival whose row is not in yet.
            for uid in [1, 2, 3, 9] { seed_file(v.path(), "acc", "INBOX", uid); }
            let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
            fs::write(cur.join(vault_files::build_maildir_filename(4, &["archived".to_string()])), b"body").unwrap();
            fs::write(cur.join(vault_files::build_maildir_filename(5, &["draft".to_string()])), b"body").unwrap();
            seed_file(v.path(), "acc", "INBOX", 6);
            daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 6, "source": "local_sent"}), json!({"uid": 1, "source": "server"})])).unwrap();
            maildir::write_generation(cur.parent().unwrap(), generation).unwrap();
            let stamp = s.account_lifecycle.capture("acc").unwrap();
            let removed = drop_stale_cache_copies(&s, &stamp, "INBOX").unwrap();
            let mut left: Vec<u32> = s.vault_registry.files(v.path(), "acc", "INBOX").unwrap().into_iter().map(|(uid, _, _)| uid).collect();
            left.sort();
            assert_eq!(left, expect, "total={total} generation={generation}");
            assert_eq!(removed, 7 - expect.len(), "total={total} generation={generation}");
        }
    }

    /// A backup saw the new numbering before the app listed the folder: the next
    /// read of the folder must not file the copies back by the old header rows.
    #[test]
    fn copies_a_backup_filed_under_new_numbers_stay_there() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let headers = json!({"uidValidity":1,"totalEmails":2,"emails":[{"uid":1,"messageId":"<m1@x>"},{"uid":2,"messageId":"<m2@x>"}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        for uid in [1, 2] {
            fs::write(cur.join(vault_files::build_maildir_filename(uid, &[])), format!("Message-ID: <m{uid}@x>\r\n\r\nbody")).unwrap();
        }
        daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 1, "source": "server", "subject": "one"})])).unwrap();
        let stamp = s.account_lifecycle.capture("acc").unwrap();
        let new = mailvault_core::backup::Renumbered { was: 1, now: 2, ids: [("m1@x".to_string(), 7)].into() };

        follow_numbering(&s, &stamp, "INBOX", &new).unwrap();
        repair_generation_for(&s, &stamp, "INBOX").unwrap();

        let held: Vec<_> = fs::read_dir(&cur).unwrap().flatten().filter_map(|e| maildir::vault_filename_uid(&e.file_name().to_string_lossy())).collect();
        assert_eq!(held, [7]);
        assert_eq!(fs::read_dir(cur.parent().unwrap().join("orphaned")).unwrap().count(), 1, "2 left the server and is kept");
        let entry = daemon_custody::with_conn(&s, |c| entries::get(c, "acc", "INBOX", 7)).unwrap();
        assert_eq!(entry.unwrap()["subject"], "one");
    }

    /// The server numbered the folder anew and lists half of it: saved mail it
    /// lacks stays in the folder with its custody entry.
    #[test]
    fn saved_mail_missing_from_a_renumbered_folder_stays_in_it() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        for uid in [1, 2] {
            fs::write(cur.join(vault_files::build_maildir_filename(uid, &["archived".to_string()])), format!("Message-ID: <m{uid}@x>\r\n\r\nbody")).unwrap();
        }
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        fs::write(cur.parent().unwrap().join(import_rehome::DONE_FILE), b"2").unwrap();
        daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 2, "source": "server", "subject": "two"})])).unwrap();
        let list = |emails: Value| {
            let headers = json!({"uidValidity": 2, "totalEmails": emails.as_array().unwrap().len(), "emails": emails});
            daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        };
        let held = || s.vault_registry.uid_sets(v.path(), "acc", "INBOX").unwrap().1;

        list(json!([]));
        rehome_imports_for(&s, "acc", "INBOX").unwrap();
        assert_eq!(held(), [1, 2], "an empty list tells nothing");

        list(json!([{"uid": 1, "messageId": "<m1@x>"}]));
        rehome_imports_for(&s, "acc", "INBOX").unwrap();
        let local = maildir::IMPORT_UID_BASE;
        assert_eq!(held(), [1, local]);
        let entry = daemon_custody::with_conn(&s, |c| entries::get(c, "acc", "INBOX", local)).unwrap();
        assert_eq!(entry.unwrap()["subject"], "two");
    }

    #[test]
    fn saved_mail_the_server_lists_again_later_stays_saved() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        for uid in [1, 2] {
            fs::write(cur.join(vault_files::build_maildir_filename(uid, &["archived".to_string()])), format!("Message-ID: <m{uid}@x>\r\nSubject: s{uid}\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\n\r\nbody")).unwrap();
        }
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let list = |n: u32| {
            let emails: Vec<Value> = (1..=n).map(|u| json!({"uid": u, "messageId": format!("<m{u}@x>"), "subject": format!("s{u}"), "date": "2026-01-01T12:00:00Z"})).collect();
            let headers = json!({"uidValidity": 2, "totalEmails": n, "emails": emails});
            daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        };
        daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 2, "source": "server", "subject": "two"})])).unwrap();
        let held = || fs::read_dir(&cur).unwrap().flatten().map(|e| e.file_name()).collect::<Vec<_>>();
        list(1);
        rehome_imports_for(&s, "acc", "INBOX").unwrap();
        assert_eq!(held().len(), 2);
        list(2);
        rehome_imports_for(&s, "acc", "INBOX").unwrap();
        let held: HashSet<String> = held().into_iter().map(|name| name.to_string_lossy().into_owned()).collect();
        let saved = |uid| vault_files::build_maildir_filename(uid, &["archived".to_string()]);
        assert_eq!(held, HashSet::from([saved(1), saved(2)]), "under the server's numbers");
        let entry = daemon_custody::with_conn(&s, |c| entries::get(c, "acc", "INBOX", 2)).unwrap();
        assert_eq!(entry.unwrap()["subject"], "two");
    }

    /// A stale uid whose file stays (a JMAP record holds it too) keeps its
    /// custody entry: only the uids whose files went lose theirs.
    #[test]
    fn a_stale_copy_that_is_not_removed_keeps_its_custody_entry() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let headers = json!({"uidValidity":1,"totalEmails":1,"emails":[{"uid":8}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        for uid in [1, 2] { seed_file(v.path(), "acc", "INBOX", uid); }
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(cur.parent().unwrap().join("jmap")).unwrap();
        fs::write(cur.parent().unwrap().join("jmap").join("1.json"), b"{}").unwrap();
        daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 1, "source": "server"}), json!({"uid": 2, "source": "server"})])).unwrap();
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let stamp = s.account_lifecycle.capture("acc").unwrap();

        assert_eq!(drop_stale_cache_copies(&s, &stamp, "INBOX").unwrap(), 1, "only 2 went");
        let kept = daemon_custody::with_conn(&s, |c| Ok((entries::get(c, "acc", "INBOX", 1)?, entries::get(c, "acc", "INBOX", 2)?))).unwrap();
        assert!(kept.0.is_some(), "1 still has a file, so it keeps its entry");
        assert!(kept.1.is_none(), "2 went, and so did its entry");
    }

    /// The folder is read with no lock a folder open waits on, and a copy that
    /// changed since (archived, listed again) is not taken for a stale one.
    #[test]
    fn stale_cache_copies_are_listed_without_the_locks_and_checked_again_before_they_go() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let headers = json!({"uidValidity":1,"totalEmails":1,"emails":[{"uid":8}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        for uid in [1, 2, 3] { seed_file(v.path(), "acc", "INBOX", uid); }
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let (arrived, release) = P2_GATES.hold((s.app_dir.clone(), "drop_stale_listed"));
        let stamp = s.account_lifecycle.capture("acc").unwrap();
        let worker = { let s = s.clone(); std::thread::spawn(move || drop_stale_cache_copies(&s, &stamp, "INBOX")) };
        arrived.recv_timeout(std::time::Duration::from_secs(5)).expect("the pass listed the folder");

        assert!(s.custody.db.try_lock().is_ok(), "custody is held while the folder is listed");
        let (tx, rx) = std::sync::mpsc::channel();
        { let s = s.clone(); std::thread::spawn(move || s.vault_registry.serialized("acc", "INBOX", || tx.send(()).unwrap())); }
        rx.recv_timeout(std::time::Duration::from_secs(2)).expect("the mailbox lock is held while the folder is listed");
        // Meanwhile 1 is archived and 2 is listed again.
        fs::rename(cur.join(vault_files::build_maildir_filename(1, &[])), cur.join(vault_files::build_maildir_filename(1, &["archived".to_string()]))).unwrap();
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &json!({"emails":[{"uid":2}]}).to_string())).unwrap();
        release.send(()).unwrap();

        assert_eq!(worker.join().unwrap().unwrap(), 1, "only 3 went");
        let mut left: Vec<u32> = fs::read_dir(&cur).unwrap().flatten().filter_map(|e| maildir::vault_filename_uid(&e.file_name().to_string_lossy())).collect();
        left.sort();
        assert_eq!(left, vec![1, 2]);
    }

    /// The cached headers a repair re-keys by are read with no lock a folder
    /// open waits on; a cache that changed since stops the repair before any
    /// file is renamed.
    #[test]
    fn a_generation_repair_reads_headers_before_the_mailbox_lock_and_checks_them_under_it() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let name = format!("1{}.eml", maildir::INFO_PREFIX);
        fs::write(cur.join(&name), b"From: a@b.test\r\nMessage-ID: <m@x.test>\r\n\r\nbody").unwrap();
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let headers = json!({"uidValidity":2,"totalEmails":1,"emails":[{"uid":5,"messageId":"<m@x.test>"}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        let (arrived, release) = P2_GATES.hold((s.app_dir.clone(), "repair_generation_read"));
        let stamp = s.account_lifecycle.capture("acc").unwrap();
        let worker = { let s = s.clone(); std::thread::spawn(move || repair_generation_for(&s, &stamp, "INBOX")) };
        arrived.recv_timeout(std::time::Duration::from_secs(5)).expect("the repair read the headers");

        let (tx, rx) = std::sync::mpsc::channel();
        { let s = s.clone(); std::thread::spawn(move || s.vault_registry.serialized("acc", "INBOX", || tx.send(()).unwrap())); }
        rx.recv_timeout(std::time::Duration::from_secs(2)).expect("the mailbox lock is held while the headers are read");
        // The cache moves on before the repair takes the lock.
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &json!({"emails":[{"uid":6,"messageId":"<n@x.test>"}]}).to_string())).unwrap();
        release.send(()).unwrap();

        let report = worker.join().unwrap().unwrap();
        assert!(report.rebound.is_empty(), "{report:?}");
        assert!(cur.join(&name).exists(), "nothing renamed on a cache that changed");
        assert_eq!(maildir::read_generation(cur.parent().unwrap()), Some(1));
    }

    #[tokio::test]
    async fn maildir_delete_many_removes_files_and_prunes_every_requested_uid_from_custody() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        seed_file(v.path(), "acc", "INBOX", 1);
        // uid 2 has a custody row but no file: `entries::remove` for ALL
        // requested uids (inventory-maildir row 13) must prune it too.
        daemon_custody::with_conn(&s, |c| {
            entries::upsert(c, "acc", "INBOX", &[json!({"uid": 1, "flags": []}), json!({"uid": 2, "flags": []})])
        })
        .unwrap();

        let r = call(&s, "maildir_delete_many", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1, 2]})).await;
        assert_eq!(r.result.unwrap(), json!({"removed": 1}));

        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        assert_eq!(fs::read_dir(&cur).unwrap().count(), 0);
        assert_eq!(daemon_custody::with_conn(&s, |c| entries::read(c, "acc", "INBOX")).unwrap(), None);
    }

    /// A copy that would not go is still in the vault: the caller hears of it,
    /// and its custody entry stays.
    #[tokio::test]
    async fn maildir_delete_many_reports_a_copy_it_could_not_remove() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        seed_file(v.path(), "acc", "INBOX", 1);
        // A directory under a message's name: `remove_file` refuses it, for root too.
        fs::create_dir(vault_files::cur_path(v.path(), "acc", "INBOX").join(format!("2{}.eml", maildir::INFO_PREFIX))).unwrap();
        daemon_custody::with_conn(&s, |c| {
            entries::upsert(c, "acc", "INBOX", &[json!({"uid": 1, "flags": []}), json!({"uid": 2, "flags": []})])
        })
        .unwrap();

        let r = call(&s, "maildir_delete_many", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1, 2]})).await;
        assert!(r.error.is_some(), "a failed removal answered as done");

        let text = daemon_custody::with_conn(&s, |c| entries::read(c, "acc", "INBOX")).unwrap().unwrap();
        let rows: Vec<Value> = serde_json::from_str(&text).unwrap();
        assert_eq!(rows.iter().map(|r| r["uid"].clone()).collect::<Vec<_>>(), vec![json!(2)]);
    }

    /// An undone delete comes back under a new uid: the vault copy, its
    /// custody entry and the registry's answer all move to it.
    #[tokio::test]
    async fn vault_rebind_uids_refiles_the_copy_and_its_custody_entry() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        seed_file(v.path(), "acc", "INBOX", 7);
        daemon_custody::with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 7, "flags": ["archived"]})])).unwrap();
        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![7], vec![])));

        let r = call(&s, "vault_rebind_uids", json!({"accountId": "acc", "mailbox": "INBOX", "pairs": [[7, 12], [8, 13]]})).await;
        // 8 has no vault copy: nothing to re-file.
        assert_eq!(r.result.unwrap(), json!({"rebound": [[7, 12]]}));

        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![12], vec![])));
        let text = daemon_custody::with_conn(&s, |c| entries::read(c, "acc", "INBOX")).unwrap().unwrap();
        let rows: Vec<Value> = serde_json::from_str(&text).unwrap();
        assert_eq!(rows.iter().map(|r| r["uid"].clone()).collect::<Vec<_>>(), vec![json!(12)]);
    }

    #[tokio::test]
    async fn maildir_delete_many_is_gated_while_the_vault_is_being_moved() {
        let (_v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let r = call(&s, "maildir_delete_many", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [1]})).await;
        let err = r.error.unwrap();
        assert!(err.message.starts_with("E_VAULT_UNAVAILABLE:"), "{}", err.message);
    }

    /// A repair that re-keys files changes the folder wholesale: it must
    /// invalidate the registry, so the next answer is a fresh listing that
    /// shows the rebound uid, never the pre-repair row.
    #[tokio::test]
    async fn a_repair_that_rebinds_invalidates_the_vault_registry() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{}.eml", maildir::INFO_PREFIX)), b"From: a@b.test\r\nSubject: s\r\nMessage-ID: <m@x.test>\r\n\r\nbody").unwrap();
        maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<m@x.test>"}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();

        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![1], vec![])));
        assert_eq!(reg.listing_count(), 1);

        let r = call(&s, "maildir_repair_generation", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        assert_eq!(r.result.unwrap()["rebound"], json!([[1, 5]]));

        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![5], vec![])));
        assert_eq!(reg.listing_count(), 2, "the repair invalidated, so the folder was listed again");
    }

    /// A repair in a JMAP vault turns the folder's records back into Maildir
    /// files: it sets the vault's leftover hint, so Settings offers to convert
    /// them again (R32).
    #[tokio::test]
    async fn a_repair_in_a_jmap_vault_sets_the_leftover_hint() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let root = v.path();
        message_store::set_vault_format(root, message_store::Format::Jmap).unwrap();
        message_store::write(root, "acc", "INBOX", 1, b"From: a@b.test\r\nSubject: s\r\nMessage-ID: <m@x.test>\r\n\r\nbody", &[]).unwrap();
        maildir::write_generation(&message_store::mailbox_dir(root, "acc", "INBOX"), 1).unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<m@x.test>"}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        assert!(!message_store::leftover(root));

        let r = call(&s, "maildir_repair_generation", json!({"accountId": "acc", "mailbox": "INBOX"})).await.result.unwrap();
        assert_eq!((r["demoted"].clone(), r["rebound"].clone()), (json!(1), json!([[1, 5]])), "{r}");
        assert!(message_store::leftover(root), "a JMAP vault's folder holds Maildir files now");
    }

    /// A repair that only errored still invalidates: its failures (here the
    /// generation stamp, a directory where the file should be; in the field a
    /// failed second-phase rename) can leave the folder unlike its rows.
    #[tokio::test]
    async fn a_repair_that_only_errors_still_invalidates_the_vault_registry() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{}.eml", maildir::INFO_PREFIX)), b"From: a@b.test\r\nSubject: s\r\nMessage-ID: <m@x.test>\r\n\r\nbody").unwrap();
        fs::create_dir_all(cur.parent().unwrap().join(maildir::GENERATION_FILE)).unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<other@x.test>"}]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();

        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![1], vec![])));
        assert_eq!(reg.listing_count(), 1);

        let r = call(&s, "maildir_repair_generation", json!({"accountId": "acc", "mailbox": "INBOX"})).await.result.unwrap();
        assert_eq!(r["errors"], 1, "{r}");
        assert_eq!(r["kept"], 1, "{r}");
        assert_eq!((&r["rebound"], &r["orphaned"], &r["recovered"]), (&json!([]), &json!([]), &json!([])), "{r}");

        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![1], vec![])));
        assert_eq!(reg.listing_count(), 2, "the errored repair invalidated, so the folder was listed again");
    }

    /// An mbox import from before the import range, at uid 5, where the
    /// server lists another message. Returns the mailbox dir.
    fn seed_old_import(s: &Arc<DaemonState>, root: &std::path::Path, total: u64) -> std::path::PathBuf {
        let cur = vault_files::cur_path(root, "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{}A.eml", maildir::INFO_PREFIX)), b"Message-ID: <import@x.test>\r\nSubject: old\r\n\r\nbody").unwrap();
        maildir::write_generation(cur.parent().unwrap(), 2).unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": total, "emails": [{"uid": 5, "messageId": "<real@x.test>"}]});
        daemon_custody::with_conn(s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        cur.parent().unwrap().to_path_buf()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn p4_rehome_thread_owns_through_done_file() {
        struct Drain { release: Option<std::sync::mpsc::Sender<()>>, done: Option<std::sync::mpsc::Receiver<()>> }
        impl Drain {
            fn finish(&mut self) {
                let _ = self.release.take().unwrap().send(());
                if self.done.as_ref().unwrap().recv_timeout(std::time::Duration::from_secs(5)).is_err() { std::process::abort(); }
                self.done.take();
            }
        }
        impl Drop for Drain {
            fn drop(&mut self) {
                if let Some(release) = self.release.take() { let _ = release.send(()); }
                if let Some(done) = self.done.take() {
                    if done.recv_timeout(std::time::Duration::from_secs(5)).is_err() { std::process::abort(); }
                }
            }
        }
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_old_import(&s, v.path(), 1);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        rehome_pauses().lock().unwrap().insert(s.app_dir.clone(), RehomePause { entered: entered_tx, release: release_rx });
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        REHOME_DONE_REGISTRY.arm(s.app_dir.clone(), done_tx);
        rehome_imports_soon(&s, "acc", "INBOX");
        let mut drain = Drain { release: Some(release_tx), done: Some(done_rx) };
        let entered = entered_rx.recv_timeout(std::time::Duration::from_secs(5)).is_ok();
        let before = dir.join(import_rehome::DONE_FILE).exists();
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() });
        let close = s.account_lifecycle.try_close(lease, "acc");
        let busy = matches!(&close, Err(crate::account_lifecycle::LifecycleError::Busy));
        if let Ok(mut claim) = close {
            let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
            claim.mark_effects_started(drained).unwrap();
            claim.finish_retired().unwrap();
        }
        drain.finish();
        let after = dir.join(import_rehome::DONE_FILE).exists();
        assert!(entered && !before && after, "real rehome stamp observation failed: entered={entered} before={before} after={after}");
        assert!(busy, "rehome DONE_FILE wrote after A retired");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acc".to_owned()].into(), ..Default::default() });
        assert!(s.account_lifecycle.try_close(lease, "acc").is_ok());
    }

    #[tokio::test]
    async fn a_clean_rehome_pass_stamps_the_folder_and_the_next_call_does_nothing() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_old_import(&s, v.path(), 1);

        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        assert_eq!(report.moved, vec![(5, maildir::IMPORT_UID_BASE)]);
        assert!(dir.join(import_rehome::DONE_FILE).exists());

        // Planted after the stamp: a finished folder is never read again.
        fs::write(dir.join("cur").join(format!("5{}A.eml", maildir::INFO_PREFIX)), b"Message-ID: <another@x.test>\r\n\r\nb").unwrap();
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none());
        assert!(dir.join("cur").join(format!("5{}A.eml", maildir::INFO_PREFIX)).exists());
    }

    #[tokio::test]
    async fn no_rehome_and_no_stamp_while_the_header_cache_is_partial() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_old_import(&s, v.path(), 2);

        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none());
        assert!(!dir.join(import_rehome::DONE_FILE).exists());
        assert!(dir.join("cur").join(format!("5{}A.eml", maildir::INFO_PREFIX)).exists());
    }

    /// A Graph folder leaves a copy of server mail where it is, whichever
    /// mark its rows carry: here `provider`, with `source` saying "server".
    #[tokio::test]
    async fn a_graph_folder_keeps_an_import_of_mail_the_server_lists_elsewhere() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let cur = vault_files::cur_path(v.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let date = "Mon, 1 Jan 2024 10:00:00 +0000";
        let name = format!("5{}A.eml", maildir::INFO_PREFIX);
        fs::write(cur.join(&name), format!("Message-ID: <dup@x.test>\r\nSubject: hi\r\nDate: {date}\r\n\r\nbody")).unwrap();
        maildir::write_generation(cur.parent().unwrap(), 2).unwrap();
        let row = |uid: u32, id: &str, subject: &str| json!({"uid": uid, "messageId": id, "subject": subject, "messageDate": date, "source": "server", "provider": "graph"});
        let headers = json!({"uidValidity": 2, "totalEmails": 2, "emails": [row(5, "<other@x.test>", "other"), row(9, "<dup@x.test>", "hi")]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();

        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        assert!(report.set_aside.is_empty() && report.moved.is_empty(), "{report:?}");
        assert!(cur.join(&name).exists());
    }

    #[tokio::test]
    async fn a_rehome_drops_the_old_uids_attachments_and_relists_the_folder() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        seed_old_import(&s, v.path(), 1);
        let cache_dir = v.path().join("attachment_cache");
        fs::create_dir_all(&cache_dir).unwrap();
        for (part, bytes) in [("acc_INBOX_5_0", b"import's"), ("acc_INBOX_50_0", b"uid 50's")] {
            fs::create_dir_all(cache_dir.join(part)).unwrap();
            fs::write(cache_dir.join(part).join("a.pdf"), bytes).unwrap();
        }
        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![5], vec![5])));

        rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");

        assert!(!cache_dir.join("acc_INBOX_5_0").exists());
        assert!(cache_dir.join("acc_INBOX_50_0").join("a.pdf").exists());
        let b = maildir::IMPORT_UID_BASE;
        assert_eq!(reg.uid_sets(v.path(), "acc", "INBOX"), Some((vec![b], vec![b])));
        assert_eq!(reg.listing_count(), 2, "the rehome invalidated, so the folder was listed again");
    }

    const DATE: &str = "Mon, 1 Jan 2024 10:00:00 +0000";

    /// `acc`/`folder` holding the upload's copy at the server uid 5 and the
    /// mbox import's copy of the same message at the import uid, with a
    /// header cache that lists 5 and covers the folder. Returns the folder dir.
    fn seed_import_twin(s: &Arc<DaemonState>, root: &std::path::Path, folder: &str) -> std::path::PathBuf {
        let cur = vault_files::cur_path(root, "acc", folder);
        fs::create_dir_all(&cur).unwrap();
        let raw = format!("Message-ID: <m@x.test>\r\nSubject: hi\r\nDate: {DATE}\r\n\r\nbody");
        for uid in [5, maildir::IMPORT_UID_BASE] {
            fs::write(cur.join(vault_files::build_maildir_filename(uid, &["archived".to_string()])), &raw).unwrap();
        }
        let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<m@x.test>", "subject": "hi", "messageDate": DATE}]});
        daemon_custody::with_conn(s, |c| cache::save_headers(c, "acc", folder, &headers.to_string())).unwrap();
        cur.parent().unwrap().to_path_buf()
    }

    /// No folder read ran before the pass (the upload job's end calls it
    /// straight after its sync): the pass repairs the generation itself, then
    /// sets the import copy aside, into `orphaned/` and the ledger, and relists.
    #[tokio::test]
    async fn a_pass_with_no_folder_read_before_it_sets_an_import_copy_of_server_mail_aside() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_import_twin(&s, v.path(), "INBOX");
        assert_eq!(maildir::read_generation(&dir), None);
        let b = maildir::IMPORT_UID_BASE;

        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        assert_eq!((report.set_aside.clone(), report.moved.len()), (vec![b], 0));
        assert_eq!(maildir::read_generation(&dir), Some(2), "the generation was repaired first");
        assert!(dir.join(maildir::ORPHAN_DIR).join(vault_files::build_maildir_filename(b, &["archived".to_string()])).is_file());
        assert_eq!(s.vault_registry.uid_sets(v.path(), "acc", "INBOX").map(|(all, _)| all), Some(vec![5]));
        assert!(fs::read_to_string(dir.join(import_rehome::LEDGER_FILE)).unwrap().contains(&b.to_string()));
    }

    /// A folder stamped done (up to the highest uid the server listed then):
    /// its old imports are not read again, but an import copy of mail an
    /// upload has since put on the server still goes aside.
    #[tokio::test]
    async fn a_stamped_folder_still_sets_aside_an_import_copy_of_server_mail() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_import_twin(&s, v.path(), "INBOX");
        maildir::write_generation(&dir, 2).unwrap();
        fs::write(dir.join(import_rehome::DONE_FILE), b"7").unwrap();
        // An old import at a server uid the server gives another message: an
        // unstamped pass would move it, a stamped one leaves it.
        let old = dir.join("cur").join(format!("7{}A.eml", maildir::INFO_PREFIX));
        fs::write(&old, b"Message-ID: <import@x.test>\r\nSubject: old\r\n\r\nbody").unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": 2, "emails": [
            {"uid": 5, "messageId": "<m@x.test>", "subject": "hi", "messageDate": DATE},
            {"uid": 7, "messageId": "<real@x.test>"},
        ]});
        daemon_custody::with_conn(&s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();

        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        assert_eq!((report.set_aside.clone(), report.moved.clone()), (vec![maildir::IMPORT_UID_BASE], vec![]));
        assert!(old.is_file(), "the stamped folder's server-range file is not read again");
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none(), "nothing left to do");
    }

    /// A vault-only folder (mode 3's marker) is never touched, even with a
    /// header cache left under its name that lists its message.
    #[tokio::test]
    async fn a_marked_local_folder_is_never_rehomed() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let name = "MBOX import 2026-09-29";
        let dir = seed_import_twin(&s, v.path(), name);
        maildir::write_generation(&dir, 2).unwrap();
        let marker = mailvault_core::local_folder::Marker { kind: "import".into(), name: name.into(), created: 1, source: "t.mbox".into(), parent: None };
        mailvault_core::local_folder::write_marker(&dir, &marker).unwrap();

        assert!(rehome_imports_for(&s, "acc", name).unwrap().is_none());
        assert_eq!(s.vault_registry.uid_sets(v.path(), "acc", name).map(|(all, _)| all), Some(vec![5, maildir::IMPORT_UID_BASE]));
        assert!(!dir.join(import_rehome::LEDGER_FILE).exists() && !dir.join(maildir::ORPHAN_DIR).exists());
    }

    /// Two callers of one folder never run two passes: the second answers at
    /// once while the first holds the folder.
    #[tokio::test]
    async fn a_second_pass_of_a_folder_waits_for_nothing_while_one_runs() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        seed_import_twin(&s, v.path(), "INBOX");
        let held = Running::claim(&s, "acc", "INBOX").expect("free");
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none());
        assert!(Running::claim(&s, "acc", "INBOX").is_none());
        drop(held);
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_some(), "free again once the first is done");
    }

    /// Task 3.7: the Task 2.9b bridge route is gone with its only caller.
    /// `entries_for_account` itself is still live, read in-process by
    /// `crate::insights`, so this pins the route's absence rather than the
    /// function's.
    #[tokio::test]
    async fn the_custody_entries_bridge_route_no_longer_exists() {
        let (_v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        assert!(route(&s, "custody_entries_for_account", &json!({"accountId": "acc"}), json!(1)).await.is_none());
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let (_v, s) = st(true);
        assert!(route(&s, "search_index_status", &json!({}), json!(1)).await.is_none());
    }

    /// An old import at a uid the server had not given out yet when the
    /// folder was stamped: the server later gives that uid to new mail, and
    /// the import then shadows it (the vault never stores over a file, a
    /// delete everywhere refuses since the bytes name another message). Seen
    /// live 2026-11-23: an April import at INBOX uid 23, the server's uid 23 a
    /// newsletter from 2026-11-20. A stamped folder re-checks the files at
    /// uids the server listed after its stamp.
    fn save_rows(s: &Arc<DaemonState>, rows: Value) {
        let total = rows.as_array().unwrap().len();
        let headers = json!({"uidValidity": 2, "totalEmails": total, "emails": rows});
        daemon_custody::with_conn(s, |c| cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
    }

    fn seed_future_import(s: &Arc<DaemonState>, root: &std::path::Path) -> std::path::PathBuf {
        let dir = seed_old_import(s, root, 1);
        fs::write(dir.join("cur").join(format!("23{}AS.eml", maildir::INFO_PREFIX)),
            b"Message-ID: <platformer@x.test>\r\nSubject: How a plan fell apart\r\nDate: Fri, 2 Sep 2022 16:06:13 +0000\r\n\r\nbody").unwrap();
        dir
    }

    #[tokio::test]
    async fn a_stamped_folder_moves_an_import_at_a_uid_the_server_gave_out_after_the_stamp() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_future_import(&s, v.path());
        rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        assert!(dir.join(import_rehome::DONE_FILE).exists());
        assert!(dir.join("cur").join(format!("23{}AS.eml", maildir::INFO_PREFIX)).exists(), "the server had no uid 23 yet");

        save_rows(&s, json!([{"uid": 5, "messageId": "<real@x.test>"}, {"uid": 23, "messageId": "<ksa@x.test>", "subject": "You're Invited"}]));
        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("the stamped folder looked at uid 23");
        assert_eq!(report.moved, vec![(23, maildir::IMPORT_UID_BASE + 1)]);
        assert!(!dir.join("cur").join(format!("23{}AS.eml", maildir::INFO_PREFIX)).exists());

        // Nothing new since: the next call reads nothing.
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none());
    }

    /// A folder stamped by a build that recorded no high-water uid gets one
    /// full pass, which sorts the imports the server has caught up with since.
    #[tokio::test]
    async fn a_folder_stamped_without_a_high_water_uid_gets_one_full_pass() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_old_import(&s, v.path(), 1);
        fs::write(dir.join(import_rehome::DONE_FILE), b"").unwrap();

        let report = rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a legacy stamp gets one full pass");
        assert_eq!(report.moved, vec![(5, maildir::IMPORT_UID_BASE)]);
        assert!(rehome_imports_for(&s, "acc", "INBOX").unwrap().is_none(), "then it is stamped for good");
    }

    /// Opening a stamped folder runs the pass when the server listed new uids.
    #[tokio::test(flavor = "multi_thread")]
    async fn opening_a_stamped_folder_with_new_server_uids_runs_the_pass() {
        let (v, s) = st(true);
        let _ = daemon_custody::open_into(&s);
        let dir = seed_future_import(&s, v.path());
        rehome_imports_for(&s, "acc", "INBOX").unwrap().expect("a pass ran");
        save_rows(&s, json!([{"uid": 5, "messageId": "<real@x.test>"}, {"uid": 23, "messageId": "<ksa@x.test>"}]));

        let (done_tx, done_rx) = std::sync::mpsc::channel();
        REHOME_DONE_REGISTRY.arm(s.app_dir.clone(), done_tx);
        rehome_imports_soon(&s, "acc", "INBOX");
        assert!(done_rx.recv_timeout(std::time::Duration::from_secs(10)).is_ok(), "the folder open spawned no pass");
        assert!(!dir.join("cur").join(format!("23{}AS.eml", maildir::INFO_PREFIX)).exists());
    }
}
