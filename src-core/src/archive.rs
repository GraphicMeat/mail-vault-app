//! The archive and bulk-delete runners (plan Task 3.2), moved verbatim from
//! `src-tauri/src/archive.rs` apart from the substitutions named in the plan:
//! emitting through an injected sink instead of `AppHandle::emit`, a
//! root-based `vault_files::cur_path` instead of the app's
//! `maildir_cur_path`, an injected `ImapPool` instead of Tauri managed
//! state, an injected custody-append sink instead of the
//! `daemon_call_blocking("local_index_append", ...)` bridge call, an
//! injected nudge sink instead of `crate::nudge_index` (since replaced by the
//! vault registry's change hook, `ArchiveCtx::registry`), and the per-file
//! disk write wrapped in the injected vault gate. See the Task 3.2 report
//! for the full diff summary, including the handful of substitutions this
//! required beyond the plan's named list (`ArchiveGate` instead of the
//! existing `vault_files::VaultGate` type, `Arc`-wrapped sinks instead of
//! borrowed `&dyn Fn`, and the gate call's return-by-mutation shape).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tracing::{info, warn};

use crate::imap::{self, ImapConfig, ImapPool};
use crate::transfer_limits::BackgroundLimit;
use crate::vault_files;
use crate::vault_registry::VaultRegistry;

// ── Event payload ─────────────────────────────────────────────────────────────

// Task 3.3 (R3.2): full camelCase, no per-field exceptions - `lastUid` used
// to be the only explicitly renamed field, which meant every other field
// stayed snake_case and every consumer had to know which was which. The
// explicit `#[serde(rename = "lastUid")]` this replaced is redundant under
// `rename_all` (it already produces "lastUid" for `last_uid`).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveProgress {
    pub total: usize,
    pub completed: usize,
    pub errors: usize,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_uid: Option<u32>,
    /// On an archive run's reply: the failed uids the server proved it no
    /// longer has. Asking again cannot help them; it can every other failure.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gone: Vec<u32>,
    /// Number of emails where local write succeeded but external copy failed
    #[serde(default)]
    pub external_copy_failures: usize,
    /// True when the run stopped because the provider reported a daily
    /// bandwidth suspension (e.g. Gmail's 2500 MB/day IMAP download cap)
    #[serde(default)]
    pub bandwidth_limited: bool,
    /// How long the last slow write took, on the events emitted while the run
    /// is deliberately waiting for a struggling backup drive. Absent otherwise,
    /// which is what tells the UI the drive recovered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slow_drive_ms: Option<u64>,
    /// Which kind of run produced this event/reply - "archive" (a manual or
    /// daemon-route archive), "backup" (backup.rs's own call through
    /// run_with_backup) or "bulk_delete" (bulk_delete's own reply). Lets a
    /// listener take only its own stream instead of any archive-progress
    /// frame that happens to arrive: a scheduled backup running alongside a
    /// manual bulk-archive used to stomp its progress counts (R3.2 / N3).
    pub operation: &'static str,
    pub account_id: String,
    pub mailbox: String,
}

// ── Slow-drive pacing ─────────────────────────────────────────────────────────

/// A .eml write that takes this long is not a normal write.
const SLOW_WRITE_MS: u64 = 2_000;
/// This many slow writes in a row means the drive, not one file.
const SLOW_STREAK: u32 = 3;
/// How long every in-flight task waits before its next fetch while the drive is struggling.
pub(crate) const SLOW_DRIVE_PAUSE_SECS: u64 = 30;

/// Shared across the run's tasks. The first fast write clears it.
// ponytail: one streak counter and a fixed pause; make the pause grow with the
// streak if 30s turns out too short on a drive that stays slow for minutes.
#[derive(Default)]
pub(crate) struct DrivePace {
    slow_streak: AtomicU32,
    last_slow_ms: AtomicU64,
}

impl DrivePace {
    fn record(&self, write_ms: u64) {
        if write_ms >= SLOW_WRITE_MS {
            self.last_slow_ms.store(write_ms, Ordering::Relaxed);
            self.slow_streak.fetch_add(1, Ordering::Relaxed);
        } else {
            self.slow_streak.store(0, Ordering::Relaxed);
        }
    }

    /// The last slow write's duration, once enough of them ran back to back.
    pub(crate) fn slow(&self) -> Option<u64> {
        if self.slow_streak.load(Ordering::Relaxed) >= SLOW_STREAK {
            Some(self.last_slow_ms.load(Ordering::Relaxed))
        } else {
            None
        }
    }
}

// ── Injected sinks and the run context ──────────────────────────────────────

/// The write gate a per-file disk write takes, same inner shape as
/// `vault_files::VaultGate` (so the daemon's `with_vault_write` adapter is
/// unchanged) but `Arc`-wrapped and `Send + Sync` instead of borrowed: the
/// fan-out below spawns each uid's work as its own tokio task (`JoinSet`) and
/// wraps the disk write itself in `spawn_blocking`, both of which require
/// `'static`, which a borrowed `&dyn Fn` cannot satisfy. `vault_files::VaultGate`
/// itself is written for the daemon's synchronous whole-vault walkers, called
/// once inside `handlers::common::blocking`, not for a function fanning out
/// many concurrent tokio tasks; reusing it as specified by the plan's Step 1
/// does not compile, so this is the minimal change that keeps its call shape.
pub type ArchiveGate = Arc<dyn Fn(&mut dyn FnMut() -> Result<(), String>) -> Result<(), String> + Send + Sync>;

/// The two points where the app and the daemon differ: how a progress event
/// reaches the UI and how a custody row gets recorded. `Arc`-wrapped for the
/// same `'static` reason as `ArchiveGate`, cloned once per spawned task rather
/// than re-taken by reference. The search index hears about each write from
/// the vault registry's change hook, so there is no nudge sink.
pub struct ArchiveSinks {
    pub emit: Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>,
    pub custody_append: Arc<dyn Fn(&str, &str, String) -> Result<usize, String> + Send + Sync>,
}

/// Everything the runner needs beyond the call's own arguments. `root` is
/// resolved once by the caller (the app's `vault::root(&app)` or the
/// daemon's `handlers::common::vault_root`); the runner itself never
/// resolves or falls back on a root.
pub struct ArchiveCtx {
    pub root: PathBuf,
    pub pool: Arc<ImapPool>,
    pub gate: ArchiveGate,
    pub sinks: ArchiveSinks,
    /// Every vault write here updates it (architecture.md "Writers update the
    /// database before replying"); its hook also nudges the search index.
    pub registry: Arc<VaultRegistry>,
}

// ── Core archive runner ───────────────────────────────────────────────────────

pub async fn run(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account_json: String,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    background: bool,
) -> Result<ArchiveProgress, String> {
    run_with_backup(ctx, account_id, account_json, mailbox, uids, cancel, None, None, true, "archive", background, None).await
}

pub async fn run_with_backup(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account_json: String,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    backup_path: Option<String>,
    account_email: Option<String>,
    // A backup run only ever fetches uids the local scan just proved absent, so
    // the per-message read_dir looking for a stale copy is pure disk cost on the
    // one path that can least afford it. The plain archive path passes true:
    // there a uid the user re-archives can well be on disk already.
    remove_existing: bool,
    // "archive" from a manual/daemon archive run, "backup" from backup.rs's
    // call (R3.2 / N3 - lets a listener take only its own event stream).
    operation: &'static str,
    // Fetch on the pool's background lane: a bulk or scheduled run (a
    // selection, a cleanup rule) whose five workers would otherwise
    // hold every priority session and queue the message the user clicks.
    // A save the user asked for right now stays on the priority lane.
    background: bool,
    // The daily download limit, for a run that is background work (a backup).
    // Looked at before the first message and then once per `check_every`
    // messages; when the day's allowance is spent the run stops the way a
    // cancel does, and `limit.hit()` tells the caller it was the limit (not
    // the user, and not the provider's own bandwidth cut-off) that ended it.
    // `None` (a manual archive) never stops for it.
    limit: Option<BackgroundLimit>,
) -> Result<ArchiveProgress, String> {
    let account:ImapConfig=serde_json::from_str(&account_json).map_err(|e|format!("Bad account JSON: {}",e))?;
    run_with_backup_config(ctx,account_id,account,mailbox,uids,cancel,backup_path,account_email,remove_existing,operation,background,limit,None).await.map(|(progress,_)|progress)
}

