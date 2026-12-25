//! Vault file reads and the attachment cache (Task 2.6, plan §"Daemon read
//! family and attachments"). Bodies are `mailvault_core::vault_files` (Task
//! 2.2), unchanged; this router only extracts JSON args, picks the gate
//! (`common::vault_root` for reads and `cached_attachment_path`,
//! `common::with_vault_write` for the two writers into `attachment_cache`),
//! and runs everything inside `handlers::common::blocking` — every method
//! here touches disk.
use crate::handlers::common::{blocking, done, opt_str_arg, str_arg, u32_arg, vault_root, vec_arg, with_mailbox_write, with_vault_write};
use crate::ipc::RpcResponse;
use crate::state::DaemonState;
use mailvault_core::{maildir, message_store, vault_eml, vault_files};
use serde_json::Value;
use std::sync::Arc;
#[cfg(test)]
static P2_GATES: crate::test_gates::Gates<(std::path::PathBuf, &'static str)> = crate::test_gates::Gates::new();
#[cfg(test)]
fn p2_pause(path: &std::path::Path, method: &'static str) {
    P2_GATES.pause(&(path.to_path_buf(), method));
}

/// A required param, returning early from `route` on a missing key — mirrors
/// the `let Some(..) = .. else { return Some(..) }` shape `search_index.rs`
/// uses, but through the arg helpers so the error names the missing key.
macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

/// The message's bytes (`raw_message`: the vault, else memory or the server)
/// handed to `f` off the runtime: parsing a large message blocks.
async fn with_message<T: Send + 'static>(
    state: &Arc<DaemonState>,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    readable: bool,
    f: impl FnOnce(Arc<[u8]>, crate::account_lifecycle::AccountStamp) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let stamp = state.account_lifecycle.capture(account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let raw = crate::raw_message::raw_message(state, account_id, mailbox, uid, readable).await?;
    blocking(move || f(raw, stamp)).await.and_then(|r| r)
}

/// `with_message` with no server fallback: the vault file or the in-memory
/// copy, else the usual not-found error. For a read the user did not ask for
/// (a board's photo preview), which must never download a whole message.
async fn with_local_message<T: Send + 'static>(
    state: &Arc<DaemonState>,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    readable: bool,
    f: impl FnOnce(Arc<[u8]>, crate::account_lifecycle::AccountStamp) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let stamp = state.account_lifecycle.capture(account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let raw = crate::raw_message::local_message(state, account_id, mailbox, uid, readable)
        .await?
        .ok_or_else(|| format!("Email UID {} not found", uid))?;
    blocking(move || f(raw, stamp)).await.and_then(|r| r)
}

/// A bulk attachment save is a job: its RPC answers `{ jobId }` at once, and
/// the app draws a progress bar from `attachment-export-progress` frames, one
/// per step and then a last one (`finished`) carrying the result or the
/// error. A save may download every message the vault lacks first, which
/// takes longer than any reply should wait.
pub(crate) const EXPORT_PROGRESS: &str = "attachment-export-progress";

pub(crate) struct ExportJob {
    bus: crate::events::EventBus,
    job_id: String,
    done: usize,
    total: usize,
    last_pct: Option<usize>,
}

impl ExportJob {
    pub(crate) fn new(state: &DaemonState, job_id: String, total: usize) -> Self {
        Self { bus: state.events.clone(), job_id, done: 0, total, last_pct: None }
    }

    /// `done` of `total` steps are through. At most one frame per percent: a
    /// view of thousands of messages must not flood the event channel that
    /// also carries the last frame the app is waiting for.
    pub(crate) fn step(&mut self, done: usize, total: usize, file: Option<&str>) {
        (self.done, self.total) = (done, total);
        let pct = if total == 0 { 100 } else { done * 100 / total };
        if self.last_pct == Some(pct) && done != total {
            return;
        }
        self.last_pct = Some(pct);
        self.bus.emit(EXPORT_PROGRESS, serde_json::json!({ "jobId": self.job_id, "done": done, "total": total, "file": file }));
    }

    pub(crate) fn finish(self, result: Result<Value, String>) {
        let mut frame = serde_json::json!({ "jobId": self.job_id, "finished": true, "done": self.done, "total": self.total });
        match result {
            Ok(value) => frame["result"] = value,
            Err(error) => frame["error"] = Value::String(error),
        }
        self.bus.emit(EXPORT_PROGRESS, frame);
    }
}

/// The frames of one export job, up to and including its last one. Test-only:
/// subscribe BEFORE the call, or a fast job ends before anyone listens.
#[cfg(test)]
pub(crate) async fn finished_export(events: &mut tokio::sync::broadcast::Receiver<Arc<str>>, job_id: &str) -> (Vec<Value>, Value) {
    let mut progress = Vec::new();
    loop {
        let line = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv())
            .await
            .expect("the export job must end with a finished frame")
            .expect("event channel open");
        let Some((name, frame)) = mailvault_core::daemon_ipc::parse_event(&line) else { continue };
        if name != EXPORT_PROGRESS || frame["jobId"] != job_id {
            continue;
        }
        if frame["finished"] == Value::Bool(true) {
            return (progress, frame);
        }
        progress.push(frame);
    }
}

/// `ocr_recognize_lines` answers within this, below its 60s reply budget
/// (`rpc_registry::OCR_LINES`), so the app hears the daemon's own error.
const OCR_CAP: std::time::Duration = std::time::Duration::from_secs(50);