/// Typed daemon-worker entry point. Credentials stay in memory and never
/// require a new serialized account representation.
pub async fn run_config(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account: ImapConfig,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    background: bool,
    identity: crate::bulk_worker::Identity,
) -> Result<(ArchiveProgress, Vec<crate::bulk_worker::StoredProof>), String> {
    if !identity.matches_transport(&account) {
        return Err("errors.bulkIdentityChanged".into());
    }
    run_with_backup_config(
        ctx,
        account_id,
        account,
        mailbox,
        uids,
        cancel,
        None,
        None,
        true,
        "archive",
        background,
        None,
        Some(Arc::new(identity)),
    )
    .await
}

pub(crate) async fn run_with_backup_config(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account: ImapConfig,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    backup_path: Option<String>,
    account_email: Option<String>,
    remove_existing: bool,
    operation: &'static str,
    background: bool,
    limit: Option<BackgroundLimit>,
    identity:Option<Arc<crate::bulk_worker::Identity>>,
) -> Result<(ArchiveProgress,Vec<crate::bulk_worker::StoredProof>), String> {
    let mirror = backup_path.as_deref().zip(account_email.as_deref()).map(|(bp, addr)| {
        crate::maildir::mirror_cur(std::path::Path::new(bp), addr, &mailbox)
    }).transpose()?;
    let total = uids.len();
    info!("archive_emails: starting {} UIDs for account {}", total, account_id);

    emit(&ctx, ArchiveProgress {
        total, completed: 0, errors: 0, active: true, last_error: None, last_uid: None, gone: Vec::new(), external_copy_failures: 0, bandwidth_limited: false,
        slow_drive_ms: None, operation, account_id: account_id.clone(), mailbox: mailbox.clone(),
    });

    // An Outlook.com account signed in with Microsoft: its token carries Graph
    // scopes only, so every body comes from Graph by the uid's ledger id. IMAP
    // with that token fails every message (discussion 23). Four at a time:
    // Graph's per-mailbox concurrency limit, which answers a fifth with 429.
    // A session URL decides first, as `abd_worker::kind_of` does: a JMAP account
    // never takes the Graph path, whatever else its config says.
    let graph = (account.transport() == crate::imap::Transport::Graph).then(|| {
        let token = account.access_token.clone().unwrap_or_default();
        Arc::new(crate::graph::GraphClient::for_purpose(&token, "archive").for_account(&account.email))
    });
    // A JMAP account: every body comes from JMAP by the uid's ledger id, over
    // one session for the run (its own, like the JMAP send). A session that
    // will not open fails each message with the reason, never the run. Four
    // at a time, like Graph. Nothing to fetch opens no session.
    let jmap: Option<Result<Arc<crate::jmap::JmapClient>, String>> = if account.transport() == crate::imap::Transport::Jmap && !uids.is_empty() {
        Some(match account.jmap_auth() {
            None => Err(crate::jmap::JmapError::Unauthorized.to_string()),
            Some(auth) => {
                let url = account.jmap_session_url.clone().unwrap_or_default();
                let connect = crate::jmap::JmapClient::connect(url.trim(), auth, &account.email);
                crate::net_activity::with_purpose("archive", connect).await.map(Arc::new).map_err(|e| e.to_string())
            }
        })
    } else {
        None
    };
    let sem = Arc::new(Semaphore::new(if graph.is_some() || jmap.is_some() { 4 } else { 5 }));
    let completed = Arc::new(AtomicUsize::new(0));
    let errors = Arc::new(AtomicUsize::new(0));
    let bw_limited = Arc::new(AtomicBool::new(false));
    let ext_failures = Arc::new(AtomicUsize::new(0));
    // The server's own words for the last message that failed. Without it a
    // run that lost one message reports a count and nothing to act on.
    let last_err_msg: Arc<std::sync::Mutex<Option<String>>> = Arc::new(std::sync::Mutex::new(None));
    let gone: Arc<std::sync::Mutex<Vec<u32>>> = Arc::default();
    // How the backup drive is actually behaving, shared by every task in this run.
    let pace = Arc::new(DrivePace::default());
    // Messages that reached the fetch step, for the limit's every-N look.
    let started = Arc::new(AtomicUsize::new(0));
    let mut set: JoinSet<Option<serde_json::Value>> = JoinSet::new();

    // The IMAP pool lives on ctx (injected: the app's managed state or the
    // daemon's own pool, per caller).

    // One listing of the vault folder and one of its mirror for the whole run.
    if identity.is_some() {
        let (ctx,account,mailbox)=(ctx.clone(),account_id.clone(),mailbox.clone());
        tokio::task::spawn_blocking(move||ctx.registry.uid_sets(&ctx.root,&account,&mailbox).ok_or("errors.bulkIdentityUncertain".to_string())).await.map_err(|e|e.to_string())??;
    }
    // Looking every uid up again was a read_dir per message, the mirror's on the
    // external drive the run is already struggling to keep up with.
    // ponytail: a copy another writer lands mid-run is not in the listing, and
    // this run writes its own beside it under a second flag name.
    let (vault_listing, mirror_uids, id_ledger) = {
        let root = ctx.root.clone();
        let uses_graph = graph.is_some();
        let uses_jmap = jmap.is_some();
        let (acct, mbox) = (account_id.clone(), mailbox.clone());
        let mirror = mirror.clone();
        tokio::task::spawn_blocking(move || {
            let vault_listing: HashMap<u32, std::path::PathBuf> = if remove_existing {
                crate::message_store::raw_paths_at(&crate::message_store::mailbox_dir(&root, &acct, &mbox))
            } else {
                HashMap::new()
            };
            let mirror_uids: HashSet<u32> = mirror
                .map(|dir| crate::maildir::mirror_file_map(&dir).into_keys().collect())
                .unwrap_or_default();
            // Read-only: the listings allocate; a uid they never handed out
            // has no server id and fails on its own. A JMAP account reads its
            // own ledger (`jmap_id_map.json`), Outlook `graph_id_map.json`.
            let id_ledger = (uses_graph || uses_jmap).then(|| {
                let sidecar = crate::header_cache::sidecar_dir(&root, &acct, &mbox);
                crate::graph_ledger::load(&crate::graph_ledger::ledger_path(&sidecar, uses_jmap))
            });
            (vault_listing, mirror_uids, id_ledger)
        })
        .await
        .map_err(|e| format!("archive listing panicked: {}", e))?
    };

    for uid in uids {
        if cancel.load(Ordering::Relaxed) {
            warn!("archive_emails: cancelled before spawning UID {}", uid);
            break;
        }

        let sem = Arc::clone(&sem);
        let ctx = Arc::clone(&ctx);
        let account = account.clone();
        let account_id = account_id.clone();
        let mailbox = mailbox.clone();
        let completed = Arc::clone(&completed);
        let errors = Arc::clone(&errors);
        let cancel = Arc::clone(&cancel);
        let bw_limited = Arc::clone(&bw_limited);
        let bp = backup_path.clone();
        let ae = account_email.clone();
        let ext_failures = Arc::clone(&ext_failures);
        let last_err_msg = Arc::clone(&last_err_msg);
        let gone = Arc::clone(&gone);
        let pace = Arc::clone(&pace);
        let limit = limit.clone();
        let started = Arc::clone(&started);
        let listed = vault_listing.get(&uid).cloned();
        let in_mirror = mirror_uids.contains(&uid);
        let expected_identity=identity.clone();
        let ledger_id = |provider: &str| match &id_ledger {
            Some(Ok(ledger)) => ledger.get(&uid).cloned().filter(|id| {
                match expected_identity.as_deref() {
                    Some(crate::bulk_worker::Identity::Jmap{ids,..}) | Some(crate::bulk_worker::Identity::Graph{ids})=>ids.get(&uid)==Some(id),
                    _=>expected_identity.is_none(),
                }
            }).ok_or_else(|| {
                format!("Email UID {} is not in the {} listing; reopen the folder and try again", uid, provider)
            }),
            Some(Err(e)) => Err(e.clone()),
            None => Err(format!("Email UID {}: no {} listing", uid, provider)),
        };
        let graph_source = graph.clone().map(|client| (client, ledger_id("Outlook")));
        let jmap_source = jmap.clone().map(|client| (client, ledger_id("JMAP")));

        set.spawn(async move {
            let _permit = sem.acquire().await.unwrap();

            if cancel.load(Ordering::Relaxed) {
                return None;
            }

            // The daily limit. The look is two small reads, so it runs on a
            // blocking thread; the message that finds it spent is not fetched,
            // and setting `cancel` ends every sibling task the same way.
            if let Some(limit) = limit {
                let n = started.fetch_add(1, Ordering::Relaxed);
                if n % limit.check_every.max(1) == 0 {
                    let spent = tokio::task::spawn_blocking(move || limit.check()).await.ok().flatten();
                    if spent.is_some() {
                        cancel.store(true, Ordering::Relaxed);
                        warn!("archive_emails: daily download limit reached — stopping run");
                        return None;
                    }
                }
            }

            // The drive is struggling. Hammering it harder is how a backup ends
            // up dropping its sockets; back off, and say so instead of looking
            // frozen.
            if let Some(ms) = pace.slow() {
                let c = completed.load(Ordering::Relaxed);
                let e = errors.load(Ordering::Relaxed);
                emit(&ctx, ArchiveProgress {
                    total,
                    completed: c,
                    errors: e,
                    active: true,
                    last_error: None,
                    last_uid: None,
                    gone: Vec::new(),
                    external_copy_failures: ext_failures.load(Ordering::Relaxed),
                    bandwidth_limited: false,
                    slow_drive_ms: Some(ms),
                    operation, account_id: account_id.clone(), mailbox: mailbox.clone(),
                });
                tokio::time::sleep(std::time::Duration::from_secs(SLOW_DRIVE_PAUSE_SECS)).await;
                if cancel.load(Ordering::Relaxed) {
                    return None;
                }
            }

            match fetch_and_store(
                &ctx, &account_id, &account, &mailbox, uid, bp.as_deref(), ae.as_deref(),
                listed, in_mirror, &pace, background, graph_source, jmap_source, expected_identity.as_deref(),
            ).await {
                Ok(index_entry) => {
                    // Track external copy failures
                    if index_entry.get("_external_copy_failed").and_then(|v| v.as_bool()).unwrap_or(false) {
                        ext_failures.fetch_add(1, Ordering::Relaxed);
                    }
                    completed.fetch_add(1, Ordering::Relaxed);
                    let c = completed.load(Ordering::Relaxed);
                    let e = errors.load(Ordering::Relaxed);
                    let is_cancelled = cancel.load(Ordering::Relaxed);
                    emit(&ctx, ArchiveProgress {
                        total,
                        completed: c,
                        errors: e,
                        active: !is_cancelled && (c + e) < total,
                        last_error: None,
                        last_uid: Some(uid),
                        gone: Vec::new(),
                        external_copy_failures: ext_failures.load(Ordering::Relaxed),
                        bandwidth_limited: false,
                        slow_drive_ms: None,
                        operation, account_id: account_id.clone(), mailbox: mailbox.clone(),
                    });
                    Some(index_entry)
                }
                Err(last_error) => {
                    errors.fetch_add(1, Ordering::Relaxed);
                    warn!("archive_emails: UID {} failed: {:?}", uid, last_error);
                    if last_error == gone_error(uid) {
                        gone.lock().unwrap_or_else(|p| p.into_inner()).push(uid);
                    }
                    let is_bw = imap::is_bandwidth_limited(&last_error);
                    let last_error = if is_bw {
                        // Account is suspended server-side — stop the run instead of
                        // failing every remaining UID against a locked account.
                        cancel.store(true, Ordering::Relaxed);
                        bw_limited.store(true, Ordering::Relaxed);
                        warn!("archive_emails: bandwidth limit hit — stopping run");
                        "Daily download limit reached for this provider. Archiving stopped — run it again after the limit resets (usually within 1 hour, up to 24 hours). Already-archived emails are kept.".to_string()
                    } else {
                        last_error
                    };
                    if let Ok(mut slot) = last_err_msg.lock() {
                        *slot = Some(last_error.clone());
                    }
                    let c = completed.load(Ordering::Relaxed);
                    let e = errors.load(Ordering::Relaxed);
                    let is_cancelled = cancel.load(Ordering::Relaxed);
                    emit(&ctx, ArchiveProgress {
                        total,
                        completed: c,
                        errors: e,
                        active: !is_cancelled && (c + e) < total,
                        last_error: Some(last_error),
                        last_uid: None,
                        gone: Vec::new(),
                        external_copy_failures: ext_failures.load(Ordering::Relaxed),
                        // Per-event flag: true only for the error that hit the limit,
                        // so late in-flight failures can't overwrite the friendly message
                        bandwidth_limited: is_bw,
                        slow_drive_ms: None,
                        operation, account_id: account_id.clone(), mailbox: mailbox.clone(),
                    });
                    None
                }
            }
        });
    }

    // Collect index entries from completed tasks
    let mut stored=Vec::new();
    let mut index_entries: Vec<serde_json::Value> = Vec::new();
    while let Some(result) = set.join_next().await {
        if let Ok(Some(mut entry)) = result {
            if let Some(entry) = entry.as_object_mut() { entry.remove("_external_copy_error"); }
            if let Some(proof)=entry.as_object_mut().and_then(|entry|entry.remove("_bulkProof")) {
                if let Ok(proof)=serde_json::from_value::<crate::bulk_worker::StoredProof>(proof){stored.push(proof);}
            }
            index_entries.push(entry);
        }
    }

    // Record custody for every message this run stored. Sink-injected (Task
    // 3.2): the app's sink still bridges to the daemon over RPC
    // (`local_index_append`, the same method the frontend uses); the daemon's
    // own route (Task 3.4) does the upsert in-process. Either way the daemon
    // does the upsert and logs the uid-less entries it skips, so only the
    // count is reported here.
    let mut custody_saved=index_entries.is_empty();
    if !index_entries.is_empty() {
        let (ctx2, acct, mbx) = (Arc::clone(&ctx), account_id.clone(), mailbox.clone());
        // `written` counts entries handed to the sink, not entries actually
        // upserted: the daemon can skip uid-less ones (and logs the skips),
        // so this over-reports by that count. The plan authorised keeping it
        // this way (task-2.11 carry-in M7a) — only the request/reply shapes
        // are contract, not the log line's exact number.
        let written = index_entries.len();
        // An `else` on the match (task-2.11 carry-in M7b), not a
        // `String::new()` sentinel: a serialize failure and an empty entries
        // list must stay distinguishable even if the outer `is_empty` guard
        // above ever moves.
        match serde_json::to_string(&index_entries) {
            Ok(entries_json) => {
                // The sink itself does the blocking work (an RPC round trip in
                // the app, an in-process SQLite write in the daemon), never on
                // a tokio worker.
                match tokio::task::spawn_blocking(move || (ctx2.sinks.custody_append)(&acct, &mbx, entries_json))
                    .await
                {
                    Ok(Ok(saved)) => {custody_saved=saved==written;info!("archive_emails: recorded {} custody entries", written)},
                    Ok(Err(e)) => warn!("archive_emails: custody write failed: {}", e),
                    Err(e) => warn!("archive_emails: custody write panicked: {}", e),
                }
            }
            Err(e) => warn!("archive_emails: custody write failed: could not serialize {} entries: {}", written, e),
        }
    }

    let final_completed = completed.load(Ordering::Relaxed);
    let final_errors = errors.load(Ordering::Relaxed);
    let final_ext_failures = ext_failures.load(Ordering::Relaxed);

    info!(
        "archive_emails: done — {}/{} completed, {} errors, {} external copy failures",
        final_completed, total, final_errors, final_ext_failures
    );

    let bandwidth_limited = bw_limited.load(Ordering::Relaxed);
    let result = ArchiveProgress {
        total,
        completed: final_completed,
        errors: final_errors,
        active: false,
        last_error: if bandwidth_limited {
            Some("Daily download limit reached for this provider. Backup stopped — it will pick up where it left off after the limit resets (usually within 1 hour, up to 24 hours).".to_string())
        } else if final_errors > 0 {
            last_err_msg.lock().ok().and_then(|slot| slot.clone())
        } else {
            None
        },
        last_uid: None,
        gone: std::mem::take(&mut *gone.lock().unwrap_or_else(|p| p.into_inner())),
        external_copy_failures: final_ext_failures,
        bandwidth_limited,
        slow_drive_ms: None,
        operation, account_id: account_id.clone(), mailbox: mailbox.clone(),
    };

    emit(&ctx, result.clone());
    if !custody_saved {stored.clear();}
    Ok((result,stored))
}

/// `(sinks.emit)("archive-progress", ...)`, serializing the payload once
/// here instead of at every call site. A serialize failure (never observed
/// for this struct's field types) drops the event exactly as the original
/// `let _ = app_handle.emit(...)` silently dropped a Tauri emit failure:
/// a dropped progress frame does not fail the run.
pub(crate) fn emit(ctx: &ArchiveCtx, payload: ArchiveProgress) {
    if let Ok(value) = serde_json::to_value(&payload) {
        (ctx.sinks.emit)("archive-progress", value);
    }
}

// ── Per-email fetch + write ──────────────────────────────────────────────────

async fn fetch_and_store(
    ctx: &ArchiveCtx,
    account_id: &str,
    account: &ImapConfig,
    mailbox: &str,
    uid: u32,
    backup_path: Option<&str>,
    account_email: Option<&str>,
    // Where the run's listing saw a vault copy of this uid, when it was asked
    // to replace one.
    listed: Option<std::path::PathBuf>,
    // The run's mirror listing already holds this uid, under any name.
    in_mirror: bool,
    pace: &DrivePace,
    background: bool,
    // A Graph account's client and this uid's Graph id (or why it has none).
    graph: Option<(Arc<crate::graph::GraphClient>, Result<String, String>)>,
    // A JMAP account's session (or why it did not open) and this uid's JMAP
    // email id (or why it has none).
    jmap: Option<(Result<Arc<crate::jmap::JmapClient>, String>, Result<String, String>)>,
    identity:Option<&crate::bulk_worker::Identity>,
) -> Result<serde_json::Value, String> {
    let mirror_root = backup_path.map(std::path::PathBuf::from);
    let mirror = backup_path.zip(account_email).map(|(bp, addr)| {
        crate::maildir::mirror_cur(std::path::Path::new(bp), addr, mailbox)
    }).transpose()?;
    // The body and the server's flags, with the custody entry built from them
    // (`_external_copy_failed` is set once the copies are written).
    let fetched = async {
        Ok::<_, String>(match (graph, jmap) {
            (Some((client, id)), _) => {
                let raw = fetch_graph_mime(&client, &id?).await.map_err(|e| if e.contains("get_mime_content failed (404)") { gone_error(uid) } else { e })?;
                // Graph's MIME carries no flags; "archived" is added below.
                let entry = custody_entry_from_raw(uid, &raw, &[]);
                (raw, Vec::new(), entry)
            }
            (None, Some((client, id))) => {
                let client = client?;
                let (raw, flags) = fetch_jmap_body(&client, &id?, uid).await?;
                let entry = custody_entry_from_raw(uid, &raw, &flags);
                (raw, flags, entry)
            }
            (None, None) => match identity {
                Some(crate::bulk_worker::Identity::Imap{validity,message_ids})=>{
                    let raw=ctx.pool.run_read(account,false,|mut session| async move {
                        let raw=imap::abd_cmds::fetch_raw_identified(&mut session,mailbox,uid,*validity,message_ids.get(&uid).map(String::as_str)).await?.ok_or("errors.bulkIdentityUncertain")?;
                        Ok((raw,session,Some(mailbox.to_string())))
                    }).await?;
                    let entry=custody_entry_from_raw(uid,&raw.raw,&raw.flags);
                    (raw.raw,raw.flags,entry)
                }
                Some(_)=>return Err("errors.bulkIdentityChanged".into()),
                None=>fetch_imap(ctx, account, mailbox, uid, background).await?,
            },
        })
    }
    .await;
    // No answer from the server, and the vault holds the message: that copy is
    // archived. Never for a bulk job (`identity`), which deletes the server's
    // copy on the strength of this one.
    let (raw_bytes, server_flags, index_entry) = match fetched {
        Ok(fetched) => fetched,
        Err(e) if listed.is_some() && identity.is_none() => {
            let (root, acct, mbox) = (ctx.root.clone(), account_id.to_string(), mailbox.to_string());
            let copy = tokio::task::spawn_blocking(move || vault_copy(&root, &acct, &mbox, uid)).await.ok().flatten();
            let Some((raw, flags)) = copy else { return Err(e) };
            info!("archive_emails: UID {} archived from its vault copy: {}", uid, e);
            let entry = custody_entry_from_raw(uid, &raw, &flags);
            (raw, flags, entry)
        }
        Err(e) => return Err(e),
    };

    let to = StoreTo { mirror: mirror_root.zip(mirror), listed, in_mirror, replace: false };
    store_fetched(ctx, account_id, mailbox, uid, raw_bytes, server_flags, index_entry, to, pace, identity).await
}