fn ocr_reply(bytes: &[u8]) -> Result<Value, String> {
    serde_json::to_value(mailvault_core::ocr_lines::recognize_lines(bytes)?).map_err(|e| e.to_string())
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "maildir_read" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let Some((name, raw)) = vault_files::read_resolved(&state.vault_registry, &root, &account_id, &mailbox, uid)? else { return Ok(Value::Null) };
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let (raw, pgp) = crate::handlers::pgp::render(&state, stamp.clone(), &mailbox, uid, raw, true);
                    state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    let email = vault_eml::parse_eml_bytes(&raw, uid, message_store::flags_in_name(&name))?;
                    let mut email = serde_json::to_value(email).map_err(|e| e.to_string())?;
                    crate::handlers::pgp::badge(&mut email, pgp);
                    Ok(email)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_read_light" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let Some((name, raw)) = vault_files::read_resolved(&state.vault_registry, &root, &account_id, &mailbox, uid)? else { return Ok(Value::Null) };
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let (raw, pgp) = crate::handlers::pgp::render(&state, stamp.clone(), &mailbox, uid, raw, true);
                    state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    let email = vault_eml::parse_eml_bytes_light(&raw, uid, message_store::flags_in_name(&name))?;
                    let mut email = serde_json::to_value(email).map_err(|e| e.to_string())?;
                    crate::handlers::pgp::badge(&mut email, pgp);
                    Ok(email)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_read_light_batch" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = req!(vec_arg::<u32>(&id, params, "uids"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let batch = vault_files::read_light_batch(&state.vault_registry, &root, &account_id, &mailbox, &uids)?;
                    serde_json::to_value(batch).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        // View Source and the .eml export: the original bytes, never the
        // decrypted copy.
        "maildir_read_raw_source" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            done(
                id,
                with_message(state, &account_id, &mailbox, uid, false, |raw, _stamp| {
                    use base64::Engine;
                    Ok(Value::String(base64::engine::general_purpose::STANDARD.encode(raw)))
                })
                .await,
            )
        }
        "maildir_read_attachment" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let index = req!(u32_arg(&id, params, "attachmentIndex")) as usize;
            let read = move |raw: Arc<[u8]>, _stamp: crate::account_lifecycle::AccountStamp| vault_files::attachment_of(&raw, index).map(Value::String);
            // `localOnly`: only what this computer already holds, never the server.
            let result = if params.get("localOnly").and_then(Value::as_bool).unwrap_or(false) {
                with_local_message(state, &account_id, &mailbox, uid, true, read).await
            } else {
                with_message(state, &account_id, &mailbox, uid, true, read).await
            };
            done(id, result)
        }
        // One call per message for its inline images (`hydrateInlineImages`):
        // the .eml is found and parsed once, one base64-or-null slot per index.
        "maildir_read_attachments" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let indices = req!(vec_arg::<usize>(&id, params, "attachmentIndices"));
            done(
                id,
                with_message(state, &account_id, &mailbox, uid, true, move |raw, _stamp| {
                    serde_json::to_value(vault_files::attachments_of(&raw, &indices)?).map_err(|e| e.to_string())
                })
                .await,
            )
        }
        "maildir_exists" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    // A verified miss is `false` with no fs access; a held row
                    // costs one stat, so a file gone since the verify relists
                    // once instead of answering "saved" all session. A mailbox
                    // that cannot be verified is an error, never "not saved".
                    let found = state.vault_registry.with_resolved(&root, &account_id, &mailbox, uid, |p| std::fs::metadata(p).map(|_| ()));
                    match found {
                        Ok(()) => Ok(Value::Bool(true)),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Bool(false)),
                        Err(e) => Err(e.to_string()),
                    }
                })
                .await
                .and_then(|r| r),
            )
        }
        // What the vault holds, from the registry: `{saved, archived}` uids,
        // ascending. `null` (unknown, never empty) when the vault is
        // unreachable, the generation repair fails, or the folder cannot be
        // listed. The repair runs first, under the mailbox lock, so the
        // answer is keyed by the server's current UIDVALIDITY.
        "vault_uid_sets" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || {
                    let answer = registry_read(&state, stamp, &account_id, &mailbox, |root| {
                        state.vault_registry.uid_sets(root, &account_id, &mailbox)
                    });
                    answer.map_or(Value::Null, |(saved, archived)| serde_json::json!({ "saved": saved, "archived": archived }))
                })
                .await,
            )
        }
        // The light rows (headers, attachment list, `snippet`, no body) of
        // `uids`, or of the whole mailbox when `uids` is absent or null.
        // `null` in the same cases as `vault_uid_sets`. A row never parsed
        // before is parsed here once and stored.
        "vault_light_rows" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uids = match params.get("uids") {
                None | Some(Value::Null) => None,
                Some(_) => Some(req!(vec_arg::<u32>(&id, params, "uids"))),
            };
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || {
                    let rows = registry_read(&state, stamp, &account_id, &mailbox, |root| {
                        state.vault_registry.light_rows(root, &account_id, &mailbox, uids.as_deref())
                    });
                    // Vault copies name their message; the folder generation
                    // they were stored under is not known, so it is pending.
                    rows.map_or(Value::Null, |mut rows| {
                        mailvault_core::row_identity::stamp_all(&mut rows, &account_id, &mailbox, None);
                        Value::Array(rows)
                    })
                })
                .await,
            )
        }
        "maildir_list" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let require_flag = opt_str_arg(params, "requireFlag");
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let list = vault_files::list(&state.vault_registry, &root, &account_id, &mailbox, require_flag.as_deref())?;
                    serde_json::to_value(list).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_storage_stats" => {
            let account_id = opt_str_arg(params, "accountId");
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let stats = match account_id.as_deref() {
                        Some(id) => vault_files::known_storage_stats(&state.vault_registry, &root, id),
                        None => vault_files::storage_stats(&root, None),
                    };
                    serde_json::to_value(stats).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_orphan_stats" => {
            let account_id = opt_str_arg(params, "accountId");
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let base = root.join("Maildir");
                    let mut total = maildir::OrphanStats::default();
                    for mailbox_dir in vault_files::orphan_mailbox_dirs(&base, account_id.as_deref()) {
                        let s = maildir::orphan_stats(&mailbox_dir);
                        total.count += s.count;
                        total.bytes += s.bytes;
                    }
                    serde_json::to_value(total).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        "cached_attachment_path" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let index = req!(u32_arg(&id, params, "attachmentIndex")) as usize;
            // The attachment bar's mount-time probe, one per row: vault and
            // memory only (`local_message`), never the server or the
            // keychain. No copy here is "not cached yet"; the click path
            // (`cache_attachment`) is what downloads.
            let state2 = Arc::clone(state);
            let local = match crate::raw_message::local_message(state, &account_id, &mailbox, uid, true).await {
                Ok(local) => local,
                Err(e) => return Some(done(id, Err(e))),
            };
            let Some(raw) = local else { return Some(done(id, Ok(Value::Null))) };
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state2)?;
                    let path = vault_files::cached_attachment_path(&root, &raw, &account_id, &mailbox, uid, index)?;
                    serde_json::to_value(path).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        // Reads the .eml and writes N files OUTSIDE the vault (a folder the
        // person picked). Not a vault write, so no `with_vault_write`: the
        // gate guards the vault's own files. The MAS sidecar inherits the
        // app's sandbox (`com.apple.security.inherit`); the Developer ID one
        // holds no file entitlement at all, and the app writes the files
        // itself when this job fails. A job (`ExportJob`): the reply only
        // says it started.
        "export_attachments" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let indices = req!(vec_arg::<usize>(&id, params, "indices"));
            let dest_dir = req!(str_arg(&id, params, "destDir"));
            let job_id = req!(str_arg(&id, params, "jobId"));
            // Checked before the message is read: nothing to export must not
            // cost a download.
            if indices.is_empty() {
                return Some(done(id, Err("No attachments to export".to_string())));
            }
            let mut job = ExportJob::new(state, job_id.clone(), indices.len());
            let state = Arc::clone(state);
            tokio::spawn(async move {
                let raw = match crate::raw_message::raw_message(&state, &account_id, &mailbox, uid, true).await {
                    Ok(raw) => raw,
                    Err(e) => return job.finish(Err(e)),
                };
                // Parsing and writing block: off the runtime, frame by frame.
                let _ = blocking(move || {
                    let total = indices.len();
                    let written = vault_files::export_attachments(&raw, uid, &indices, std::path::Path::new(&dest_dir), &mut |n, name| {
                        job.step(n, total, Some(name))
                    })
                    .and_then(|out| serde_json::to_value(out).map_err(|e| e.to_string()));
                    job.finish(written);
                })
                .await;
            });
            done(id, Ok(serde_json::json!({ "jobId": job_id })))
        }
        // Writes one file under <root>/attachment_cache: with_vault_write,
        // scoped to this one call (one file), per the Global constraint that
        // a write never spans more than one file/mailbox batch per gate check.
        "cache_attachment" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let index = req!(u32_arg(&id, params, "attachmentIndex")) as usize;
            let state2 = Arc::clone(state);
            let (a, m) = (account_id.clone(), mailbox.clone());
            // The message is read first, outside the gate: resolving it can
            // verify the mailbox, and the lock order puts the registry's
            // mailbox lock before the gate.
            done(
                id,
                with_message(state, &account_id, &mailbox, uid, true, move |raw, stamp| {
                    #[cfg(test)] p2_pause(&state2.app_dir, "cache_attachment");
                    let _permit = state2.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    with_vault_write(&state2, |root| vault_files::cache_attachment(root, &raw, &a, &m, uid, index)).map(Value::String)
                })
                .await,
            )
        }
        // Task 2.8: the six simple vault writers. Single-file writes
        // (`maildir_store`, `maildir_delete`, `maildir_set_flags`) go through
        // `with_vault_write` once, same as `cache_attachment`. The
        // whole-vault walkers (`maildir_clear_cache`,
        // `maildir_migrate_json_to_eml`, `maildir_migrate_email_dirs`) resolve
        // `root` once (fixed for the call) and pass a `gate` closure the core
        // fn calls once per file/mailbox batch — never once around the whole
        // walk, same reasoning as `prefetch_attachments` above.
        "maildir_store" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let raw_b64 = req!(str_arg(&id, params, "rawSourceBase64"));
            let flags = req!(vec_arg::<String>(&id, params, "flags"));
            let raw = match vault_files::decode_raw_source(&raw_b64) {
                Ok(r) => r,
                Err(e) => return Some(RpcResponse::error(id, crate::ipc::INVALID_PARAMS, e)),
            };
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    // Always overwrites (a differently-named old file for the
                    // same uid is removed after the new one lands —
                    // `vault_files::store`, oddity 1). Every successful write
                    // nudges the index: the registry's change hook does it.
                    with_mailbox_write(&state, &account_id, &mailbox, |root| {
                        vault_files::store(&state.vault_registry, root, &account_id, &mailbox, uid, &raw, &flags, true)
                    })?;
                    Ok(Value::Null)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_delete" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            // `bin: true`: the user deleted a message that exists only here,
            // so it goes into the deleted-mail bin first, or not at all.
            if params.get("bin").and_then(Value::as_bool) == Some(true) {
                let source = crate::handlers::deleted::Source::Local;
                if let Err(e) = crate::handlers::deleted::capture(state, &account_id, &mailbox, uid, source).await {
                    return Some(RpcResponse::error(id, crate::ipc::INTERNAL_ERROR, e.wire()));
                }
            }
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    // A real removal nudges the index through the registry's
                    // change hook; an absent uid touches neither.
                    with_mailbox_write(&state, &account_id, &mailbox, |root| {
                        vault_files::delete(&state.vault_registry, root, &account_id, &mailbox, uid)
                    })?;
                    Ok(Value::Null)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_set_flags" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let flags = req!(vec_arg::<String>(&id, params, "flags"));
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let stamp = stamp.map_err(|_| "errors.keychainBusy".to_owned())?;
                    let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
                    // `vault_files::set_flags` answers `E_UID_NOT_IN_MAILDIR:`
                    // verbatim when the uid has no file — propagated as-is.
                    // A real rename nudges through the registry's change hook.
                    with_mailbox_write(&state, &account_id, &mailbox, |root| {
                        vault_files::set_flags(&state.vault_registry, root, &account_id, &mailbox, uid, &flags)
                    })?;
                    Ok(Value::Null)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_clear_cache" => {
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let gate_state = Arc::clone(&state);
                    let gate = move |work: &mut dyn FnMut() -> Result<(), String>| {
                        let _permit = gate_state.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?;
                        with_vault_write(&gate_state, |_| work())
                    };
                    // A walk that removed anything invalidates the whole
                    // registry, and its hook sweeps the index.
                    let result = vault_files::clear_cache(&state.vault_registry, &root, &gate)?;
                    serde_json::to_value(result).map_err(|e| e.to_string())
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_migrate_json_to_eml" => {
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let gate_state = Arc::clone(&state);
                    let gate = move |work: &mut dyn FnMut() -> Result<(), String>| {
                        let _permit = gate_state.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?;
                        with_vault_write(&gate_state, |_| work())
                    };
                    // A walk that wrote any .eml invalidates the whole
                    // registry, and its hook sweeps the index.
                    vault_files::migrate_json_to_eml(&state.vault_registry, &root, &gate).map(Value::String)
                })
                .await
                .and_then(|r| r),
            )
        }
        "maildir_migrate_email_dirs" => {
            let Some(account_map) = params.get("accountMap").and_then(|v| serde_json::from_value::<std::collections::HashMap<String, String>>(v.clone()).ok()) else {
                return Some(RpcResponse::error(id, crate::ipc::INVALID_PARAMS, "Missing accountMap"));
            };
            let state = Arc::clone(state);
            done(
                id,
                blocking(move || -> Result<Value, String> {
                    let root = vault_root(&state)?;
                    let gate_state = Arc::clone(&state);
                    let gate = move |work: &mut dyn FnMut() -> Result<(), String>| {
                        let _permit = gate_state.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?;
                        with_vault_write(&gate_state, |_| work())
                    };
                    // Folders moved between account dirs: the registry is
                    // invalidated whole, and its hook sweeps the index.
                    let migrated = vault_files::migrate_email_dirs(&state.vault_registry, &root, &account_map, &gate)?;
                    Ok(serde_json::json!({ "migrated": migrated }))
                })
                .await
                .and_then(|r| r),
            )
        }
        // A mailbox sweep can cover thousands of messages: taking
        // `with_vault_write` once for the whole call would hold `vault_gate`'s
        // read side for the sweep's entire duration, which can starve
        // `vault_close`'s writer-drain past the app's 120s `vault_close`
        // budget — and a `vault_close` that times out stops the daemon (I2
        // fix, `should_stop_after_lifecycle_call`) while this sweep is still
        // writing. So `root` is resolved once (fixed for the call — the
        // vault does not move mid-call, only closes), and `gate` wraps each
        // file's *entire* read+parse+write in its own `with_vault_write` call
        // (Task 2.6 fix round 1, I1): `vault_files::prefetch_attachments_in`
        // calls `gate(&mut work)` once per file, so the read side is held for
        // exactly that file's disk work, never left to run unguarded after a
        // bare pre-check — a move can still interleave between files instead
        // of waiting out the whole sweep.
        "prefetch_attachments" => {
            let account_id = req!(str_arg(&id, params, "accountId"));
            let stamp = state.account_lifecycle.capture(&account_id);
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            done(id, prefetch_attachments_for(state, stamp, &account_id, &mailbox).await.map(|n| Value::from(n as u64)))
        }
        // The attachment preview's selectable-text overlay: lines and their
        // boxes for one image the app already holds (`image`, base64).
        // Not the index worker's extractor: a preview never queues behind
        // index OCR, and it runs at normal QoS.
        "ocr_recognize_lines" => {
            use base64::Engine;
            let image = req!(str_arg(&id, params, "image"));
            let bytes = match base64::engine::general_purpose::STANDARD.decode(image.trim()) {
                Ok(bytes) => bytes,
                Err(e) => return Some(RpcResponse::error(id, crate::ipc::INVALID_PARAMS, format!("ocr: image is not base64: {e}"))),
            };
            let result = match tokio::time::timeout(OCR_CAP, blocking(move || ocr_reply(&bytes))).await {
                Ok(r) => r.and_then(|r| r),
                Err(_) => Err("ocr: timed out".to_owned()),
            };
            done(id, result)
        }
        _ => return None,
    })
}