/// Where a fetched message goes, and what is there already.
#[derive(Default)]
pub(crate) struct StoreTo {
    /// The backup location's root and the mailbox's message directory in it.
    pub mirror: Option<(PathBuf, PathBuf)>,
    /// A vault copy to take away before the write.
    pub listed: Option<PathBuf>,
    /// The backup location holds the uid already: nothing is written there.
    pub in_mirror: bool,
    /// The copies of this uid are damaged: each is taken away once the new one
    /// is written, never before.
    pub replace: bool,
}

/// Writes one message to the vault and then to the backup location.
pub(crate) async fn store_fetched(
    ctx: &ArchiveCtx,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    raw_bytes: Vec<u8>,
    server_flags: Vec<String>,
    mut index_entry: serde_json::Value,
    to: StoreTo,
    pace: &DrivePace,
    identity: Option<&crate::bulk_worker::Identity>,
) -> Result<serde_json::Value, String> {
    let StoreTo { mirror, listed, in_mirror, replace } = to;
    // The server's own read state, not a hardcoded "seen": this name is what
    // restore uploads, what the mirror copies, and what a vault row reads back.
    let flags = crate::vault_flags::store_flags(&server_flags);
    let root = ctx.root.clone();
    let raw_len = raw_bytes.len();
    let bound=identity.is_some();
    let sha256=bound.then(||crate::bulk_worker::bytes_hash(&raw_bytes));

    // Every fs call below is synchronous std::fs. On a runtime worker, an
    // external drive that Time Machine is reading blocks that worker — and with
    // five of them in flight the runtime stops polling the IMAP sockets, which
    // is how the provider comes to drop them mid-run. Do the disk work on the
    // blocking pool instead.
    let mailbox_owned = mailbox.to_string();
    let gate = Arc::clone(&ctx.gate);
    let registry = Arc::clone(&ctx.registry);
    let account_key = account_id.to_string();
    let (filename, raw_bytes, vault_ms, stored_proof) = tokio::task::spawn_blocking(
        move || -> Result<(String, Vec<u8>, u64, Option<crate::bulk_worker::StoredProof>), String> {
            // Each write is held under the gate across its `create_dir_all`
            // and the write itself, not merely checked before them (Phase 2
            // Task 2.6 review I1); the vault write and the mirror write take
            // it once each. `gate`'s inner `FnMut` returns
            // `Result<(), String>`, so this closure reports its findings by
            // writing into the three pre-declared variables below instead of
            // returning them, the same shape `vault_files::clear_cache` and
            // `migrate_json_to_eml` already use around their own per-file work.
            let mut filename = String::new();
            let mut stored_proof=None;

            let mut started = std::time::Instant::now();

            // The mailbox's registry lock first, then the gate (the lock
            // order), so a delete of this uid never lands between the write
            // and its row.
            registry.serialized(&account_key, &mailbox_owned, || gate(&mut || {
                crate::message_store::create_messages_dir(&root, &account_key, &mailbox_owned).map_err(|e| format!("mkdir: {}", e))?;

                let previous=if bound {
                    let name=registry.known(&account_key,&mailbox_owned,uid).ok_or("errors.bulkIdentityUncertain")?;
                    match name {
                        Some(name)=>{let path=crate::message_store::entry_path(&root,&account_key,&mailbox_owned,&name);
                            let previous=crate::message_store::read_path(&path).map_err(|_|"errors.bulkCopyChanged".to_string())?;
                            if previous!=raw_bytes{return Err("errors.bulkCopyChanged".into())}
                            Some(path)
                        }
                        None=>None,
                    }
                }else{
                    if let Some(listed)=&listed {crate::message_store::remove_listed(&root,&account_key,&mailbox_owned,uid,listed);}
                    None
                };

                if bound {
                    let target=crate::message_store::entry_path(&root,&account_key,&mailbox_owned,&crate::message_store::stored_name(&root,uid,&flags));
                    if target.exists() && crate::message_store::read_path(&target).map_err(|_|"errors.bulkCopyChanged".to_string())?!=raw_bytes{return Err("errors.bulkCopyChanged".into())}
                }
                let damaged = if replace { crate::message_store::raw_path(&root, &account_key, &mailbox_owned, uid) } else { None };
                // The vault copy's name, which the mirror copy below takes too.
                filename = crate::maildir::mirror_filename(uid, &flags);
                started = std::time::Instant::now();
                // Atomic: a kill (or a drive that vanishes) mid-write must not leave
                // a half file behind for the next run's resume scan to trust.
                let written = match crate::message_store::write_new(&root, &account_key, &mailbox_owned, uid, &raw_bytes, &flags, true) {
                    Ok(written) => written,
                    Err(e) => {
                        // The listed copy may already be gone: its row must not outlive it.
                        registry.invalidate(&account_key, &mailbox_owned);
                        return Err(format!("write .eml: {}", e));
                    }
                };
                if bound {
                    stored_proof=Some(crate::bulk_worker::StoredProof{uid,name:written.file_name().and_then(|n|n.to_str()).ok_or("errors.bulkCopyChanged")?.to_owned(),sha256:sha256.clone().ok_or("errors.bulkCopyChanged")?});
                    if let Some(previous)=previous.filter(|previous|previous!=&written){crate::message_store::remove_listed(&root,&account_key,&mailbox_owned,uid,&previous);}
                }
                // A record's blob lies elsewhere and other records may share it.
                if let Some(old) = damaged.filter(|old| *old != written && old.parent() == written.parent()) {
                    let _ = std::fs::remove_file(old);
                }
                registry.upsert(&account_key, &mailbox_owned, uid, &written);
                Ok(())
            }))?;

            Ok((filename, raw_bytes, started.elapsed().as_millis() as u64, stored_proof))
        },
    )
    .await
    .map_err(|e| format!("store UID {} panicked: {}", uid, e))??;

    // The local write completed and every local lock has returned. Hold only
    // root exclusion across the external write, and wait for it only so long:
    // the message is saved, and a backup folder that hangs inside a system
    // call would hold this run's five workers for good.
    let started = std::time::Instant::now();
    let mut external_copy_error = None;
    if let Some((mirror_root, backup_dir)) = mirror {
        let copy = tokio::task::spawn_blocking(move || {
            crate::mirror_mutation::mutate_at(&mirror_root, &backup_dir, |backup_dir| {
                std::fs::create_dir_all(backup_dir).map_err(|e| format!("external mkdir failed: {e}"))?;
                let damaged = if replace { crate::maildir::mirror_file_map(backup_dir).remove(&uid) } else { None };
                if !in_mirror {
                    crate::fsx::write_atomic(&backup_dir.join(&filename), &raw_bytes)
                        .map_err(|e| format!("external copy failed: {e}"))?;
                }
                if let Some(old) = damaged.filter(|old| *old != backup_dir.join(&filename)) {
                    let _ = std::fs::remove_file(old);
                }
                Ok(())
            })
        });
        let copied = match tokio::time::timeout(crate::mirror_mutation::UNIT_LIMIT, copy).await {
            Ok(done) => done.map_err(|e| format!("external copy panicked: {e}")).and_then(|r| r),
            Err(_) => Err("Backup folder is not responding".to_string()),
        };
        if let Err(e) = copied {
            warn!("archive_emails: external copy refused for UID {}: {}", uid, e);
            external_copy_error = Some(e);
        }
    }
    // Both writes together: the mirror is the external drive, and how long the
    // pair takes is the only honest reading of how the drive the user is
    // backing up to is actually behaving.
    let write_ms = vault_ms + started.elapsed().as_millis() as u64;

    pace.record(write_ms);
    if write_ms >= SLOW_WRITE_MS {
        info!("archive_emails: slow write for UID {} — {} ms", uid, write_ms);
    }

    info!("archive_emails: stored UID {} ({} bytes{})", uid, raw_len,
        if external_copy_error.is_some() { ", external copy FAILED" } else { "" });

    if let Some(proof)=stored_proof {index_entry["_bulkProof"]=serde_json::to_value(proof).map_err(|e|e.to_string())?;}
    index_entry["_external_copy_failed"] = serde_json::Value::Bool(external_copy_error.is_some());
    // For the caller only: never kept with the entry.
    if let Some(error) = external_copy_error {
        index_entry["_external_copy_error"] = error.into();
    }
    Ok(index_entry)
}

/// The one fetch failure that proves the message is not there: the server
/// answered, and does not hold it.
fn gone_error(uid: u32) -> String {
    format!("Email UID {} not found", uid)
}

/// `uid`'s copy in the vault folder (a message opened or downloaded ahead) and
/// its flags; `None` when there is none, or it does not read.
fn vault_copy(root: &std::path::Path, account_id: &str, mailbox: &str, uid: u32) -> Option<(Vec<u8>, Vec<String>)> {
    let path = crate::message_store::flag_paths(root, account_id, mailbox).remove(&uid)?;
    let raw = crate::message_store::read_path(&path).ok().filter(|raw| !raw.is_empty())?;
    let flags = crate::message_store::record_flags_at(&path)
        .unwrap_or_else(|| crate::maildir::parse_flags_from_filename(&path.file_name().unwrap_or_default().to_string_lossy()));
    Some((raw, flags))
}

/// One body over IMAP on the run's lane: the raw bytes, the server's flags,
/// and the custody entry from the server's envelope.
async fn fetch_imap(
    ctx: &ArchiveCtx,
    account: &ImapConfig,
    mailbox: &str,
    uid: u32,
    background: bool,
) -> Result<(Vec<u8>, Vec<String>, serde_json::Value), String> {
    use base64::Engine;

    // `run_read` asks once more on a new connection when the pooled one turns
    // out to be dead, as opening a message does.
    // Bounded: a socket the server (or a NAT) dropped while a slow disk held
    // this worker never answers, and an unbounded await here is what locks a
    // whole backup up with nothing logged.
    let email = ctx
        .pool
        .run_read(account, !background, |mut session| async move {
            let email = imap::bounded(&format!("UID FETCH {}", uid), 60, imap::fetch_email_by_uid(&mut session, mailbox, uid)).await?;
            Ok((email, session, Some(mailbox.to_string())))
        })
        .await
        .map_err(|e| format!("IMAP fetch failed: {}", e))?;

    let email = email.ok_or_else(|| gone_error(uid))?;

    let raw_bytes = base64::engine::general_purpose::STANDARD
        .decode(&email.raw_source)
        .map_err(|e| format!("base64 decode: {}", e))?;

    // Parse In-Reply-To and References from raw email for threading
    let (in_reply_to, references) = parse_threading_headers(&raw_bytes);

    // Generate snippet from text body
    let snippet = crate::vault_eml::preview_snippet(email.text.as_deref(), email.html.as_deref());

    let index_entry = serde_json::json!({
        "uid": email.uid,
        "from": { "address": email.from.address, "name": email.from.name },
        "to": email.to.iter().map(|a| serde_json::json!({ "address": a.address, "name": a.name })).collect::<Vec<_>>(),
        "subject": email.subject,
        "date": email.date,
        "flags": email.flags,
        "has_attachments": email.has_attachments,
        "message_id": email.message_id,
        "in_reply_to": in_reply_to,
        "references": references,
        "snippet": snippet,
        "source": "local",
        "_external_copy_failed": false,
    });
    Ok((raw_bytes, email.flags, index_entry))
}