/// The attachment sweep of one folder, under the stamp the caller names: the
/// route captures it per request, the ordinary body runner passes the ORIGINAL
/// one of its pass. A sweep is never given a fresh stamp for old work.
pub(crate) async fn prefetch_attachments_for(state: &Arc<DaemonState>,
    stamp: Result<crate::account_lifecycle::AccountStamp, crate::account_lifecycle::LifecycleError>,
    account_id: &str, mailbox: &str) -> Result<usize, String> {
    let (state, account_id, mailbox) = (Arc::clone(state), account_id.to_owned(), mailbox.to_owned());
    blocking(move || -> Result<usize, String> {
        let _one_sweep_at_a_time = state.prefetch_lock.lock().unwrap_or_else(|p| p.into_inner());
        let root = vault_root(&state)?;
        let gate_state = Arc::clone(&state);
        let gate = move |work: &mut dyn FnMut() -> Result<(), String>| {
            #[cfg(test)] p2_pause(&gate_state.app_dir, "prefetch_attachments");
            let stamp = stamp.as_ref().map_err(|_| "errors.keychainBusy".to_owned())?;
            let _permit = gate_state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
            with_vault_write(&gate_state, |_| work())
        };
        vault_files::prefetch_attachments(&root, &account_id, &mailbox, &state.prefetch_high_water, &gate)
    })
    .await
    .and_then(|r| r)
}