/// One body from Graph, waiting out a 429 twice: throttling is the one
/// failure that waiting cures, and other Graph work in the app shares the
/// mailbox's budget. The wait is clamped like `graph.rs`'s `retry_after_secs`.
/// A 429 that outlasts the retries is reported without Graph's body: its
/// "ApplicationThrottled" would read as the provider's daily download limit
/// (`imap::is_bandwidth_limited`) and stop the whole run for hours over a
/// concurrency limit that clears in seconds. Bounded like the IMAP fetch.
async fn fetch_graph_mime(client: &crate::graph::GraphClient, id: &str) -> Result<Vec<u8>, String> {
    let mut attempt = 0;
    loop {
        let result = tokio::time::timeout(std::time::Duration::from_secs(120), client.get_mime_content(id))
            .await
            .unwrap_or_else(|_| Err("Graph get_mime_content timed out after 120s".to_string()));
        match result {
            Err(e) if e.contains("(429:") => {
                if attempt == 2 {
                    return Err("Graph fetch failed: Microsoft asked to slow down (429); archive the rest again in a minute".to_string());
                }
                attempt += 1;
                let wait = e
                    .split("retry_after=")
                    .nth(1)
                    .and_then(|r| r.split(')').next())
                    .and_then(|n| n.parse::<u64>().ok())
                    .unwrap_or(1)
                    .clamp(1, 5);
                warn!("archive_emails: Graph answered 429, retrying in {}s", wait);
                tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
            }
            other => return other.map_err(|e| format!("Graph fetch failed: {}", e)),
        }
    }
}

/// One body from JMAP: the email's blob, and its keywords as IMAP flags. The
/// client bounds every request itself (60 s per API call, a read-idle bound
/// on the download).
async fn fetch_jmap_body(client: &crate::jmap::JmapClient, id: &str, uid: u32) -> Result<(Vec<u8>, Vec<String>), String> {
    let got = client
        .get_emails(&[id.to_string()], &["id", "blobId", "keywords"])
        .await
        .map_err(|e| format!("JMAP fetch failed: {}", e))?;
    let email = got
        .list
        .into_iter()
        .find(|e| e["id"].as_str() == Some(id))
        .ok_or_else(|| gone_error(uid))?;
    let blob = email["blobId"].as_str().ok_or_else(|| "JMAP fetch failed: Email/get without blobId".to_string())?;
    let raw = client.download(blob).await.map_err(|e| format!("JMAP fetch failed: {}", e))?;
    Ok((raw, crate::jmap::headers::keywords_to_flags(&email["keywords"])))
}

// ── One fetched body into the vault, as archived ─────────────────────────────

/// The custody entry `fetch_and_store` builds for a message, from its raw
/// bytes: the same key set, so a job that never saw the server's envelope
/// (Graph MIME, a sibling copy read back from the vault) files the same row.
/// A message `mailparse` cannot read still gets a row from its uid and flags.
pub fn custody_entry_from_raw(uid: u32, raw: &[u8], flags: &[String]) -> serde_json::Value {
    let (in_reply_to, references) = parse_threading_headers(raw);
    match crate::vault_eml::parse_eml_bytes(raw, uid, Vec::new()) {
        Ok(p) => serde_json::json!({
            "uid": uid,
            "from": { "address": p.from.address, "name": p.from.name },
            "to": p.to.iter().map(|a| serde_json::json!({ "address": a.address, "name": a.name })).collect::<Vec<_>>(),
            "subject": p.subject,
            "date": p.date,
            "flags": flags,
            "has_attachments": p.has_attachments,
            "message_id": p.message_id,
            "in_reply_to": in_reply_to,
            "references": references,
            "snippet": crate::vault_eml::preview_snippet(p.text.as_deref(), p.html.as_deref()),
            "source": "local",
            "_external_copy_failed": false,
        }),
        Err(_) => serde_json::json!({
            "uid": uid,
            "from": { "address": "", "name": null },
            "to": [],
            "subject": "(No Subject)",
            "date": null,
            "flags": flags,
            "has_attachments": false,
            "message_id": crate::maildir::message_id_in(raw),
            "in_reply_to": in_reply_to,
            "references": references,
            "snippet": "",
            "source": "local",
            "_external_copy_failed": false,
        }),
    }
}

/// Store one fetched body into the vault as an ARCHIVED copy (`A` in the name,
/// plus whatever the server's flags add) and return where it landed, with the
/// custody entry for it. The caller (the Archive & delete job) adds the path
/// to its folder listing, and appends the entry to custody itself.
///
/// Never overwrites an archived copy: if one is already there (found under the
/// mailbox lock, whatever the caller's listing said) its path comes back and
/// nothing is written. The outcome says which: `Wrote`, or found with the very
/// bytes fetched (`FoundSame`, proof it is this message) or with other bytes
/// (`FoundDifferent`, proof of nothing: uids are per generation). A
/// working-cache copy of the uid (no `A`) is replaced, and its file removed,
/// so the folder never holds two files for one uid.
///
/// Built on `vault_files::store` under the mailbox lock and the write gate,
/// on the blocking pool (the lock order `fetch_and_store` uses). The mailbox
/// is verified in the registry first, outside the lock, so `store` finds the
/// uid's stale file from the registry and does not list the directory once per
/// message: a 300k folder pass stays linear.
pub async fn store_archived(
    ctx: &ArchiveCtx,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    raw: Vec<u8>,
    imap_flags: &[String],
    _listed_archived: bool,
) -> Result<(std::path::PathBuf, serde_json::Value, crate::abd::StoreOutcome), String> {
    use crate::abd::StoreOutcome;
    let root = ctx.root.clone();
    let gate = Arc::clone(&ctx.gate);
    let registry = Arc::clone(&ctx.registry);
    let (account_key, mailbox_owned) = (account_id.to_string(), mailbox.to_string());
    let flags = crate::vault_flags::store_flags(imap_flags);
    let server_flags: Vec<String> = imap_flags.to_vec();

    tokio::task::spawn_blocking(move || -> Result<(std::path::PathBuf, serde_json::Value, StoreOutcome), String> {
        let entry = custody_entry_from_raw(uid, &raw, &server_flags);

        // Verify the mailbox in the registry before the lock: the verification
        // takes the same lock, and the lock is not reentrant. The answer is
        // not used; a `None` (cannot be verified) only means `store` scans.
        let _ = registry.resolve(&root, &account_key, &mailbox_owned, uid);

        let mut written: Option<(std::path::PathBuf, StoreOutcome)> = None;
        registry.serialized(&account_key, &mailbox_owned, || {
            gate(&mut || {
                // An archived copy already there is the one to keep.
                let existing = match registry.known(&account_key, &mailbox_owned, uid) {
                    Some(Some(name)) => Some(name).filter(|n| crate::message_store::is_archived_entry(&root, &account_key, &mailbox_owned, n)),
                    Some(None) => None,
                    None => crate::message_store::archived_name(&root, &account_key, &mailbox_owned, uid),
                };
                if let Some(name) = existing {
                    let path = crate::message_store::entry_path(&root, &account_key, &mailbox_owned, &name);
                    // Read under the lock: the comparison is about this file
                    // (a record's bytes are its blob's).
                    let same = crate::message_store::read_path(&path).map_or(false, |held| held == raw);
                    let outcome = if same { StoreOutcome::FoundSame } else { StoreOutcome::FoundDifferent };
                    written = Some((path, outcome));
                    return Ok(());
                }
                vault_files::store(&registry, &root, &account_key, &mailbox_owned, uid, &raw, &flags, true)?;
                let name = crate::message_store::stored_name(&root, uid, &flags);
                written = Some((crate::message_store::entry_path(&root, &account_key, &mailbox_owned, &name), StoreOutcome::Wrote));
                Ok(())
            })
        })?;
        let (path, outcome) = written.ok_or_else(|| format!("store UID {uid}: the write gate ran nothing"))?;
        Ok((path, entry, outcome))
    })
    .await
    .map_err(|e| format!("store UID {uid} panicked: {e}"))?
}

/// Extract In-Reply-To and References headers from raw email bytes for threading
fn parse_threading_headers(raw: &[u8]) -> (Option<String>, Option<Vec<String>>) {
    let raw_str = String::from_utf8_lossy(raw);
    // Only look at headers (before first blank line)
    let header_section = raw_str.split("\r\n\r\n").next()
        .or_else(|| raw_str.split("\n\n").next())
        .unwrap_or(&raw_str);
    let field = |name| crate::imap::header_value_start(header_section, name);

    let in_reply_to = field("In-Reply-To")
        .and_then(|idx| {
            let after = &header_section[idx..];
            let start = after.find('<')?;
            let end = after[start..].find('>')? + start;
            Some(after[start..=end].trim().to_string())
        });

    let references = field("References")
        .map(|idx| {
            let after = &header_section[idx..];
            let mut refs = Vec::new();
            let mut start = None;
            for (i, ch) in after.char_indices() {
                match ch {
                    '<' => start = Some(i),
                    '>' => {
                        if let Some(s) = start {
                            refs.push(after[s..=i].trim().to_string());
                            start = None;
                        }
                    }
                    '\n' if !matches!(after.as_bytes().get(i + 1), Some(b' ' | b'\t')) => break,
                    _ => {}
                }
            }
            refs
        })
        .filter(|r| !r.is_empty());

    (in_reply_to, references)
}

// ── Bulk delete runner ──────────────────────────────────────────────────────

pub async fn bulk_delete(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account_json: String,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
) -> Result<(ArchiveProgress, Vec<u32>), String> {
    bulk_delete_bound(ctx, account_id, account_json, mailbox, uids, cancel, None).await
}

/// The user bulk worker binds UIDVALIDITY on every deletion connection,
/// including a fresh session after the pool retries a dead socket.
pub async fn bulk_delete_bound(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account_json: String,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    expected_validity: Option<u32>,
) -> Result<(ArchiveProgress, Vec<u32>), String> {
    let account: ImapConfig =
        serde_json::from_str(&account_json).map_err(|e| format!("Bad account JSON: {}", e))?;
    bulk_delete_config(
        ctx,
        account_id,
        account,
        mailbox,
        uids,
        cancel,
        expected_validity,
        None,
    )
    .await
}

pub async fn bulk_delete_config(
    ctx: Arc<ArchiveCtx>,
    account_id: String,
    account: ImapConfig,
    mailbox: String,
    uids: Vec<u32>,
    cancel: Arc<AtomicBool>,
    expected_validity: Option<u32>,
    expected_ids: Option<std::collections::HashMap<u32, String>>,
) -> Result<(ArchiveProgress, Vec<u32>), String> {
    let total = uids.len();
    info!("bulk_delete: starting {} UIDs for account {}", total, account_id);


    (ctx.sinks.emit)("bulk-operation-progress", serde_json::json!({
        "phase": "delete",
        "total": total,
        "completed": 0,
        "errors": 0,
        "active": true,
    }));

    let sem = Arc::new(Semaphore::new(5));
    let completed = Arc::new(AtomicUsize::new(0));
    let errors = Arc::new(AtomicUsize::new(0));
    // The uids the server actually lost, for the caller to record.
    let deleted = Arc::new(std::sync::Mutex::new(Vec::<u32>::new()));
    let mut set: JoinSet<()> = JoinSet::new();

    for uid in uids {
        if cancel.load(Ordering::Relaxed) {
            warn!("bulk_delete: cancelled before spawning UID {}", uid);
            break;
        }

        let sem = Arc::clone(&sem);
        let ctx = Arc::clone(&ctx);
        let account = account.clone();
        let mailbox = mailbox.clone();
        let completed = Arc::clone(&completed);
        let errors = Arc::clone(&errors);
        let deleted = Arc::clone(&deleted);
        let cancel = Arc::clone(&cancel);

        let expected_id=expected_ids.as_ref().and_then(|ids|ids.get(&uid)).cloned();
        set.spawn(async move {
            let _permit = sem.acquire().await.unwrap();

            if cancel.load(Ordering::Relaxed) {
                return;
            }

            let result = delete_single_email(&ctx.pool, &account, &mailbox, uid, expected_validity,expected_id.as_deref()).await;

            if result.is_ok() {
                deleted.lock().unwrap_or_else(|p| p.into_inner()).push(uid);
                completed.fetch_add(1, Ordering::Relaxed);
            } else {
                errors.fetch_add(1, Ordering::Relaxed);
                warn!("bulk_delete: UID {} failed: {:?}", uid, result.err());
            }

            let c = completed.load(Ordering::Relaxed);
            let e = errors.load(Ordering::Relaxed);
            let is_cancelled = cancel.load(Ordering::Relaxed);
            (ctx.sinks.emit)("bulk-operation-progress", serde_json::json!({
                "phase": "delete",
                "total": total,
                "completed": c,
                "errors": e,
                "active": !is_cancelled && (c + e) < total,
            }));
        });
    }

    while set.join_next().await.is_some() {}

    let final_completed = completed.load(Ordering::Relaxed);
    let final_errors = errors.load(Ordering::Relaxed);

    info!("bulk_delete: done — {}/{} deleted, {} errors", final_completed, total, final_errors);

    let deleted = std::mem::take(&mut *deleted.lock().unwrap_or_else(|p| p.into_inner()));
    Ok((ArchiveProgress {
        total,
        completed: final_completed,
        errors: final_errors,
        active: false,
        last_error: None,
        last_uid: None,
        gone: Vec::new(),
        external_copy_failures: 0,
        bandwidth_limited: false,
        slow_drive_ms: None,
        // Its own reply, not the "archive-progress" event stream (it emits
        // "bulk-operation-progress", decision 6, untouched) - a distinct
        // label so a future reader can't mistake this reply for an archive
        // run's. Matches the cancel registry's "bulk_delete" key (Task 3.4).
        operation: "bulk_delete", account_id: account_id.clone(), mailbox: mailbox.clone(),
    }, deleted))
}