/// The two registry read routes' shared shape: the vault must be reachable,
/// the generation repair runs (it takes and releases the mailbox lock), and
/// only then `read`, outside every lock, may verify. `None` for each failure:
/// the routes answer `null`, never an error the caller could read as empty.
/// The folder's old-import pass starts beside the read, never before it.
pub(crate) fn registry_read<T>(state: &Arc<DaemonState>, stamp: Result<crate::account_lifecycle::AccountStamp, crate::account_lifecycle::LifecycleError>, account_id: &str, mailbox: &str, read: impl FnOnce(&std::path::Path) -> Option<T>) -> Option<T> {
    let stamp = stamp.ok()?;
    let root = vault_root(state).ok()?;
    if let Err(e) = crate::handlers::custody::repair_generation_for(state, &stamp, mailbox) {
        tracing::warn!("vault read {account_id}/{mailbox}: generation repair failed: {e}");
        return None;
    }
    crate::handlers::custody::rehome_imports_soon(state, account_id, mailbox);
    read(&root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::maildir::INFO_PREFIX;
    use serde_json::json;
    use std::fs;

    fn seed_test_account(s: &Arc<DaemonState>) {
        fs::write(s.app_dir.join("accounts.json"), r#"[{"id":"acc"},{"id":"a"},{"id":"b"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
    }

    fn st(mail_dir_ok: bool) -> (tempfile::TempDir, Arc<DaemonState>) {
        let tmp = tempfile::tempdir().unwrap();
        // I2 fix (2.6 review): the vault root and the app-dir fallback must be
        // distinct tempdirs, or "nothing written under the fallback root"
        // can never fail regardless of what the gate does. The app_dir here
        // is leaked (not a `TempDir` guard) so every existing `st(..)`
        // call site keeps returning just the vault root; tests that need to
        // inspect or seed the app_dir itself (the two below) build their own
        // `DaemonState` directly instead of going through `st`.
        let app_dir = tempfile::tempdir().unwrap().keep();
        let s = DaemonState::for_test(tmp.path().to_path_buf(), app_dir, mail_dir_ok);
        seed_test_account(&s);
        (tmp, s)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    /// Task 2.8: the test seam Phase 1 added for nudges (`search_index.rs`'s
    /// own `manual_channel` test helper, same shape) — a manually installed
    /// `mpsc::Sender` in place of the real worker thread's, so a route's
    /// `nudge`/`sweep_soon` call can be observed directly instead of inferred
    /// from a side effect.
    fn signal_channel(s: &Arc<DaemonState>) -> std::sync::mpsc::Receiver<mailvault_core::search_index::plan::Signal> {
        let (tx, rx) = std::sync::mpsc::channel();
        *s.search_index.signals.lock().unwrap() = Some(tx);
        rx
    }

    fn seed_email(root: &std::path::Path, account: &str, mailbox: &str, uid: u32) {
        let cur = vault_files::cur_path(root, account, mailbox);
        fs::create_dir_all(&cur).unwrap();
        let raw = b"From: a@b.com\r\nTo: c@d.com\r\nSubject: hi\r\nContent-Type: multipart/mixed; boundary=X\r\n\r\n--X\r\nContent-Type: text/plain\r\n\r\nbody\r\n--X\r\nContent-Type: application/octet-stream; name=pixel.png\r\nContent-Disposition: attachment; filename=pixel.png\r\n\r\ndata\r\n--X--\r\n";
        fs::write(cur.join(vault_files::build_maildir_filename(uid, &[])), raw).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_delayed_attachment_and_prefetch_refuse_retired_stamp() {
        let (root, state) = st(true);
        fs::write(state.app_dir.join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap());
        seed_email(root.path(), "a", "INBOX", 7);
        seed_email(root.path(), "b", "INBOX", 7);
        let methods = ["cache_attachment", "prefetch_attachments"];
        let mut gates = Vec::new();
        for method in methods {
            let (entered_rx, release_tx) = P2_GATES.hold((state.app_dir.clone(), method));
            gates.push((entered_rx, release_tx));
        }
        let mut tasks = Vec::new();
        for method in methods {
            let held = Arc::clone(&state);
            tasks.push(tokio::spawn(async move {
                call(&held, method, json!({"accountId":"a","mailbox":"INBOX","uid":7,"attachmentIndex":0})).await
            }));
        }
        for (entered, _) in &gates {
            entered.recv_timeout(std::time::Duration::from_secs(5)).expect("real attachment publication child entered");
        }
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        fs::remove_dir_all(root.path().join("Maildir").join("a")).unwrap();
        claim.finish_retired().unwrap();
        for (_, release) in gates { release.send(()).unwrap(); }
        let mut outcomes = Vec::new();
        for task in tasks { outcomes.push(task.await.unwrap()); }
        let a_cache = root.path().join("attachment_cache").join("a_INBOX_7_0").join("pixel.png");
        let a_mark = state.prefetch_high_water.lock().unwrap().iter().find(|(key, _)| key == "a/INBOX").map(|(_, uid)| *uid);
        let b = call(&state, "cache_attachment", json!({"accountId":"b","mailbox":"INBOX","uid":7,"attachmentIndex":0})).await;
        let b_cache = root.path().join("attachment_cache").join("b_INBOX_7_0").join("pixel.png");
        assert!(!a_cache.exists() && a_mark.is_none_or(|uid| uid == 0), "old attachment/prefetch recreated retired A publication; cache={}, highwater={a_mark:?}, outcomes={outcomes:?}, B={b:?}", a_cache.exists());
        assert!(b.result.is_some() && b_cache.exists(), "independent B attachment remains available");
    }

    #[tokio::test]
    async fn ocr_recognize_lines_refuses_bytes_that_are_not_base64() {
        let (_t, s) = st(true);
        let r = call(&s, "ocr_recognize_lines", json!({"image": "not base64 !!", "mime": "image/png"})).await;
        assert!(r.result.is_none(), "no reply for bad base64: {:?}", r.result);
        assert!(r.error.is_some_and(|e| !e.message.is_empty()));
    }

    #[tokio::test]
    async fn ocr_recognize_lines_answers_this_platforms_shape() {
        use base64::Engine;
        let (_t, s) = st(true);
        let png = fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/hello_top.png")).unwrap();
        let image = base64::engine::general_purpose::STANDARD.encode(png);
        let r = call(&s, "ocr_recognize_lines", json!({"image": image, "mime": "image/png"})).await;
        let out = r.result.unwrap_or_else(|| panic!("ocr error: {:?}", r.error.map(|e| e.message)));
        if cfg!(any(target_os = "macos", windows)) {
            assert_eq!(out["supported"], json!(true), "{out}");
            assert_eq!(out["reason"], Value::Null);
            let lines = out["lines"].as_array().unwrap();
            let hello = lines.iter().find(|l| l["text"].as_str().is_some_and(|t| t.to_lowercase().contains("hello"))).unwrap_or_else(|| panic!("no hello line: {out}"));
            for key in ["x", "y", "w", "h"] {
                assert!(hello[key].as_f64().is_some_and(|v| (0.0..=1.0).contains(&v)), "{key} in 0..1: {hello}");
            }
        } else {
            assert_eq!(out, json!({"supported": false, "reason": "unsupported-platform", "lines": []}));
        }
    }

    #[tokio::test]
    async fn ocr_recognize_lines_refuses_bytes_that_are_not_an_image_where_ocr_runs() {
        use base64::Engine;
        let (_t, s) = st(true);
        let image = base64::engine::general_purpose::STANDARD.encode(b"definitely not an image");
        let r = call(&s, "ocr_recognize_lines", json!({"image": image, "mime": "image/png"})).await;
        if cfg!(any(target_os = "macos", windows)) {
            assert!(r.error.is_some(), "undecodable image is an error: {:?}", r.result);
        } else {
            assert_eq!(r.result.unwrap()["supported"], json!(false));
        }
    }

    #[tokio::test]
    async fn maildir_exists_answers_a_bare_bool() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_exists", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        assert_eq!(r.result, Some(json!(true)));
        let r = call(&s, "maildir_exists", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 8})).await;
        assert_eq!(r.result, Some(json!(false)));
    }

    #[tokio::test]
    async fn maildir_read_light_batch_has_a_null_slot_for_a_missing_uid() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_read_light_batch", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [7, 9]})).await;
        let arr = r.result.unwrap();
        assert!(arr[0].is_object());
        assert_eq!(arr[1], Value::Null);
    }

    #[tokio::test]
    async fn maildir_read_attachment_not_found_names_the_uid() {
        let (_t, s) = st(true);
        let r = call(&s, "maildir_read_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 42, "attachmentIndex": 0})).await;
        let err = r.error.unwrap();
        assert_eq!(err.message, "Email UID 42 not found");
    }

    #[tokio::test]
    async fn maildir_read_attachments_has_a_null_slot_for_a_bad_index() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_read_attachments", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndices": [0, 3]})).await;
        // "data\r\n": the raw part keeps its CRLF before the boundary (see M1 below).
        assert_eq!(r.result, Some(json!(["ZGF0YQ0K", null])));
        let r = call(&s, "maildir_read_attachments", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 42, "attachmentIndices": [0]})).await;
        assert_eq!(r.error.unwrap().message, "Email UID 42 not found");
    }

    // M1 fix (2.6 review): `seed_email`'s fixed input pins every field of the
    // reads that only had structural coverage before. `text` is compared
    // separately with `.trim()` — mailparse's body-before-boundary trailing
    // CRLF is already handled the same way elsewhere in this crate
    // (`vault_files.rs`'s own `out[2].text.as_deref().map(str::trim)`), not a
    // new exception invented for this test.
    #[tokio::test]
    async fn maildir_read_returns_the_full_parse_as_literal_json() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_read", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        let mut got = r.result.unwrap();
        let text = got.as_object_mut().unwrap().remove("text").unwrap();
        assert_eq!(text.as_str().unwrap().trim(), "body");
        assert_eq!(got, json!({
            "uid": 7,
            "messageId": null,
            "subject": "hi",
            "from": {"name": null, "address": "a@b.com"},
            "to": [{"name": null, "address": "c@d.com"}],
            "cc": [],
            "bcc": [],
            "replyTo": [],
            "date": null,
            "flags": [],
            "html": null,
            // mailparse's raw body includes the trailing CRLF before the next
            // boundary marker (unlike `get_body()` for text, which trims it):
            // the fixture's part is "data\r\n" (6 bytes), not "data" (4).
            "attachments": [{
                "filename": "pixel.png",
                "contentType": "application/octet-stream",
                "contentDisposition": "Attachment",
                "size": 6,
                "contentId": null,
                "content": "ZGF0YQ0K"
            }],
            "rawSource": "RnJvbTogYUBiLmNvbQ0KVG86IGNAZC5jb20NClN1YmplY3Q6IGhpDQpDb250ZW50LVR5cGU6IG11bHRpcGFydC9taXhlZDsgYm91bmRhcnk9WA0KDQotLVgNCkNvbnRlbnQtVHlwZTogdGV4dC9wbGFpbg0KDQpib2R5DQotLVgNCkNvbnRlbnQtVHlwZTogYXBwbGljYXRpb24vb2N0ZXQtc3RyZWFtOyBuYW1lPXBpeGVsLnBuZw0KQ29udGVudC1EaXNwb3NpdGlvbjogYXR0YWNobWVudDsgZmlsZW5hbWU9cGl4ZWwucG5nDQoNCmRhdGENCi0tWC0tDQo=",
            "hasAttachments": true,
            "isArchived": false
        }));
    }

    #[tokio::test]
    async fn maildir_read_light_returns_the_light_parse_as_literal_json() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        let mut got = r.result.unwrap();
        let text = got.as_object_mut().unwrap().remove("text").unwrap();
        assert_eq!(text.as_str().unwrap().trim(), "body");
        assert_eq!(got, json!({
            "uid": 7,
            "messageId": null,
            "subject": "hi",
            "from": {"name": null, "address": "a@b.com"},
            "to": [{"name": null, "address": "c@d.com"}],
            "cc": [],
            "bcc": [],
            "replyTo": [],
            "date": null,
            "flags": [],
            "html": null,
            // Same trailing-CRLF-before-boundary note as `maildir_read`'s test.
            "attachments": [{
                "filename": "pixel.png",
                "contentType": "application/octet-stream",
                "contentDisposition": "Attachment",
                "size": 6,
                "contentId": null
            }],
            "hasAttachments": true,
            "isArchived": false
        }));
    }

    #[tokio::test]
    async fn maildir_read_raw_source_returns_the_whole_file_as_base64() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_read_raw_source", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        assert_eq!(
            r.result.unwrap(),
            json!("RnJvbTogYUBiLmNvbQ0KVG86IGNAZC5jb20NClN1YmplY3Q6IGhpDQpDb250ZW50LVR5cGU6IG11bHRpcGFydC9taXhlZDsgYm91bmRhcnk9WA0KDQotLVgNCkNvbnRlbnQtVHlwZTogdGV4dC9wbGFpbg0KDQpib2R5DQotLVgNCkNvbnRlbnQtVHlwZTogYXBwbGljYXRpb24vb2N0ZXQtc3RyZWFtOyBuYW1lPXBpeGVsLnBuZw0KQ29udGVudC1EaXNwb3NpdGlvbjogYXR0YWNobWVudDsgZmlsZW5hbWU9cGl4ZWwucG5nDQoNCmRhdGENCi0tWC0tDQo=")
        );
    }

    #[tokio::test]
    async fn export_attachments_writes_the_folder_the_app_named() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("hi - Attachments");
        let mut events = s.events.subscribe();

        let r = call(&s, "export_attachments", json!({
            "accountId": "acc", "mailbox": "INBOX", "uid": 7,
            "indices": [0], "destDir": dest.to_string_lossy(), "jobId": "job-1",
        })).await;

        // The reply only says the job started; the result rides the last frame.
        assert_eq!(r.result, Some(json!({"jobId": "job-1"})));
        let (_, last) = finished_export(&mut events, "job-1").await;
        let v = &last["result"];
        assert_eq!(v["dir"], json!(dest.to_string_lossy()));
        assert_eq!(v["files"], json!(["pixel.png"]));
        assert!(dest.join("pixel.png").exists());
        // The export is the user's folder, not the app's private cache.
        assert!(!t.path().join("attachment_cache").exists());
    }

    /// A bulk save can take minutes (a message the vault lacks is downloaded
    /// first): the app draws its bar from one frame per file, then a last
    /// frame that carries the result.
    #[tokio::test]
    async fn export_attachments_reports_each_file_then_a_final_frame() {
        let (t, s) = st(true);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let raw = b"From: a@b.com\r\nSubject: two\r\nContent-Type: multipart/mixed; boundary=X\r\n\r\n--X\r\nContent-Type: text/plain\r\n\r\nbody\r\n--X\r\nContent-Type: application/pdf; name=a.pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\n\r\nA\r\n--X\r\nContent-Type: application/pdf; name=b.pdf\r\nContent-Disposition: attachment; filename=b.pdf\r\n\r\nB\r\n--X--\r\n";
        fs::write(cur.join(vault_files::build_maildir_filename(8, &[])), raw).unwrap();
        let out = tempfile::tempdir().unwrap();
        let mut events = s.events.subscribe();

        call(&s, "export_attachments", json!({
            "accountId": "acc", "mailbox": "INBOX", "uid": 8,
            "indices": [0, 1], "destDir": out.path().join("two").to_string_lossy(), "jobId": "job-2",
        })).await.result.expect("started");
        let (progress, last) = finished_export(&mut events, "job-2").await;

        let steps: Vec<_> = progress.iter().map(|f| (f["done"].clone(), f["total"].clone(), f["file"].clone())).collect();
        assert_eq!(steps, vec![(json!(1), json!(2), json!("a.pdf")), (json!(2), json!(2), json!("b.pdf"))]);
        assert_eq!((last["done"].clone(), last["total"].clone()), (json!(2), json!(2)), "{last}");
        assert_eq!(last["result"]["files"], json!(["a.pdf", "b.pdf"]));
        assert!(last.get("error").is_none(), "{last}");
    }

    /// A job that fails still ends: its last frame carries the error, so the
    /// app's bar never waits forever.
    #[tokio::test]
    async fn a_failed_export_ends_with_an_error_frame() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let out = tempfile::tempdir().unwrap();
        let mut events = s.events.subscribe();

        call(&s, "export_attachments", json!({
            "accountId": "acc", "mailbox": "INBOX", "uid": 7,
            "indices": [5], "destDir": out.path().join("x").to_string_lossy(), "jobId": "job-3",
        })).await.result.expect("started");
        let (_, last) = finished_export(&mut events, "job-3").await;

        assert!(last["error"].as_str().is_some_and(|e| e.contains("out of range")), "{last}");
    }

    #[tokio::test]
    async fn export_attachments_without_a_job_id_is_a_bad_request() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let out = tempfile::tempdir().unwrap();
        let r = call(&s, "export_attachments", json!({
            "accountId": "acc", "mailbox": "INBOX", "uid": 7,
            "indices": [0], "destDir": out.path().join("x").to_string_lossy(),
        })).await;
        assert!(r.error.is_some());
    }

    #[tokio::test]
    async fn export_attachments_without_indices_is_a_bad_request_not_an_empty_folder() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("empty");

        let r = call(&s, "export_attachments", json!({
            "accountId": "acc", "mailbox": "INBOX", "uid": 7,
            "indices": [], "destDir": dest.to_string_lossy(), "jobId": "job-0",
        })).await;

        assert!(r.error.is_some());
        assert!(!dest.exists());
    }

    #[tokio::test]
    async fn cached_attachment_path_is_a_literal_absolute_path_under_the_root() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        call(&s, "cache_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await;
        let r = call(&s, "cached_attachment_path", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await;
        let want = t.path().join("attachment_cache").join("acc_INBOX_7_0").join("pixel.png").to_string_lossy().to_string();
        assert_eq!(r.result.unwrap(), json!(want));
    }

    #[tokio::test]
    async fn cache_attachment_then_cached_attachment_path_agree_on_an_absolute_path_under_the_root() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let cached = call(&s, "cache_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await.result.unwrap();
        let path = cached.as_str().unwrap();
        assert!(std::path::Path::new(path).is_absolute());
        assert!(path.contains(t.path().join("attachment_cache").to_str().unwrap()));
        assert!(path.ends_with("pixel.png"));

        let looked_up = call(&s, "cached_attachment_path", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await.result.unwrap();
        assert_eq!(looked_up, Value::String(path.to_string()));
    }

    // I2 fix (2.6 review): the old version of this test used the same
    // tempdir for the vault root and the app_dir fallback, so "nothing
    // written under the fallback root" could never fail no matter what the
    // gate did. Two distinct dirs here, with an `.eml` seeded under app_dir
    // specifically — a route that silently fell back to `state.app_dir`
    // would find it and could cache something; the assertion below only
    // means something because that file exists and is reachable if the gate
    // is bypassed.
    #[tokio::test]
    async fn a_gated_route_creates_nothing_under_either_root_when_the_folder_is_unreachable() {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), false);
        seed_test_account(&s);
        seed_email(app_dir.path(), "acc", "INBOX", 7);

        let r = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));
        let r = call(&s, "cache_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));
        let r = call(&s, "prefetch_attachments", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));

        assert!(!app_dir.path().join("attachment_cache").exists());
        assert!(!vault.path().join("attachment_cache").exists());
    }

    // I2 fix, second reason a route can be gated: `mail_dir_ok=true` but the
    // vault is mid-move (`vault_closed`). Same two-tempdir shape, seeded
    // under the vault root this time (the folder *is* reachable, just
    // temporarily closed).
    #[tokio::test]
    async fn a_gated_route_creates_nothing_under_either_root_while_the_vault_is_being_moved() {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), true);
        seed_test_account(&s);
        seed_email(vault.path(), "acc", "INBOX", 7);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);

        let r = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));
        let r = call(&s, "cache_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "attachmentIndex": 0})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));
        let r = call(&s, "prefetch_attachments", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        assert!(r.error.unwrap().message.starts_with("E_VAULT_UNAVAILABLE:"));

        assert!(!app_dir.path().join("attachment_cache").exists());
        assert!(!vault.path().join("attachment_cache").exists());
    }

    #[tokio::test]
    async fn prefetch_attachments_writes_the_one_new_attachment_and_returns_the_count() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "prefetch_attachments", json!({"accountId": "acc", "mailbox": "INBOX"})).await;
        assert_eq!(r.result, Some(json!(1)));
    }

    #[tokio::test]
    async fn maildir_list_camel_cases_the_summary_fields() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_list", json!({"accountId": "acc", "mailbox": "INBOX", "requireFlag": null})).await;
        let arr = r.result.unwrap();
        assert_eq!(arr[0]["uid"], json!(7));
        assert_eq!(arr[0]["isArchived"], json!(false));
        assert_eq!(arr[0]["flags"], json!([]));
        let on_disk = fs::metadata(vault_files::cur_path(t.path(), "acc", "INBOX").join(format!("7{INFO_PREFIX}.eml"))).unwrap().len();
        assert_eq!(arr[0]["size"], json!(on_disk), "size comes from the registry's size column");
    }

    // ── Task 3: registry read routes ────────────────────────────────────────

    #[tokio::test]
    async fn the_registry_read_routes_answer_null_when_the_vault_is_unreachable() {
        for closed in [false, true] {
            let (t, s) = st(closed);
            seed_email(t.path(), "acc", "INBOX", 7);
            s.vault_closed.store(closed, std::sync::atomic::Ordering::SeqCst);
            let params = json!({"accountId": "acc", "mailbox": "INBOX"});
            assert_eq!(call(&s, "vault_uid_sets", params.clone()).await.result, Some(Value::Null), "closed={closed}");
            assert_eq!(call(&s, "vault_light_rows", params).await.result, Some(Value::Null), "closed={closed}");
            assert_eq!(s.vault_registry.listing_count(), 0, "nothing was listed");
        }
    }

    #[tokio::test]
    async fn vault_uid_sets_answers_from_one_listing_per_session() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 9, "rawSourceBase64": b64(b"From: a@b.com\r\n\r\nx"), "flags": ["archived"]})).await;
        let params = json!({"accountId": "acc", "mailbox": "INBOX"});
        assert_eq!(call(&s, "vault_uid_sets", params.clone()).await.result, Some(json!({"saved": [7, 9], "archived": [9]})));
        assert_eq!(s.vault_registry.listing_count(), 1);
        assert_eq!(call(&s, "vault_uid_sets", params).await.result, Some(json!({"saved": [7, 9], "archived": [9]})));
        assert_eq!(s.vault_registry.listing_count(), 1, "the second answer lists nothing");
    }

    #[tokio::test]
    async fn vault_light_rows_answers_the_requested_uids_or_the_whole_mailbox() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        seed_email(t.path(), "acc", "INBOX", 8);
        let r = call(&s, "vault_light_rows", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [8, 404]})).await;
        let rows = r.result.unwrap();
        let rows = rows.as_array().unwrap();
        assert_eq!(rows.len(), 1, "a uid the vault does not hold is left out");
        assert_eq!(rows[0]["uid"], json!(8));
        assert_eq!(rows[0]["subject"], json!("hi"));
        assert_eq!(rows[0]["isArchived"], json!(false));
        assert!(rows[0].get("text").is_none(), "light rows carry no body");
        assert!(mailvault_core::row_identity::is_complete(&rows[0]), "{}", rows[0]);
        assert_eq!((rows[0]["accountId"].as_str(), rows[0]["mailbox"].as_str()), (Some("acc"), Some("INBOX")));

        for params in [json!({"accountId": "acc", "mailbox": "INBOX"}), json!({"accountId": "acc", "mailbox": "INBOX", "uids": null})] {
            let rows = call(&s, "vault_light_rows", params).await.result.unwrap();
            let uids: Vec<u64> = rows.as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
            assert_eq!(uids, vec![7, 8]);
        }
        assert_eq!(s.vault_registry.listing_count(), 1);
    }

    /// A `.uidvalidity` that disagrees with the header cache: the route runs
    /// the repair first, so its answer is keyed by the rebound uid, never the
    /// file's pre-repair name.
    #[tokio::test]
    async fn the_registry_read_routes_run_the_generation_repair_before_answering() {
        for method in ["vault_uid_sets", "vault_light_rows"] {
            let (t, s) = st(true);
            let _ = crate::custody::open_into(&s);
            let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
            fs::create_dir_all(&cur).unwrap();
            fs::write(cur.join(format!("1{INFO_PREFIX}.eml")), b"From: a@b.test\r\nSubject: s\r\nMessage-ID: <m@x.test>\r\n\r\nbody").unwrap();
            maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
            let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<m@x.test>"}]});
            crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();

            let r = call(&s, method, json!({"accountId": "acc", "mailbox": "INBOX"})).await.result.unwrap();
            if method == "vault_uid_sets" {
                assert_eq!(r, json!({"saved": [5], "archived": []}));
            } else {
                let uids: Vec<u64> = r.as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
                assert_eq!(uids, vec![5], "{method}");
            }
            assert_eq!(maildir::read_generation(cur.parent().unwrap()), Some(2));
        }
    }

    /// A folder read starts the old-import pass beside itself and answers
    /// without it; a pass already running for the folder is not started twice.
    #[tokio::test]
    async fn a_folder_read_starts_the_import_rehome_without_waiting_for_it() {
        let (t, s) = st(true);
        let _ = crate::custody::open_into(&s);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}A.eml")), b"Message-ID: <import@x.test>\r\nSubject: old\r\n\r\nbody").unwrap();
        maildir::write_generation(cur.parent().unwrap(), 2).unwrap();
        let headers = json!({"uidValidity": 2, "totalEmails": 1, "emails": [{"uid": 5, "messageId": "<real@x.test>"}]});
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acc", "INBOX", &headers.to_string())).unwrap();
        let params = json!({"accountId": "acc", "mailbox": "INBOX"});
        let stamp = cur.parent().unwrap().join(mailvault_core::import_rehome::DONE_FILE);

        let key = ("acc".to_string(), "INBOX".to_string());
        s.import_rehome_running.lock().unwrap().insert(key.clone());
        assert_eq!(call(&s, "vault_uid_sets", params.clone()).await.result, Some(json!({"saved": [5], "archived": [5]})));
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!stamp.exists(), "a pass in flight is not started again");

        s.import_rehome_running.lock().unwrap().remove(&key);
        assert!(call(&s, "vault_uid_sets", params.clone()).await.result.is_some());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !stamp.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(stamp.exists(), "the pass ran in the background");
        let b = maildir::IMPORT_UID_BASE;
        assert_eq!(call(&s, "vault_uid_sets", params).await.result, Some(json!({"saved": [b], "archived": [b]})));
    }

    /// Once its mailbox is verified, a single-message question never lists
    /// the folder: a file planted behind the registry's back is invisible to
    /// every per-uid route (a directory scan would find it), and the listing
    /// count does not move.
    #[tokio::test]
    async fn a_single_message_read_on_a_verified_mailbox_does_no_directory_scan() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let params = json!({"accountId": "acc", "mailbox": "INBOX"});
        assert_eq!(call(&s, "vault_uid_sets", params).await.result, Some(json!({"saved": [7], "archived": []})));
        assert_eq!(s.vault_registry.listing_count(), 1);

        seed_email(t.path(), "acc", "INBOX", 8);
        let p8 = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 8});
        assert_eq!(call(&s, "maildir_exists", p8.clone()).await.result, Some(json!(false)));
        assert_eq!(call(&s, "maildir_read", p8.clone()).await.result, Some(Value::Null));
        assert_eq!(call(&s, "maildir_read_light", p8.clone()).await.result, Some(Value::Null));
        assert_eq!(call(&s, "maildir_read_raw_source", p8.clone()).await.error.unwrap().message, "Email UID 8 not found");
        let r = call(&s, "maildir_read_attachment", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 8, "attachmentIndex": 0})).await;
        assert_eq!(r.error.unwrap().message, "Email UID 8 not found");
        let r = call(&s, "maildir_read_light_batch", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [8, 7]})).await.result.unwrap();
        assert_eq!(r[0], Value::Null);
        assert_eq!(r[1]["uid"], json!(7));
        let r = call(&s, "maildir_set_flags", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 8, "flags": ["seen"]})).await;
        assert!(r.error.unwrap().message.starts_with("E_UID_NOT_IN_MAILDIR:"));
        let r = call(&s, "maildir_list", json!({"accountId": "acc", "mailbox": "INBOX", "requireFlag": null})).await.result.unwrap();
        assert_eq!(r.as_array().unwrap().len(), 1);

        let p7 = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7});
        assert_eq!(call(&s, "maildir_exists", p7.clone()).await.result, Some(json!(true)));
        assert_eq!(call(&s, "maildir_read", p7).await.result.unwrap()["uid"], json!(7));
        assert_eq!(s.vault_registry.listing_count(), 1, "no route listed the folder again");
    }

    /// A stored name that no longer opens (renamed behind the registry's
    /// back) is the one case a read relists: once, then it answers.
    #[tokio::test]
    async fn a_read_whose_stored_name_vanished_relists_once_and_answers() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let p7 = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7});
        assert_eq!(call(&s, "maildir_exists", p7.clone()).await.result, Some(json!(true)));
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::rename(cur.join(format!("7{INFO_PREFIX}.eml")), cur.join(format!("7{INFO_PREFIX}S.eml"))).unwrap();
        let r = call(&s, "maildir_read_light", p7).await.result.unwrap();
        assert_eq!(r["flags"], json!(["seen", "\\Seen"]));
        assert_eq!(s.vault_registry.listing_count(), 2);

        // Removed behind its back: `maildir_exists` stats the held row, so it
        // answers false rather than "saved" for the rest of the session.
        fs::remove_file(cur.join(format!("7{INFO_PREFIX}S.eml"))).unwrap();
        let p7 = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7});
        assert_eq!(call(&s, "maildir_exists", p7).await.result, Some(json!(false)));
        assert_eq!(s.vault_registry.listing_count(), 3);
    }

    /// A folder that cannot be listed is unknown, never absent: the per-uid
    /// routes error (JS `isEmailSaved` reads an error as not saved), and the
    /// registry routes answer null (JS `getVaultUidSets` reads that as unknown).
    #[tokio::test]
    async fn an_unlistable_folder_is_unknown_not_absent() {
        let (t, s) = st(true);
        let mailbox_dir = vault_files::cur_path(t.path(), "acc", "INBOX").parent().unwrap().to_path_buf();
        fs::create_dir_all(&mailbox_dir).unwrap();
        fs::write(mailbox_dir.join("cur"), b"not a directory").unwrap();
        let p = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7});
        assert!(call(&s, "maildir_exists", p.clone()).await.error.is_some());
        assert!(call(&s, "maildir_read", p.clone()).await.error.is_some(), "never null: null is a verified miss");
        assert!(call(&s, "maildir_read_light", p).await.error.is_some());
        assert!(call(&s, "maildir_list", json!({"accountId": "acc", "mailbox": "INBOX", "requireFlag": "archived"})).await.error.is_some());
        assert!(call(&s, "maildir_read_light_batch", json!({"accountId": "acc", "mailbox": "INBOX", "uids": [7]})).await.error.is_some());
        assert_eq!(call(&s, "vault_uid_sets", json!({"accountId": "acc", "mailbox": "INBOX"})).await.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn maildir_storage_stats_camel_cases_its_fields() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let r = call(&s, "maildir_storage_stats", json!({"accountId": Value::Null})).await;
        let v = r.result.unwrap();
        assert!(v.get("totalBytes").is_some());
        assert!(v.get("totalMB").is_some());
        assert!(v.get("emailCount").is_some());
        assert!(v.get("vaultBytes").is_some());
        assert!(v.get("vaultCount").is_some());
    }

    #[tokio::test]
    async fn maildir_orphan_stats_is_zero_over_an_empty_vault() {
        let (_t, s) = st(true);
        let r = call(&s, "maildir_orphan_stats", json!({"accountId": Value::Null})).await;
        assert_eq!(r.result, Some(json!({"count": 0, "bytes": 0})));
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let (_t, s) = st(true);
        assert!(route(&s, "sync.now", &json!({}), json!(1)).await.is_none());
    }

    // ── Task 2.8: the six simple vault writers ──────────────────────────────

    fn b64(bytes: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[tokio::test]
    async fn maildir_store_writes_the_new_name_and_always_nudges() {
        let (t, s) = st(true);
        let rx = signal_channel(&s);
        let raw = b64(b"From: a@b.com\r\n\r\nbody");
        let r = call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "rawSourceBase64": raw, "flags": ["seen"]})).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        assert!(vault_files::cur_path(t.path(), "acc", "INBOX").join(format!("7{INFO_PREFIX}S.eml")).exists());
        assert_eq!(
            rx.try_recv().unwrap(),
            mailvault_core::search_index::plan::Signal::Nudge { account_id: "acc".into(), vault_dir: "INBOX".into() }
        );
    }

    /// Verified first, so the second answer can only come from the row the
    /// store wrote: a relisting would be visible in `listing_count`.
    #[tokio::test]
    async fn maildir_store_updates_a_verified_registry_without_a_relisting() {
        let (t, s) = st(true);
        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(t.path(), "acc", "INBOX"), Some((vec![], vec![])));
        assert_eq!(reg.listing_count(), 1);
        let r = call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "rawSourceBase64": b64(b"From: a@b.com\r\n\r\nbody"), "flags": ["archived"]})).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        assert_eq!(reg.uid_sets(t.path(), "acc", "INBOX"), Some((vec![7], vec![7])));
        assert_eq!(reg.listing_count(), 1);
    }

    #[tokio::test]
    async fn maildir_store_overwrites_and_removes_the_old_differently_named_file() {
        let (t, s) = st(true);
        call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "rawSourceBase64": b64(b"one"), "flags": ["seen"]})).await;
        call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "rawSourceBase64": b64(b"two"), "flags": ["flagged", "seen"]})).await;
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        let names: Vec<String> = fs::read_dir(&cur).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![format!("7{INFO_PREFIX}FS.eml")]);
    }

    #[tokio::test]
    async fn maildir_store_bad_base64_is_invalid_params_and_writes_nothing() {
        let (t, s) = st(true);
        let r = call(&s, "maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "rawSourceBase64": "not-base64!!", "flags": []})).await;
        let err = r.error.unwrap();
        assert_eq!(err.code, crate::ipc::INVALID_PARAMS);
        assert!(!vault_files::cur_path(t.path(), "acc", "INBOX").exists());
    }

    #[tokio::test]
    async fn maildir_delete_nudges_only_when_a_file_was_removed() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let rx = signal_channel(&s);
        let r = call(&s, "maildir_delete", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        assert!(r.error.is_none());
        assert!(!vault_files::cur_path(t.path(), "acc", "INBOX").join(format!("7{INFO_PREFIX}.eml")).exists());
        assert!(rx.try_recv().is_ok(), "a real removal must nudge");

        // A second delete of the same (now absent) uid removes nothing and
        // must not nudge again.
        call(&s, "maildir_delete", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await;
        assert!(rx.try_recv().is_err(), "deleting an already-gone uid must not nudge");
    }

    #[tokio::test]
    async fn maildir_set_flags_renames_nudges_and_reports_uid_not_in_maildir() {
        let (t, s) = st(true);
        seed_email(t.path(), "acc", "INBOX", 7);
        let rx = signal_channel(&s);
        let r = call(&s, "maildir_set_flags", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "flags": ["seen", "flagged"]})).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        assert!(cur.join(format!("7{INFO_PREFIX}FS.eml")).exists());
        assert!(rx.try_recv().is_ok(), "a real rename must nudge");

        // Re-applying the same flags is a no-rename no-op: no second nudge.
        call(&s, "maildir_set_flags", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7, "flags": ["seen", "flagged"]})).await;
        assert!(rx.try_recv().is_err(), "an unchanged filename must not nudge");

        let r = call(&s, "maildir_set_flags", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 999, "flags": ["seen"]})).await;
        assert_eq!(r.error.unwrap().message, "E_UID_NOT_IN_MAILDIR: Email UID 999 not found in Maildir");
    }

    #[tokio::test]
    async fn maildir_clear_cache_deletes_and_sweeps_when_something_was_deleted() {
        let (t, s) = st(true);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();
        fs::write(cur.join(format!("2{INFO_PREFIX}AS.eml")), b"b").unwrap(); // archived: must survive
        let rx = signal_channel(&s);

        let r = call(&s, "maildir_clear_cache", json!({})).await;
        let v = r.result.unwrap();
        assert_eq!(v["deletedCount"], json!(1));
        assert_eq!(v["skippedArchived"], json!(1));
        assert!(!cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join(format!("2{INFO_PREFIX}AS.eml")).exists());
        assert_eq!(rx.try_recv().unwrap(), mailvault_core::search_index::plan::Signal::Sweep);
    }

    #[tokio::test]
    async fn maildir_clear_cache_no_sweep_when_nothing_was_deleted() {
        let (t, s) = st(true);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{INFO_PREFIX}AS.eml")), b"a").unwrap(); // archived only
        let rx = signal_channel(&s);

        call(&s, "maildir_clear_cache", json!({})).await;
        assert!(rx.try_recv().is_err(), "nothing deleted must not sweep");
    }

    #[tokio::test]
    async fn maildir_migrate_json_to_eml_writes_the_eml_and_sweeps() {
        let (t, s) = st(true);
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join("7.json"), json!({"rawSource": b64(b"body")}).to_string()).unwrap();
        let rx = signal_channel(&s);

        let r = call(&s, "maildir_migrate_json_to_eml", json!({})).await;
        let summary = r.result.unwrap();
        assert!(summary.as_str().unwrap().contains("Migrated: 1"), "{summary}");
        assert!(cur.join(format!("7{INFO_PREFIX}AS.eml")).exists());
        assert!(!cur.join("7.json").exists());
        // Inventory §4 pinned "never nudges" as a known gap. The .eml it
        // writes now invalidates the vault registry, whose change hook sweeps
        // the index: harmless, and the index finally sees the migrated file.
        assert_eq!(rx.try_recv().unwrap(), mailvault_core::search_index::plan::Signal::Sweep);
    }

    #[tokio::test]
    async fn maildir_migrate_email_dirs_moves_files_and_sweeps_when_migrated() {
        let (t, s) = st(true);
        let src_cur = vault_files::cur_path(t.path(), "user@example.com", "INBOX");
        fs::create_dir_all(&src_cur).unwrap();
        fs::write(src_cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();
        let rx = signal_channel(&s);

        let r = call(&s, "maildir_migrate_email_dirs", json!({"accountMap": {"user@example.com": "uuid-123"}})).await;
        let v = r.result.unwrap();
        assert_eq!(v["migrated"], json!(1));
        assert!(vault_files::cur_path(t.path(), "uuid-123", "INBOX").join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert_eq!(rx.try_recv().unwrap(), mailvault_core::search_index::plan::Signal::Sweep);
    }

    #[tokio::test]
    async fn maildir_migrate_email_dirs_no_sweep_when_nothing_migrated() {
        let (_t, s) = st(true);
        let rx = signal_channel(&s);
        let r = call(&s, "maildir_migrate_email_dirs", json!({"accountMap": {}})).await;
        assert_eq!(r.result.unwrap()["migrated"], json!(0));
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn maildir_migrate_email_dirs_missing_account_map_is_invalid_params() {
        let (_t, s) = st(true);
        let r = call(&s, "maildir_migrate_email_dirs", json!({})).await;
        assert_eq!(r.error.unwrap().code, crate::ipc::INVALID_PARAMS);
    }

    // Two-tempdir gate proof (2.6/2.7 review I2/I3 pattern): every Task 2.8
    // writer refuses with `E_VAULT_UNAVAILABLE:` and creates nothing under
    // EITHER root, both when the folder is unreachable and while the vault
    // is closed for a move.
    async fn assert_task_2_8_writers_are_gated(vault: &std::path::Path, app_dir: &std::path::Path, s: &Arc<DaemonState>) {
        let raw = b64(b"x");
        for (method, params) in [
            ("maildir_store", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1, "rawSourceBase64": raw, "flags": []})),
            ("maildir_delete", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1})),
            ("maildir_set_flags", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1, "flags": ["seen"]})),
            ("maildir_clear_cache", json!({})),
            ("maildir_migrate_json_to_eml", json!({})),
            ("maildir_migrate_email_dirs", json!({"accountMap": {}})),
        ] {
            let r = call(s, method, params).await;
            let err = r.error.unwrap_or_else(|| panic!("{method} must refuse while gated"));
            assert!(err.message.starts_with("E_VAULT_UNAVAILABLE:"), "{method}: {}", err.message);
        }
        assert!(!vault.join("Maildir").exists());
        assert!(!app_dir.join("Maildir").exists());
    }

    #[tokio::test]
    async fn every_task_2_8_writer_is_gated_when_the_folder_is_unreachable() {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), false);
        seed_test_account(&s);
        assert_task_2_8_writers_are_gated(vault.path(), app_dir.path(), &s).await;
    }

    #[tokio::test]
    async fn every_task_2_8_writer_is_gated_while_the_vault_is_being_moved() {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), true);
        seed_test_account(&s);
        s.vault_closed.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_task_2_8_writers_are_gated(vault.path(), app_dir.path(), &s).await;
    }
}