async fn delete_single_email(
    pool: &ImapPool,
    account: &ImapConfig,
    mailbox: &str,
    uid: u32,
    expected_validity: Option<u32>,
    expected_id: Option<&str>,
) -> Result<(), String> {
    // Retries once on a fresh connection when the pooled socket turns out to
    // have died while idle — the same one-line failure that made a single
    // delete look like a message resurrecting itself, except here it costs one
    // uid out of a bulk run and is reported as an error count nobody can act
    // on. See ImapPool::run_uid_delete for why re-sending this is safe.
    // Background lane: the only caller is a bulk run (BulkOperationManager),
    // whose five workers would otherwise queue the message the user clicks.
    pool.run_uid_delete(account, false, |mut session| async move {
        if let Some(validity) = expected_validity {
            let actual = imap::abd_cmds::uid_validity(&mut session, mailbox).await?;
            if actual != Some(validity) {
                return Err("errors.bulkIdentityChanged".into());
            }
            if let Some(expected) = expected_id {
                let current = imap::abd_cmds::message_ids(&mut session, mailbox, &[uid]).await?;
                if let Some((_, id)) = current.into_iter().find(|(u, _)| *u == uid) {
                    if id
                        .as_deref()
                        .map(crate::maildir::normalize_message_id)
                        .as_deref()
                        != Some(crate::maildir::normalize_message_id(expected).as_str())
                    {
                        return Err("errors.bulkIdentityChanged".into());
                    }
                } else {
                    return Ok(((), session, Some(mailbox.to_string())));
                }
            }
            let caps = imap::abd_cmds::capabilities(&mut session).await?;
            // Gmail: through Trash, so All Mail loses it too (`purge_exact`).
            imap::abd_cmds::purge_exact(&mut session, mailbox, &[uid], caps, Some(validity)).await?;
            // A Gmail purge ends with Trash selected.
            let selected = (!caps.gmail_ext).then(|| mailbox.to_string());
            return Ok(((), session, selected));
        } else {
            // Preserve the legacy route's capability/fallback contract.
            let has_uidplus = pool.has_capability(account, "UIDPLUS").await;
            imap::delete_email(&mut session, mailbox, uid, true, has_uidplus).await?;
        }
        Ok(((), session, None))
    })
    .await
}

/// `delete_single_email`'s identity-bound delete for several uids of one
/// folder, on one session: one SELECT that must report `validity`, one
/// Message-ID read of every uid under that same generation, then one exact
/// `UID STORE`/`UID EXPUNGE` (UIDPLUS) of the uids still holding the expected
/// message; on Gmail, outside Trash and Spam, a move through Trash and the
/// exact expunge there (`abd_cmds::purge_exact`). Per uid, the same rule as the single delete:
/// - present with the expected Message-ID (or none expected): deleted;
/// - present with another Message-ID: left alone, not in the answer;
/// - absent from this generation: already gone, so in the answer, nothing sent.
///
/// Answers the uids the server no longer holds. A repeat after a dead socket
/// re-reads first, so a uid the first attempt removed answers as absent.
pub async fn delete_exact_batch(
    pool: &ImapPool,
    account: &ImapConfig,
    mailbox: &str,
    uids: &[u32],
    validity: u32,
    expected_ids: &HashMap<u32, String>,
) -> Result<Vec<u32>, String> {
    if uids.is_empty() {
        return Ok(vec![]);
    }
    let outcome = pool
        .run_uid_delete(account, false, |mut session| async move {
            // A changed generation is an answer, not a broken session: it
            // goes back to the pool (an `Err` here would discard it).
            let actual = imap::abd_cmds::uid_validity(&mut session, mailbox).await?;
            if actual != Some(validity) {
                return Ok((Err("errors.bulkIdentityChanged".to_string()), session, Some(mailbox.to_string())));
            }
            let (fetched_in, current) = imap::abd_cmds::message_ids_in_generation(&mut session, mailbox, uids).await?;
            if fetched_in != Some(validity) {
                return Ok((Err("errors.bulkIdentityChanged".to_string()), session, Some(mailbox.to_string())));
            }
            let held: HashMap<u32, Option<String>> = current
                .into_iter()
                .filter(|(uid, _)| uids.contains(uid))
                .map(|(uid, id)| (uid, id.as_deref().map(crate::maildir::normalize_message_id)))
                .collect();
            let mut gone = vec![];
            let mut send = vec![];
            for uid in uids {
                match held.get(uid) {
                    None => gone.push(*uid),
                    Some(id) => {
                        let expected = expected_ids.get(uid).map(|id| crate::maildir::normalize_message_id(id));
                        if expected.is_none_or(|expected| id.as_deref() == Some(expected.as_str())) {
                            send.push(*uid);
                        } else {
                            warn!("bulk_delete: UID {} holds another message; left alone", uid);
                        }
                    }
                }
            }
            let mut selected = Some(mailbox.to_string());
            if !send.is_empty() {
                let caps = imap::abd_cmds::capabilities(&mut session).await?;
                // Gmail: through Trash, so All Mail loses it too; a label
                // twin named later in the same purge then reads as absent
                // under this generation, which is gone (`purge_exact`).
                imap::abd_cmds::purge_exact(&mut session, mailbox, &send, caps, Some(validity)).await?;
                if caps.gmail_ext {
                    selected = None;
                }
            }
            gone.extend(send);
            Ok((Ok(gone), session, selected))
        })
        .await?;
    outcome
}

#[cfg(test)]
mod tests {
    use super::{DrivePace, SLOW_WRITE_MS};

    #[test]
    fn three_slow_writes_report_the_drive_as_slow() {
        let pace = DrivePace::default();
        pace.record(5_000);
        pace.record(4_000);
        assert_eq!(pace.slow(), None, "two slow writes is a file, not a drive");
        pace.record(3_000);
        assert_eq!(pace.slow(), Some(3_000), "the last slow write's duration is reported");
    }

    #[test]
    fn a_fast_write_clears_the_streak() {
        let pace = DrivePace::default();
        pace.record(5_000);
        pace.record(5_000);
        pace.record(10);
        assert_eq!(pace.slow(), None);
        pace.record(5_000);
        pace.record(5_000);
        assert_eq!(pace.slow(), None, "the streak restarted from the fast write");
    }

    #[test]
    fn a_fast_write_after_a_slow_run_clears_it_again() {
        let pace = DrivePace::default();
        for _ in 0..5 {
            pace.record(9_000);
        }
        assert_eq!(pace.slow(), Some(9_000));
        pace.record(0);
        assert_eq!(pace.slow(), None);
    }

    #[test]
    fn a_write_exactly_at_the_threshold_counts_as_slow() {
        let pace = DrivePace::default();
        for _ in 0..3 {
            pace.record(SLOW_WRITE_MS);
        }
        assert_eq!(pace.slow(), Some(SLOW_WRITE_MS));
    }
}

#[cfg(test)]
mod threading_header_tests {
    use super::parse_threading_headers;

    // A DKIM-Signature's `h=` tag names the signed headers with colons; an
    // unanchored search took "In-Reply-To:" there for the header itself.
    #[test]
    fn threading_headers_named_inside_a_dkim_signature_are_ignored() {
        let raw = b"DKIM-Signature: v=1; h=From:In-Reply-To:References; b=<sig@x>\r\nFrom: a@a.test\r\nSubject: hi\r\n\r\nbody";
        assert_eq!(parse_threading_headers(raw), (None, None));
        let raw = b"DKIM-Signature: v=1; h=From:In-Reply-To:References; b=<sig@x>\r\nIn-Reply-To: <p@a.test>\r\nReferences: <r@a.test> <p@a.test>\r\n\r\nbody";
        assert_eq!(parse_threading_headers(raw), (Some("<p@a.test>".into()), Some(vec!["<r@a.test>".into(), "<p@a.test>".into()])));
    }
}
