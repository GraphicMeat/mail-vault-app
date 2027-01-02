//! The IMAP backup runner (Phase 3 remainder, Task 1), ported from
//! `src-tauri/src/backup.rs`'s `run_account_backup` + `run_imap_backup_inner`
//! (lines 604-940 at port time) — same injected-sink shape Phase 3 already
//! used for `mailvault_core::archive`. The caller builds an `Arc<ArchiveCtx>`
//! (root, pool, gate, sinks) exactly as it would for a manual archive run and
//! hands it in here too: the per-message fetch/store step this run delegates
//! to (`archive::run_with_backup`) needs one, and reusing the caller's own
//! avoids two sources of truth for the vault root and pool that could drift
//! apart (backup would then compute `missing` against one `cur/` while the
//! fetch step writes into another).
//!
//! What did NOT move here: `resolve_backup_path`/`release_backup_path`
//! (security-scoped bookmark resolution — a Rust/platform-integration concern
//! that stays with `external_location.rs`, shell-permanent per `main.rs`'s
//! module-list comment). Every function below that used to take a
//! `tauri::AppHandle` and resolve its own bookmark instead takes an
//! already-resolved `mirror_root: Option<&Path>` — the caller (daemon RPC
//! handler today, eventually the Tauri command that still owns the bookmark)
//! resolves it first, same convention `BackupRunContext::mirror_root` and
//! `vault_flags`'s `mirrorRoot` param already use.
//!
//! The Graph/Outlook backup path (`run_graph_account`, ported from
//! `run_graph_backup`, `src-tauri/src/backup.rs:1131-1404`) followed in Task 2,
//! reusing this file's shared uid-scanning helpers below. Its own header
//! comment (above `run_graph_account`) covers what that port changed. A JMAP
//! account runs `run_jmap_account`, the same shape over the JMAP ledger and
//! blob downloads (its header comment says what differs).
//!
//! The read-state catch-up this run does once per folder
//! (`backup.rs:850-886`'s `vault_apply_flags` daemon-RPC bridge) is now an
//! injected in-process closure (`BackupRunContext::apply_flags`) instead: the
//! daemon wires it straight to `handlers::vault_flags::apply_flags`, no RPC
//! round trip against itself.
//!
//! Task 3 ports the three remaining app-side entry points: `get_backup_status`
//! (the compare-with-server status view, `AccountBackupStatus`/
//! `FolderBackupStatus`), `purge_backup_files` (already private-ported above
//! for `drain_purge_queue`'s own use — now also exposed as the read/write
//! `backup_purge_uids` RPC needs, including `queue_purge`, the one write-side
//! helper of the pending-purge queue this file hadn't needed until now), and
//! `scan_uids` (the mirror-membership check `backup_scan_uids` exposes to the
//! UI). None of the three is long-running like the account backup run above,
//! so their daemon RPC handlers are ordinary blocking-style async handlers —
//! no `tokio::spawn`/fire-and-forget.
//!
//! `get_backup_status`'s external-location enrichment (`external_status`/
//! `external_error` on `AccountBackupStatus`) is the one field pair this port
//! cannot compute itself, for the same bookmark reason as above: the daemon
//! has no bookmark API (`main.rs`'s `VaultLocationInfo` doc comment makes the
//! identical trade-off for `vault_get_status`). The caller passes them
//! through as already-known strings; `get_backup_status` only sets them when
//! given.

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tracing::{info, warn};

use crate::archive::{self, ArchiveCtx};
use crate::imap::{self, ImapConfig, ImapPool};
use crate::net_activity;
use crate::transfer_limits::BackgroundLimit;
use crate::vault_flags::{Applied, FlagChange};
use crate::vault_registry::VaultRegistry;

mod coverage;
mod folder;
mod plan;

pub use coverage::{coverage_of, uncopied_emails, CoverageTotals, Unique};
use coverage::{why_not_copied, Coverage, Entry, FolderCopies, Tally};
pub use plan::BackupPlan;

// ── Event payload ────────────────────────────────────────────────────────────
//
// Field-for-field with the app's `backup.rs:44-57` `BackupProgress` — no
// `rename_all` here (unlike `archive::ArchiveProgress`), matching today's
// wire shape exactly: JS reads these as snake_case and this port must not
// change that.

#[derive(Clone, Serialize, Debug)]
pub struct BackupProgress {
    pub account_id: String,
    pub folder: String,
    pub total_folders: usize,
    pub completed_folders: usize,
    pub total_emails: usize,
    pub completed_emails: usize,
    pub errors: usize,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub missing_in_folder: usize,
    /// While `folder`'s vault copies are verified against the backup folder:
    /// how many of them are, of how many. Both 0 at any other time.
    #[serde(default)]
    pub checked_in_folder: usize,
    #[serde(default)]
    pub to_check_in_folder: usize,
    /// True if this run was cancelled mid-run — carried on the terminal
    /// (`active: false`) frame so the frontend's completion handling (Task
    /// 7b) can read it straight off the event instead of the RPC's return
    /// value. Field-for-field with `BackupResult::cancelled`.
    #[serde(default)]
    pub cancelled: bool,
    /// Field-for-field with `BackupResult::success`. Explicit rather than
    /// derived, because the one frame that is neither a completion nor a
    /// cancel — the daemon's `Err` synthesis, for a run that died before it
    /// reached its own terminal emit — is a failure that `!cancelled` would
    /// report as a success. JS reads `success !== false`, so a frame that
    /// simply omitted it would file a dead run as a clean backup of zero
    /// messages (Task 7b).
    #[serde(default = "default_true")]
    pub success: bool,
    /// Field-for-field with `BackupResult::external_copy_ok`.
    #[serde(default = "default_true")]
    pub external_copy_ok: bool,
    /// Field-for-field with `BackupResult::external_copy_error`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_copy_error: Option<String>,
    /// Field-for-field with `BackupResult::external_copy_failed_count`.
    #[serde(default)]
    pub external_copy_failed_count: usize,
    /// Why a run ended early when it was not the user or a failure: today only
    /// [`STOP_LIMIT_REACHED`], the user's daily download limit (with
    /// `limit_bytes`) or the provider's own. Carried on the
    /// terminal frame (with `cancelled: true`, so the app's resume checkpoint
    /// keeps working); absent otherwise. snake_case like every other field of
    /// this frame, whatever the sibling `archive-progress` frame does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<&'static str>,
    /// With `stop_reason`: the daily limit that was spent, in bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_bytes: Option<u64>,
    /// With `stop_reason`: the next UTC midnight, epoch ms. The app runs the
    /// account again after it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_after_ms: Option<u64>,
    /// Folders that ended, in any order. `completed_folders` is a checkpoint:
    /// it stops at the first folder still open.
    #[serde(default)]
    pub done_folders: usize,
    /// Every folder being backed up right now.
    #[serde(default)]
    pub open_folders: Vec<FolderProgress>,
    /// Where the account's emails are so far.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage: Option<CoverageTotals>,
}

/// One folder of `BackupProgress::open_folders`.
#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct FolderProgress {
    pub folder: String,
    pub saved: usize,
    pub to_save: usize,
    pub checked: usize,
    pub to_check: usize,
}

/// `BackupProgress::stop_reason` of a run that stopped at the user's daily
/// download limit.
pub const STOP_LIMIT_REACHED: &str = "limit_reached";

/// What the user reads when the provider itself refuses more downloads (Gmail
/// does after about 2.5 GB a day).
const PROVIDER_LIMIT: &str = "errors.backupProviderLimit";

/// A provider's own limit names no end: "within 1 hour, up to 24 hours".
const PROVIDER_RETRY: Duration = Duration::from_secs(3600);

/// Marks a terminal frame as a pause the provider asked for. Like the daily
/// limit it is no failure, and the account runs again after it.
fn stopped_by_provider(mut progress: BackupProgress) -> BackupProgress {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    progress.stop_reason = Some(STOP_LIMIT_REACHED);
    progress.resume_after_ms = Some((now + PROVIDER_RETRY).as_millis() as u64);
    progress.cancelled = true;
    progress.success = false;
    progress
}

/// Marks a terminal frame as a stop at the daily limit. `cancelled` stays true
/// (the app's checkpoint branch keys off it); `last_error` is left for real
/// errors only, the app words the stop itself from the limit.
fn stopped_at_limit(mut progress: BackupProgress, limit: &BackgroundLimit) -> BackupProgress {
    if let Some(hit) = limit.hit() {
        progress.stop_reason = Some(STOP_LIMIT_REACHED);
        progress.limit_bytes = Some(hit.limit_bytes);
        progress.resume_after_ms = Some(limit.resume_after_ms().max(0) as u64);
        progress.cancelled = true;
        progress.success = false;
    }
    progress
}

// ── Result ───────────────────────────────────────────────────────────────────
//
// Field-for-field with `backup.rs:552-575` — JS depends on every field here,
// do not rename any of them.

#[derive(Serialize)]
pub struct BackupResult {
    pub emails_backed_up: usize,
    pub errors: usize,
    pub duration_secs: f64,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// True if backup was cancelled mid-run (for resume support)
    #[serde(default)]
    pub cancelled: bool,
    /// Number of folders completed before cancel/finish (resume checkpoint)
    #[serde(default)]
    pub completed_folders: usize,
    /// External copy outcome — true if all external writes succeeded (or no external location configured)
    #[serde(default = "default_true")]
    pub external_copy_ok: bool,
    /// Error message when external copy partially or fully failed
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_copy_error: Option<String>,
    /// Number of emails that failed to copy to the external location
    #[serde(default)]
    pub external_copy_failed_count: usize,
}

fn not_copied_message(count: usize) -> String {
    format!("{count} emails failed to copy to external backup")
}

fn default_true() -> bool {
    true
}

/// Builds the one terminal (`active: false`) `BackupProgress` frame both
/// runners emit exactly once, after their folder loop ends for any reason
/// (normal completion, cancel, or zero folders/mailboxes). Shared so the two
/// twins can't drift on this shape again the way Graph's terminal frame was
/// simply missing before this fix — see the module doc's Task 7a note.
///
/// `error_message` is `BackupResult::error_message` — the provider's own
/// words for why a run stopped early (a Gmail daily-bandwidth stop) or what
/// it lost on the way (`partial_error_message`'s "N of M messages could not
/// be fetched"). It rides on `last_error`, the frame's pre-existing field for
/// exactly this, because the daemon drops the run's `BackupResult` on the
/// floor (Task 7a) and this frame is now the only path those words have to
/// the user. Task 7a added `cancelled`/`external_copy_*` here but left
/// `last_error` hardcoded `None`, which silently dropped both messages —
/// completed in Task 7b, alongside the frontend that reads them.
fn terminal_backup_progress(
    account_id: &str,
    cancelled: bool,
    total_folders: usize,
    completed_folders: usize,
    total_backed_up: usize,
    total_errors: usize,
    total_ext_failures: usize,
    error_message: Option<String>,
) -> BackupProgress {
    BackupProgress {
        account_id: account_id.to_string(),
        folder: if cancelled { "Cancelled".to_string() } else { "Complete".to_string() },
        total_folders,
        completed_folders,
        total_emails: total_backed_up + total_errors,
        completed_emails: total_backed_up,
        errors: total_errors,
        active: false,
        last_error: error_message,
        missing_in_folder: 0,
        checked_in_folder: 0,
        to_check_in_folder: 0,
        cancelled,
        // Same rule both runners' `BackupResult` uses: a message the server
        // refused is a partial result, not a failed run.
        success: !cancelled,
        external_copy_ok: total_ext_failures == 0,
        external_copy_error: if total_ext_failures > 0 {
            Some(not_copied_message(total_ext_failures))
        } else {
            None
        },
        external_copy_failed_count: total_ext_failures,
        stop_reason: None,
        limit_bytes: None,
        resume_after_ms: None,
        done_folders: 0,
        open_folders: Vec::new(),
        coverage: None,
    }
}

/// The three counters every runner keeps for one run, and the two shapes they
/// are reported in: the per-folder `active: true` frame and the final
/// `BackupResult`. Each runner still owns and updates its own locals (their
/// update sites differ); it builds this from them where it reports.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct RunCounters {
    backed_up: usize,
    errors: usize,
    ext_failures: usize,
}

impl RunCounters {
    /// The mid-run frame after a folder: always `active: true`, nothing has
    /// failed the run yet (only the terminal frame's `success` is ever read).
    fn folder_progress(self, account_id: &str, folder: String, total_folders: usize, completed_folders: usize) -> BackupProgress {
        BackupProgress {
            account_id: account_id.to_string(),
            folder,
            total_folders,
            completed_folders,
            total_emails: self.backed_up + self.errors,
            completed_emails: self.backed_up,
            errors: self.errors,
            active: true,
            last_error: None,
            missing_in_folder: 0,
            checked_in_folder: 0,
            to_check_in_folder: 0,
            cancelled: false,
            success: true,
            external_copy_ok: self.ext_failures == 0,
            external_copy_error: None,
            external_copy_failed_count: self.ext_failures,
            stop_reason: None,
            limit_bytes: None,
            resume_after_ms: None,
            done_folders: 0,
            open_folders: Vec::new(),
            coverage: None,
        }
    }

    /// The run's result. `success` is `!cancelled`: a message the server
    /// refused is a partial result, not a failed run.
    fn into_result(self, duration_secs: f64, cancelled: bool, error_message: Option<String>, completed_folders: usize) -> BackupResult {
        BackupResult {
            emails_backed_up: self.backed_up,
            errors: self.errors,
            duration_secs,
            success: !cancelled,
            error_message,
            cancelled,
            completed_folders,
            external_copy_ok: self.ext_failures == 0,
            external_copy_error: if self.ext_failures > 0 {
                Some(not_copied_message(self.ext_failures))
            } else {
                None
            },
            external_copy_failed_count: self.ext_failures,
        }
    }
}

// ── Injected context ─────────────────────────────────────────────────────────

/// Everything one account's IMAP backup run needs beyond what the caller
/// resolves ahead of time. Not a literal copy of the plan sketch — a few
/// fields that sketch omitted turned out load-bearing once the actual
/// ported algorithm was read in full:
/// - `app_dir`: `backup.rs:656`'s pending-purge queue lives under the app's
///   own data dir (`state.app_dir`, "never on a removable drive"), which is
///   NOT the vault root (`archive_ctx.root`) and not the mirror either.
/// - `skip_folders`: `BackupResult.completed_folders` is the resume
///   checkpoint a caller feeds back in as this on the next run
///   (`backup.rs:642,738-741`) — the struct that produces it needs an input
///   side or it's write-only.
/// - `account_id`/`account`: the existing archive implementation receives
///   the resolved typed config. `account_json` is a retained compatibility
///   field for older context builders and is not read by these runners.
/// What `BackupRunContext::follow_numbering` goes by.
pub struct Renumbered {
    /// The numbering of the vault's copies.
    pub was: u32,
    pub now: u32,
    /// Every message of the folder on the server: Message-ID to uid.
    pub ids: std::collections::HashMap<String, u32>,
}

#[derive(Clone)]
pub struct BackupRunContext {
    pub account_id: String,
    pub account_json: String,
    pub account: ImapConfig,
    /// Daemon app-data dir — where the pending backup-purge queue file lives.
    pub app_dir: PathBuf,
    /// Already-resolved external backup root, or `None`. Resolving a
    /// security-scoped bookmark is a platform-integration concern the daemon
    /// cannot do itself (same deviation `vault_flags.rs`'s own `mirrorRoot`
    /// param already documents) — the caller resolves it first.
    pub mirror_root: Option<String>,
    pub cancel: Arc<AtomicBool>,
    /// Folders already completed in a previous (cancelled or bandwidth
    /// limited) run — skipped again without re-listing them.
    pub skip_folders: usize,
    pub mailbox_concurrency: usize,
    /// Messages one IMAP folder downloads at once
    /// (`backup_schedule::message_concurrency`).
    pub message_concurrency: usize,
    /// The per-message fetch-and-store step (`archive::run_with_backup`)
    /// reuses this wholesale: same pool, vault root, write gate and sinks a
    /// manual archive run would use.
    pub archive_ctx: Arc<ArchiveCtx>,
    pub on_progress: Arc<dyn Fn(BackupProgress) + Send + Sync>,
    /// Called for every file the pre-sync copies: work the stall watchdog must
    /// see, though no folder has finished and there is no frame to send.
    pub pulse: Arc<dyn Fn() + Send + Sync>,
    /// Flag catch-up (`backup.rs:850-886`'s `vault_apply_flags` bridge, now
    /// in-process): mailbox + changes only. Account id/email, mirror root and
    /// `sidecars: false` are all already fixed for the whole run, so the
    /// caller closes over them instead of threading five args through every
    /// call site.
    pub apply_flags: Arc<dyn Fn(&str, &[FlagChange]) -> Result<Applied, String> + Send + Sync>,
    /// The uids of these changes whose custody entry says something else:
    /// `custody::entries::flags_behind`, one hold of the store per call.
    pub custody_behind: Arc<dyn Fn(&str, &[FlagChange]) -> Result<HashSet<u32>, String> + Send + Sync>,
    /// The server numbered a mailbox anew: files the vault's copies under their
    /// new uids and sets aside what it no longer has
    /// (`message_store::repair_generation`), custody with them. `Ok` only when
    /// the vault's folder is numbered by `Renumbered::now` afterwards.
    pub follow_numbering: Arc<dyn Fn(&str, &Renumbered) -> Result<(), String> + Send + Sync>,
    /// The user's daily download limit for this account, or `None` to run
    /// without one. A backup is background work: it looks at the allowance
    /// before it lists anything and every `check_every` messages after, and
    /// ends the run with a `limit_reached` terminal frame when it is spent.
    /// Build one per run (it remembers what stopped it). IMAP only: Graph
    /// traffic is not wire-counted, so there is nothing to compare.
    pub limit: Option<BackgroundLimit>,
    /// What the account keeps, and where.
    pub plan: BackupPlan,
    /// These uids of a mailbox left the vault for the archive: their custody
    /// entries go too.
    pub custody_forget: Arc<dyn Fn(&str, Vec<u32>) + Send + Sync>,
    /// What this run learns as it goes. One per run.
    pub watch: Arc<RunWatch>,
}

/// How long the backup folder may go without finishing a single step (a
/// listing, a file) before the run goes on without it. Longer than a slow
/// drive needs, and well inside the scheduler's 15-minute stall limit.
const DRIVE_PATIENCE: Duration = Duration::from_secs(300);

/// What the user reads when the backup folder stopped answering.
const DRIVE_STUCK: &str = "errors.backupDriveStuck";

/// How often a run says how far a folder's download is.
const COUNT_EVERY: Duration = Duration::from_secs(3);

/// Whether the backup folder still answers, and how far the run is.
///
/// The backup folder can hang inside a system call: a cloud folder downloading
/// a file it only pretends to hold, a network drive that went away. Nothing
/// can interrupt that call. Waiting for it held the whole run, no mail was
/// saved, and no other backup could start until the app was quit. So a run
/// waits only while the folder makes progress, then finishes with the vault
/// alone and says so. The next run copies what the folder missed.
#[derive(Debug)]
pub struct RunWatch {
    stuck: AtomicBool,
    patience: Duration,
    reach: std::sync::Mutex<Reach>,
}

/// The run's last frame about finished folders, and the folders still open.
#[derive(Debug, Default)]
struct Reach {
    done: Option<BackupProgress>,
    open: std::collections::BTreeMap<String, OpenFolder>,
    counted: Option<std::time::Instant>,
    ended: usize,
    coverage: Coverage,
    /// Gmail's ids of the emails the vault holds, under whatever label.
    ids: HashSet<u64>,
}

#[derive(Debug, Default, Clone)]
struct OpenFolder {
    /// Messages to download, and how many of them are saved.
    missing: usize,
    saved: usize,
    /// Vault copies verified against the backup folder, of how many.
    checked: usize,
    to_check: usize,
    /// Vault copies when the folder's download began.
    held: Option<usize>,
    /// `missing` is the server's word.
    listed: bool,
    /// Vault copies the backup folder lacks.
    uncopied: BTreeSet<u32>,
}

impl OpenFolder {
    /// The folder as it is now. `before`: as the last run left it.
    fn copies(&self, before: Option<&FolderCopies>) -> Option<FolderCopies> {
        let Some(held) = self.held else { return before.cloned() };
        let left = if self.listed { self.missing.saturating_sub(self.saved) } else { before?.left };
        // A damaged copy saved again adds none.
        let added = if self.listed { self.saved.min(self.missing) } else { 0 };
        Some(FolderCopies { vault: held + added, left, uncopied: self.uncopied.clone() })
    }
}

impl Reach {
    /// The last frame, plus what the open folders saved since.
    fn frame(&self, folder: Option<&str>) -> Option<BackupProgress> {
        let mut frame = self.done.clone()?;
        let saved: usize = self.open.values().map(|open| open.saved).sum();
        frame.completed_emails += saved;
        frame.total_emails += saved;
        if let Some(folder) = folder {
            let open = self.open.get(folder).cloned().unwrap_or_default();
            frame.folder = folder.to_string();
            frame.missing_in_folder = open.missing.saturating_sub(open.saved);
            frame.checked_in_folder = open.checked;
            frame.to_check_in_folder = open.to_check;
        }
        frame.done_folders = self.ended;
        frame.open_folders = self
            .open
            .iter()
            .map(|(folder, open)| FolderProgress {
                folder: folder.clone(),
                saved: open.saved,
                to_save: open.missing,
                checked: open.checked,
                to_check: open.to_check,
            })
            .collect();
        frame.coverage = Some(self.now().totals());
        Some(frame)
    }

    /// The coverage with the open folders as they are now.
    fn now(&self) -> Coverage {
        let mut now = self.coverage.clone();
        for (folder, open) in &self.open {
            if let Some(copies) = open.copies(self.coverage.folders.get(folder)) {
                now.folders.insert(folder.clone(), copies);
            }
        }
        now
    }
}

impl Default for RunWatch {
    fn default() -> Self {
        Self { stuck: AtomicBool::new(false), patience: DRIVE_PATIENCE, reach: Default::default() }
    }
}

/// A blocking job's side of the watch: `step` after each bounded piece of
/// work, `stop` before the next one.
pub(crate) struct Steps<'a> {
    step: &'a dyn Fn(),
    stop: &'a dyn Fn() -> bool,
    /// Files compared so far, of how many.
    checked: &'a dyn Fn(usize, usize),
    /// A vault copy the backup folder still lacks, and why (empty: not tried).
    uncopied: &'a dyn Fn(u32, &str),
}

impl Steps<'_> {
    /// For a caller nobody watches.
    const UNWATCHED: Steps<'static> = Steps { step: &|| {}, stop: &|| false, checked: &|_, _| {}, uncopied: &|_, _| {} };
}

impl BackupRunContext {
    /// The backup folder, while it answers.
    fn live_mirror(&self) -> Option<&str> {
        self.mirror_root.as_deref().filter(|_| !self.drive_stuck())
    }

    fn drive_stuck(&self) -> bool {
        self.watch.stuck.load(Ordering::SeqCst)
    }

    /// `work` on the blocking pool. `None`: it touches the backup folder and
    /// took no step for `patience`. The call it hangs in may still return, so
    /// `stop` is true for it from then on and it starts nothing new.
    async fn on_drive<T: Send + 'static>(
        &self,
        what: &str,
        work: impl FnOnce(&Steps) -> T + Send + 'static,
    ) -> Result<Option<T>, String> {
        let steps = Arc::new(AtomicU64::new(0));
        let left = Arc::new(AtomicBool::new(false));
        let mut task = {
            let (steps, left) = (Arc::clone(&steps), Arc::clone(&left));
            let (pulse, cancel) = (Arc::clone(&self.pulse), Arc::clone(&self.cancel));
            tokio::task::spawn_blocking(move || {
                work(&Steps {
                    step: &|| {
                        if !left.load(Ordering::SeqCst) {
                            steps.fetch_add(1, Ordering::SeqCst);
                            pulse();
                        }
                    },
                    stop: &|| left.load(Ordering::SeqCst) || cancel.load(Ordering::SeqCst),
                    checked: &|_, _| {},
                    uncopied: &|_, _| {},
                })
            })
        };
        loop {
            let seen = steps.load(Ordering::SeqCst);
            match tokio::time::timeout(self.watch.patience, &mut task).await {
                Ok(done) => return done.map(Some).map_err(|e| format!("{what} panicked: {e}")),
                // The vault alone: nothing to go on without.
                Err(_) if self.mirror_root.is_none() || steps.load(Ordering::SeqCst) != seen => {}
                Err(_) => {
                    left.store(true, Ordering::SeqCst);
                    self.watch.stuck.store(true, Ordering::SeqCst);
                    warn!("backup: the backup folder stopped responding ({what}); going on with the vault alone");
                    return Ok(None);
                }
            }
        }
    }

    /// This run with a terminal frame that says the backup folder hung.
    fn watched(mut self) -> Self {
        let (send, watch) = (Arc::clone(&self.on_progress), Arc::clone(&self.watch));
        self.on_progress = Arc::new(move |mut frame: BackupProgress| {
            if !frame.active {
                let now = watch.reach.lock().unwrap_or_else(|e| e.into_inner()).now();
                if now.uncopied() > 0 {
                    frame.external_copy_ok = false;
                    frame.external_copy_failed_count = now.uncopied();
                    frame.external_copy_error = Some(not_copied_message(now.uncopied()));
                }
                if watch.stuck.load(Ordering::SeqCst) {
                    frame.external_copy_ok = false;
                    frame.external_copy_error = Some(DRIVE_STUCK.to_string());
                }
                frame.coverage = (!now.folders.is_empty()).then(|| now.totals());
            }
            send(frame)
        });
        self
    }

    /// The account's folders are listed: what the first frames count from.
    fn folders_known<'a>(&self, folders: impl Iterator<Item = &'a str>) {
        let names: HashSet<&str> = folders.collect();
        let total = names.len();
        let frame = RunCounters::default().folder_progress(&self.account_id, String::new(), total, self.skip_folders.min(total));
        let mut reach = self.watch.reach.lock().unwrap_or_else(|e| e.into_inner());
        reach.open.clear();
        reach.coverage.folders.retain(|name, _| names.contains(name.as_str()));
        reach.coverage.of_folders = total;
        reach.ended = frame.completed_folders;
        reach.done = Some(frame);
    }

    /// `frame`'s folder ended. The folders beside it are still counted.
    fn folder_done(&self, frame: BackupProgress) {
        let mut reach = self.watch.reach.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(copies) = reach.open.remove(&frame.folder).and_then(|open| open.copies(reach.coverage.folders.get(&frame.folder))) {
            reach.coverage.folders.insert(frame.folder.clone(), copies);
        }
        reach.ended += 1;
        reach.done = Some(frame);
        if let Some(frame) = reach.frame(None) {
            (self.on_progress)(frame);
        }
    }

    /// Work on `folder` begins, or its listing says what it lacks. A folder of
    /// 200,000 takes hours: with a frame only at its end, the app had nothing
    /// to show but "Starting..." and 0 emails.
    fn at_folder(&self, folder: &str, missing: usize) {
        self.report(folder, |open| *open = OpenFolder { missing, ..Default::default() }, false);
    }

    /// `folder` has `missing` messages to save, those it saved included.
    fn to_download(&self, folder: &str, missing: usize) {
        self.report(folder, |open| (open.missing, open.checked, open.to_check, open.listed) = (missing, 0, 0, true), false);
    }

    /// The vault holds `held` of `folder`'s emails, and the backup folder
    /// lacks `uncopied` of those (`None`: it did not answer).
    fn compared(&self, folder: &str, held: usize, uncopied: Option<BTreeSet<u32>>) {
        let mut reach = self.reach();
        let before = reach.coverage.folders.get(folder).map(|f| f.uncopied.clone()).unwrap_or_default();
        let open = reach.open.entry(folder.to_string()).or_default();
        open.held = Some(held);
        open.uncopied = uncopied.unwrap_or(before);
    }

    /// `uid` was saved in the vault but not in the backup folder.
    fn not_copied(&self, folder: &str, uid: u32, why: &str) {
        let mut reach = self.reach();
        reach.coverage.why = Some(why_not_copied(why).to_string());
        reach.open.entry(folder.to_string()).or_default().uncopied.insert(uid);
    }

    fn reach(&self) -> std::sync::MutexGuard<'_, Reach> {
        self.watch.reach.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `work` with the uids a folder has saved: in the vault, or an archive's in
    /// the backup folder. `None`: that did not answer.
    async fn with_held<T: Send + 'static>(&self, work: impl FnOnce(&dyn Fn(&str) -> HashSet<u32>) -> T + Send + 'static) -> Option<T> {
        let (root, id, email) = (self.archive_ctx.root.clone(), self.account_id.clone(), self.account.email.clone());
        if !self.plan.archive {
            return tokio::task::spawn_blocking(move || work(&|mailbox| vault_uids(&root, &id, mailbox))).await.ok();
        }
        let there = PathBuf::from(self.live_mirror()?);
        let count = move |steps: &Steps| {
            work(&|mailbox| {
                (steps.step)();
                scan_external_uids(&there, &email, mailbox).unwrap_or_default()
            })
        };
        self.on_drive("count", count).await.ok()?
    }

    /// Takes up the numbers the account's last run left.
    async fn recall(&self) {
        let (root, id, mirror, archive) = (self.archive_ctx.root.clone(), self.account_id.clone(), self.mirror_root.clone(), self.plan.archive);
        let kept = self.with_held(move |held| {
            let mut kept = Coverage::load(&root, &id, mirror.as_deref(), archive);
            let ids = kept.count_unique(&root, &id, held);
            (kept, ids)
        });
        if let Some((kept, ids)) = kept.await {
            let mut reach = self.reach();
            (reach.coverage, reach.ids) = (kept, ids);
        }
    }

    /// An email was saved: Gmail's id of it, 0 for none.
    fn email_saved(&self, gm: u64, copied: bool) {
        let mut reach = self.reach();
        let new = gm == 0 || reach.ids.insert(gm);
        reach.coverage.one_more(new, copied);
    }

    /// The run's last frame, sent once its numbers are kept: the app reads them on it.
    async fn end(&self, terminal: BackupProgress) {
        let mut now = self.reach().now();
        if !now.folders.is_empty() {
            let (gate, root, id) = (Arc::clone(&self.archive_ctx.gate), self.archive_ctx.root.clone(), self.account_id.clone());
            let counted = {
                let (mut now, root, id) = (now.clone(), root.clone(), id.clone());
                self.with_held(move |held| { now.count_unique(&root, &id, held); now.unique }).await
            };
            if let Some(unique) = counted {
                now.unique = unique;
            }
            self.reach().coverage.unique = now.unique.clone();
            match tokio::task::spawn_blocking(move || gate(&mut || now.save(&root, &id))).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => warn!("backup: the account's numbers were not kept: {e}"),
                Err(e) => warn!("backup: the account's numbers were not kept: {e}"),
            }
        }
        (self.on_progress)(terminal);
    }

    /// Puts what the backup folder lacks on the run's result.
    fn settle(&self, result: Result<BackupResult, String>) -> Result<BackupResult, String> {
        let uncopied = self.reach().now().uncopied();
        let mut result = with_drive_verdict(&self.watch, result)?;
        if uncopied > 0 {
            result.external_copy_ok = false;
            result.external_copy_failed_count = uncopied;
            if !self.drive_stuck() {
                result.external_copy_error = Some(not_copied_message(uncopied));
            }
        }
        Ok(result)
    }

    /// `folder` has saved more messages: `count` of what it had saved before.
    fn saved(&self, folder: &str, count: impl FnOnce(usize) -> usize) {
        self.report(folder, |open| open.saved = count(open.saved), true);
    }

    /// `checked` of the folder's `total` vault copies are in the backup folder.
    fn verifying(&self, folder: &str, checked: usize, total: usize) {
        self.report(folder, |open| (open.checked, open.to_check) = (checked, total), checked > 0);
    }

    fn report(&self, folder: &str, change: impl FnOnce(&mut OpenFolder), paced: bool) {
        let mut reach = self.watch.reach.lock().unwrap_or_else(|e| e.into_inner());
        change(reach.open.entry(folder.to_string()).or_default());
        if paced && reach.counted.is_some_and(|at| at.elapsed() < COUNT_EVERY) {
            return;
        }
        reach.counted = Some(std::time::Instant::now());
        // Under the lock, so an older count never arrives after a newer one.
        if let Some(frame) = reach.frame(Some(folder)) {
            (self.on_progress)(frame);
        }
    }
}

/// The run's result, saying the same.
fn with_drive_verdict(watch: &RunWatch, result: Result<BackupResult, String>) -> Result<BackupResult, String> {
    let mut result = result?;
    if watch.stuck.load(Ordering::SeqCst) {
        result.external_copy_ok = false;
        result.external_copy_error = Some(DRIVE_STUCK.to_string());
    }
    Ok(result)
}

// ── Core backup runner ───────────────────────────────────────────────────────

// Shared batch join boundary. The callback keeps successful folder accounting
// in the provider runner while this function owns joining spawned work.
async fn join_backup_batch<T: Send + 'static>(
    tasks: &mut tokio::task::JoinSet<Result<T, String>>,
    cancel: &AtomicBool,
    mut completed: impl FnMut(T),
) -> Result<(), String> {
    let mut first_error = None;
    while let Some(result) = tasks.join_next().await {
        match result
            .map_err(|e| format!("backup folder worker panicked: {e}"))
            .and_then(|r| r)
        {
            Ok(outcome) => completed(outcome),
            Err(error) => {
                cancel.store(true, Ordering::SeqCst);
                first_error.get_or_insert(error);
                // Do not drop or abort the set. Its other folder tasks may be
                // awaiting blocking mirror writes, which abort cannot stop.
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

pub async fn run_imap_account(ctx: BackupRunContext) -> Result<BackupResult, String> {
    let start = std::time::Instant::now();
    let ctx = ctx.watched();

    if let Some(ref root) = ctx.mirror_root {
        info!("backup: using external path: {:?}", root);
    }
    backup_prelude(&ctx, true).await?;

    // Every IMAP connection this run opens shows as "backup" on Network
    // Activity (the folder workers below are spawned: scoped again there).
    let done = net_activity::with_purpose("backup", run_imap_backup_inner(ctx.clone(), start)).await;
    let done = ctx.settle(done);
    records_end(&ctx, &done).await;
    done
}

async fn run_imap_backup_inner(
    ctx: BackupRunContext,
    start: std::time::Instant,
) -> Result<BackupResult, String> {
    let pool: &ImapPool = &ctx.archive_ctx.pool;
    let account = &ctx.account;
    let account_id = &ctx.account_id;

    // A day whose allowance is already spent costs no bytes at all: not even
    // the folder LIST. The resume position is the one the caller handed in.
    if let Some(limit) = ctx.limit.as_ref() {
        let spent = {
            let limit = limit.clone();
            tokio::task::spawn_blocking(move || limit.check())
                .await
                .map_err(|e| format!("daily limit check panicked: {e}"))?
        };
        if spent.is_some() {
            info!(
                "backup: {}: daily download limit already spent, not starting",
                account.email
            );
            ctx.end(stopped_at_limit(
                terminal_backup_progress(
                    account_id,
                    true,
                    ctx.skip_folders,
                    ctx.skip_folders,
                    0,
                    0,
                    0,
                    None,
                ),
                limit,
            )).await;
            return Ok(RunCounters::default().into_result(start.elapsed().as_secs_f64(), true, None, ctx.skip_folders));
        }
    }

    // List all mailboxes
    let mailboxes = {
        let listed = async {
            let mut guard = pool.get_background(account).await?;
            let result = imap::bounded("LIST", 60, imap::list_mailboxes(&mut guard.session)).await?;
            pool.return_background(account, guard).await;
            Ok::<_, String>(result)
        };
        match listed.await {
            Ok(mailboxes) => mailboxes,
            // Still paused: the provider refuses the sign-in itself.
            Err(e) if imap::is_bandwidth_limited(&e) => {
                info!("backup: {}: the provider's download limit is still on: {}", account.email, e);
                let why = Some(PROVIDER_LIMIT.to_string());
                let skipped = ctx.skip_folders;
                ctx.end(stopped_by_provider(terminal_backup_progress(account_id, true, skipped, skipped, 0, 0, 0, why.clone()))).await;
                return Ok(RunCounters::default().into_result(start.elapsed().as_secs_f64(), true, why, skipped));
            }
            Err(e) => return Err(e),
        }
    };

    // Flatten and filter to selectable mailboxes
    let all_flat = flatten_mailboxes(&mailboxes);
    info!(
        "backup: {} — {} total mailboxes from LIST, names: [{}]",
        account.email,
        all_flat.len(),
        all_flat
            .iter()
            .map(|m| format!("{}(noselect={})", m.path, m.noselect))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let everywhere: Vec<_> = all_flat.into_iter().filter(|m| !m.noselect).collect();
    let covered = ctx.plan.covers(everywhere.iter().copied());
    let mut selectable: Vec<_> = everywhere.iter().copied().filter(|m| covered(m)).collect();
    // Gmail's All Mail holds what the other folders do. Last, so nearly all of
    // it is copied from them.
    selectable.sort_by_key(|m| imap::abd_cmds::has_attr(&m.flags, "All"));

    let total_folders = selectable.len();
    ctx.folders_known(selectable.iter().map(|m| m.path.as_str()));
    let mut completed_folders = ctx.skip_folders.min(total_folders);
    let mut total_backed_up = 0usize;
    let mut total_errors = 0usize;
    let mut total_ext_failures = 0usize;
    // The server's words for the last message that could not be fetched. A
    // count alone leaves the user with "something failed" and nowhere to look.
    let mut last_message_error: Option<String> = None;
    // Folders that could not be listed: nothing of theirs was fetched.
    let mut unlisted = 0usize;
    let mut first_unlisted: Option<String> = None;

    info!(
        "backup: starting for {} ({} selectable folders)",
        account.email, total_folders
    );

    let mut bandwidth_limited = false;

    let work = selectable
        .into_iter()
        .enumerate()
        .skip(completed_folders)
        .map(|(index, mailbox)| (index, mailbox.path.clone()))
        .collect::<Vec<_>>();
    let mut done = vec![false; work.len()];
    let shared = Arc::new(folder::Shared::new(&ctx));
    folder::know_gmail(&ctx, &shared, &everywhere).await;
    // The next folder starts when one ends: beside All Mail, the small ones
    // must not wait for it.
    let mut waiting = work.into_iter();
    let mut tasks = tokio::task::JoinSet::new();
    let mut first_error = None;
    loop {
        while tasks.len() < ctx.mailbox_concurrency.clamp(1, 5) && !ctx.cancel.load(Ordering::Relaxed) {
            let Some((index, mailbox)) = waiting.next() else { break };
            let (ctx, shared) = (ctx.clone(), Arc::clone(&shared));
            tasks.spawn(net_activity::with_purpose("backup", async move {
                backup_imap_folder(ctx, shared, index, mailbox).await
            }));
        }
        let Some(ended) = tasks.join_next().await else { break };
        let outcome = match ended.map_err(|e| format!("backup folder worker panicked: {e}")).and_then(|r| r) {
            Ok(outcome) => outcome,
            Err(error) => {
                // The other folders may be inside a write: they are waited for.
                ctx.cancel.store(true, Ordering::SeqCst);
                first_error.get_or_insert(error);
                continue;
            }
        };
        let slot = outcome.index.saturating_sub(ctx.skip_folders);
        if slot < done.len() {
            done[slot] = outcome.completed;
        }
        total_backed_up += outcome.backed_up;
        total_errors += outcome.errors;
        total_ext_failures += outcome.external_failures;
        bandwidth_limited |= outcome.bandwidth_limited;
        if let Some(why) = outcome.unlisted {
            unlisted += 1;
            first_unlisted.get_or_insert(why);
        }
        if outcome.last_error.is_some() {
            last_message_error = outcome.last_error;
        }
        completed_folders = contiguous_completed_checkpoint(ctx.skip_folders, &done).min(total_folders);
        let counters = RunCounters { backed_up: total_backed_up, errors: total_errors + unlisted, ext_failures: total_ext_failures };
        ctx.folder_done(counters.folder_progress(account_id, outcome.mailbox, total_folders, completed_folders));
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    if ctx.plan.archive && ctx.plan.free_up && !bandwidth_limited {
        net_activity::with_purpose("backup", folder::free_up(&ctx, &everywhere, covered)).await?;
    }
    let cancelled = ctx.cancel.load(Ordering::Relaxed);

    // Not one folder could be read: the run failed, and is retried as one.
    if unlisted > 0 && unlisted == done.len() {
        return Err(first_unlisted.unwrap_or_default());
    }

    // Built here rather than inline in the `BackupResult` below, so the
    // terminal frame and the return value carry the same words — the frame
    // is the only one of the two JS ever sees (Task 7a/7b).
    let error_message = if bandwidth_limited {
        Some(PROVIDER_LIMIT.to_string())
    } else {
        let messages = partial_error_message(total_errors, total_backed_up, last_message_error.as_deref());
        match (first_unlisted, messages) {
            (Some(folder), Some(messages)) => Some(format!("{folder}. {messages}")),
            (folder, messages) => folder.or(messages),
        }
    };
    let total_errors = total_errors + unlisted;

    // Emit final completion/cancelled event (single event per account). Now
    // carries the same completion data (`cancelled`, `external_copy_*`,
    // `error_message`) the function's own `BackupResult` return value
    // carries a few lines below — Task 7a: the RPC return value is
    // fire-and-forget dropped by the daemon, so this frame is the only place
    // JS can read it from.
    let mut terminal = terminal_backup_progress(
        account_id,
        cancelled,
        total_folders,
        completed_folders,
        total_backed_up,
        total_errors,
        total_ext_failures,
        error_message.clone(),
    );
    // The daily download limit ended this run (its allowance was spent at a
    // check inside a folder): same `cancelled` checkpoint semantics, plus the
    // reason and when to come back.
    let stopped_by_limit = ctx.limit.as_ref().is_some_and(|l| l.hit().is_some());
    if let Some(limit) = ctx.limit.as_ref() {
        terminal = stopped_at_limit(terminal, limit);
    }
    if bandwidth_limited && !stopped_by_limit {
        terminal = stopped_by_provider(terminal);
    }
    let cancelled = cancelled || stopped_by_limit || bandwidth_limited;
    ctx.end(terminal).await;

    let duration = start.elapsed().as_secs_f64();
    info!(
        "backup: {} for {} — {} new emails backed up, {} errors, {:.1}s{} (folders: {}/{})",
        if stopped_by_limit {
            "stopped at the daily limit"
        } else if cancelled {
            "cancelled"
        } else {
            "completed"
        },
        account.email,
        total_backed_up,
        total_errors,
        duration,
        if let Some(ref p) = ctx.mirror_root {
            format!(" (copied to {})", p)
        } else {
            String::new()
        },
        completed_folders,
        total_folders
    );
    if total_ext_failures > 0 {
        warn!(
            "backup: {} external copy failures for {}",
            total_ext_failures, account.email
        );
    }

    Ok(RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures }
        .into_result(duration, cancelled, error_message, completed_folders))
}

fn contiguous_completed_checkpoint(start: usize, completed: &[bool]) -> usize {
    start + completed.iter().take_while(|done| **done).count()
}

struct ImapFolderOutcome {
    index: usize,
    mailbox: String,
    completed: bool,
    backed_up: usize,
    errors: usize,
    external_failures: usize,
    bandwidth_limited: bool,
    last_error: Option<String>,
    /// Why this folder could not be listed. The run goes on without it.
    unlisted: Option<String>,
}

/// A folder's uids newest first. A uid is handed out in arrival order, so
/// the highest is the newest: a run cut short (the daily limit, a failure, a
/// person who closed the app) has saved the recent mail, not the oldest.
pub fn newest_first(uids: &mut [u32]) {
    uids.sort_unstable_by(|a, b| b.cmp(a));
}

/// `newest_first` over a ledger plan (listing index, uid). For a JMAP folder,
/// whose listing is handed to the ledger oldest first. Not for Graph: its
/// listing, and so its plan, is already newest first (`receivedDateTime
/// desc`), and there the higher uid is the older message.
pub fn newest_first_plan(plan: &mut [(usize, u32)]) {
    plan.sort_unstable_by(|a, b| b.1.cmp(&a.1));
}

async fn backup_imap_folder(
    ctx: BackupRunContext,
    shared: Arc<folder::Shared>,
    index: usize,
    mailbox: String,
) -> Result<ImapFolderOutcome, String> {
    if ctx.cancel.load(Ordering::Relaxed) {
        return Ok(ImapFolderOutcome {
            index,
            mailbox,
            completed: false,
            backed_up: 0,
            errors: 0,
            external_failures: 0,
            bandwidth_limited: false,
            last_error: None,
            unlisted: None,
        });
    }
    // The daily limit, before this folder's listing (a 100k-message All Mail
    // is ~4 MB of flags before a single body): a day already spent by the
    // folders before it ends the run here.
    if let Some(limit) = ctx.limit.clone() {
        let spent = tokio::task::spawn_blocking(move || limit.check())
            .await
            .map_err(|e| format!("daily limit check panicked: {e}"))?;
        if spent.is_some() {
            ctx.cancel.store(true, Ordering::Relaxed);
            return Ok(ImapFolderOutcome {
                index,
                mailbox,
                completed: false,
                backed_up: 0,
                errors: 0,
                external_failures: 0,
                bandwidth_limited: false,
                last_error: None,
                unlisted: None,
            });
        }
    }
    ctx.at_folder(&mailbox, 0);
    let mut out = ImapFolderOutcome {
        index,
        mailbox: mailbox.clone(),
        completed: false,
        backed_up: 0,
        errors: 0,
        external_failures: 0,
        bandwidth_limited: false,
        last_error: None,
        unlisted: None,
    };
    folder::run(&ctx, &shared, &mailbox, &mut out).await?;
    Ok(out)
}

// ── Graph (Outlook) backup runner ────────────────────────────────────────────
//
// Ported from `src-tauri/src/backup.rs:1131-1404`'s `run_graph_backup`,
// reusing the same shared uid-scanning helpers below (`vault_uids_after_presync`
// and friends) the IMAP runner above already needs. Two differences from
// Task 1's port, beyond the same closure/pool substitutions: `graph_ledger::
// plan_fetch` mints each message's uid (Graph gives none of its own) instead
// of reading one off the wire, and the per-message vault+mirror write
// happens here directly — there is no `archive::run_with_backup` step to
// delegate to, since fetching a Graph message's MIME bytes is not IMAP fetch.
//
// Both the ledger write and the per-message write now run under
// `ctx.archive_ctx.gate`. The app-side original held neither behind any
// vault-move gate — the app has no such concept. Running as the daemon's own
// caller is what makes routing them through the gate possible, and Phase 2's
// "every vault-rooted write goes through `with_vault_write`" rule is what
// makes doing so mandatory here, not optional, matching how
// `handlers::cache::graph_allocate_uids` already gates its own call into the
// same ledger. This is also the fix for the ledger's app-side bypass (Phase 3
// inventory, "non-obvious fact 9" / the Graph-ledger table row): the ledger
// was already daemon-owned in spirit — its cross-process lock exists
// precisely because the app and daemon could both reach for it — but was
// only ever written by the app process directly. Moving the caller into the
// daemon closes that by construction: there is no more app-side writer left.
pub async fn run_graph_account(ctx: BackupRunContext) -> Result<BackupResult, String> {
    let start = std::time::Instant::now();
    let ctx = ctx.watched();

    if let Some(ref root) = ctx.mirror_root {
        info!("backup(graph): using external path: {:?}", root);
    }
    backup_prelude(&ctx, true).await?;

    let done = run_graph_backup_inner(ctx.clone(), start).await;
    let done = ctx.settle(done);
    records_end(&ctx, &done).await;
    done
}

async fn run_graph_backup_inner(ctx: BackupRunContext, start: std::time::Instant) -> Result<BackupResult, String> {
    use crate::maildir::{copies_to_write, CopiesToWrite};

    let account = &ctx.account;
    let account_id = &ctx.account_id;

    let access_token = account
        .access_token
        .as_deref()
        .ok_or_else(|| "Missing OAuth2 access token for Graph account".to_string())?;
    let client = crate::graph::GraphClient::for_purpose(access_token, "backup").for_account(&account.email);

    // List folders
    let folders = client.list_folders().await?;
    if ctx.mailbox_concurrency > 1 {
        drop(client);
        return run_graph_backup_parallel(ctx, start, folders).await;
    }
    let total_folders = folders.len();
    ctx.folders_known(folders.iter().map(|f| f.storage_key.as_str()));
    let mut completed_folders = 0usize;
    let mut total_backed_up = 0usize;
    let mut total_errors = 0usize;
    let mut total_ext_failures = 0usize;
    // The server's words for the last message that could not be fetched. A
    // count alone leaves the user with "something failed" and nowhere to look.
    let mut last_message_error: Option<String> = None;
    // The first folder the uid ledger refused, and why. It stored nothing: a
    // resumed run skips folders by position, so its checkpoint must not pass
    // this one, and these are the words the user needs to read.
    let mut refused: Option<(usize, String)> = None;
    // Folders that could not be listed: nothing of theirs was fetched.
    let (mut unlisted, mut first_unlisted) = (0usize, None);

    info!(
        "backup(graph): starting for {} ({} folders, skipping first {})",
        account.email, total_folders, ctx.skip_folders
    );

    let mut cancelled = false;

    for (folder_idx, folder) in folders.iter().enumerate() {
        if ctx.cancel.load(Ordering::Relaxed) {
            warn!("backup(graph): cancelled for {} at folder {}/{}", account.email, completed_folders, total_folders);
            cancelled = true;
            break;
        }

        // Skip folders already completed in a previous run (resume support)
        if folder_idx < ctx.skip_folders {
            completed_folders += 1;
            continue;
        }

        let folder_name = &folder.display_name;
        // The locale-independent key `list_folders` computed; everything that
        // files a Graph message (vault, sidecars, ledger, mirror) is keyed by
        // this string, never `display_name`.
        let mailbox_path = folder.storage_key.clone();

        let mirror_dir = ctx
            .mirror_root
            .as_ref()
            .map(|root| crate::maildir::mirror_cur(Path::new(root), &account.email, &mailbox_path)).transpose()?;

        ctx.at_folder(&mailbox_path, 0);
        // List the whole folder before numbering any of it — see
        // `graph_ledger`'s own doc comment for why filing by listing position
        // is the bug this ledger replaces.
        let mut listed: Vec<crate::graph::GraphMessage> = Vec::new();
        let mut skip = 0u32;
        let page_size = 100u32;
        let listing: Result<(), String> = async {
            loop {
                if ctx.cancel.load(Ordering::Relaxed) {
                    break;
                }
                let (messages, next_link) = client.list_messages(&folder.id, page_size, skip).await?;
                let page_len = messages.len();
                listed.extend(messages);
                if page_len == 0 || next_link.is_none() || page_len < page_size as usize {
                    break;
                }
                skip += page_size;
            }
            Ok(())
        }
        .await;
        if let Err(e) = listing {
            let why = graph_unlisted(&mailbox_path, e)?;
            total_errors += 1;
            unlisted += 1;
            refused.get_or_insert((folder_idx, why.clone()));
            first_unlisted.get_or_insert((folder_idx, why));
            completed_folders += 1;
            let counters = RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures };
            ctx.folder_done(counters.folder_progress(account_id, mailbox_path, total_folders, completed_folders));
            continue;
        }

        // Get local UIDs, after the pre-sync with the mirror, as the IMAP
        // runner does: a message restored here is not downloaded only to be
        // skipped. Off the runtime workers for the same reason too.
        let local_uids = uids_after_presync(&ctx, &mailbox_path).await?;
        let mirror_dir = mirror_dir.filter(|_| !ctx.drive_stuck());

        // One listing per side for the whole folder, after the pre-sync so
        // what it restored or mirrored counts.
        // ponytail: a copy another writer lands mid-folder is not in this
        // listing, and this run writes its own beside it — the rescan this
        // replaced had that race too, only narrower.
        let (mut in_vault, mut in_mirror) = held_copies(&ctx, &mailbox_path, mirror_dir.clone()).await?;

        if listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
            ctx.to_download(&mailbox_path, 0);
        }
        if !listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
            let entries: Vec<(String, Option<String>)> =
                listed.iter().map(|m| (m.id.clone(), m.internet_message_id.clone())).collect();
            let plan = plan_messages(&ctx, &mailbox_path, entries, local_uids.clone()).await;

            match plan {
                // No ledger, no numbers: filing by position instead is the
                // bug this replaces. The folder is reported and the run
                // moves on.
                Err(e) => {
                    warn!("backup(graph): {} not backed up: {}", mailbox_path, e);
                    total_errors += 1;
                    refused.get_or_insert((folder_idx, format!("{} was not backed up: {}", mailbox_path, e)));
                }
                Ok(plan) => {
                    ctx.to_download(&mailbox_path, plan.len());
                    for (idx, uid) in plan {
                        if ctx.cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let msg = &listed[idx];

                        // Fetch MIME content and store to vault + external backup dir
                        match client.get_mime_content(&msg.id).await {
                            Ok(raw_bytes) => {
                                let mirror_to = match copies_to_write(uid, &in_vault, in_mirror.as_ref()) {
                                    CopiesToWrite::Nothing => continue,
                                    CopiesToWrite::Vault => None,
                                    CopiesToWrite::VaultAndMirror => mirror_dir.clone(),
                                };
                                // A failed vault write ends the run; a
                                // failed mirror write is counted.
                                let mirror_write = write_backup_copy(&ctx, &mailbox_path, uid, vec!["archived".to_string()], raw_bytes, None, mirror_to).await?;
                                in_vault.insert(uid);
                                match mirror_write {
                                    Some(Ok(())) => {
                                        if let Some(mirrored) = in_mirror.as_mut() {
                                            mirrored.insert(uid);
                                        }
                                    }
                                    Some(Err(e)) => {
                                        warn!("backup(graph): {}", e);
                                        ctx.not_copied(&mailbox_path, uid, &e);
                                        total_ext_failures += 1;
                                    }
                                    None => {}
                                }

                                total_backed_up += 1;
                                ctx.saved(&mailbox_path, |n| n + 1);
                            }
                            Err(e) => {
                                warn!("backup(graph): failed to fetch message {} in {}: {}", msg.id, folder_name, e);
                                total_errors += 1;
                                last_message_error = Some(e.to_string());
                            }
                        }
                    }
                }
            }
        }

        // Same shape as the IMAP loop: the page loop breaks on cancel, and
        // counting the folder anyway would have the next run skip past the
        // pages it never fetched.
        if ctx.cancel.load(Ordering::Relaxed) {
            warn!(
                "backup(graph): cancelled for {} inside {} ({}/{} folders done)",
                account.email, mailbox_path, completed_folders, total_folders
            );
            cancelled = true;
            break;
        }

        free_listed(&ctx, &mailbox_path, listed.iter().map(|m| m.id.clone()).collect()).await?;
        completed_folders += 1;

        // Per-folder progress only — always `active: true`. The dedicated
        // unconditional emit right after this loop (Task 7a) is now the only
        // place `active: false` is reported, matching `run_imap_account`'s
        // twin shape: this used to compute `completed_folders < total_folders`
        // and so never fired `active: false` on a cancel-`break` or a
        // zero-folder account (Problem 2 this task fixes).
        let counters = RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures };
        ctx.folder_done(counters.folder_progress(account_id, mailbox_path, total_folders, completed_folders));
    }

    // Not one folder could be listed: the run failed, and is retried as one.
    if unlisted > 0 && unlisted == total_folders.saturating_sub(ctx.skip_folders) {
        return Err(first_unlisted.map(|(_, why)| why).unwrap_or_default());
    }

    // Emit final completion/cancelled event (single event per account),
    // unconditionally — on every path that ends this loop (normal
    // completion, a cancel-`break` above, or a zero-folder account that
    // never runs an iteration at all). This is the fix for Problem 2: before
    // this, only the per-folder emit above ever reported `active: false`,
    // and only by coincidence on the last folder of an uncancelled run.
    //
    // Both values are built once, here, and shared with the `BackupResult`
    // below so the frame and the return value can never disagree. The
    // checkpoint in particular MUST be the clamped one: JS feeds the frame's
    // `completed_folders` straight back as the next run's `skip_folders`
    // (`backupScheduler.js`'s `_checkpoints`), so handing it the raw count
    // would have a resumed run skip clean past the folder the uid ledger
    // refused — which stored nothing. Task 7a emitted the raw count here;
    // inert then because nothing read the frame, load-bearing the moment
    // Task 7b made it the source of truth.
    let checkpoint = unlisted_checkpoint(graph_completed_folders_checkpoint(completed_folders, refused.as_ref(), cancelled), first_unlisted.as_ref());
    let error_message = refused
        .as_ref()
        .map(|(_, why)| why.clone())
        .or_else(|| partial_error_message(total_errors, total_backed_up, last_message_error.as_deref()));
    ctx.end(terminal_backup_progress(
        account_id,
        cancelled,
        total_folders,
        checkpoint,
        total_backed_up,
        total_errors,
        total_ext_failures,
        error_message.clone(),
    )).await;

    let duration = start.elapsed().as_secs_f64();
    info!(
        "backup(graph): {} for {} — {} emails backed up, {} errors, {:.1}s (folders: {}/{})",
        if cancelled { "cancelled" } else { "completed" },
        account.email,
        total_backed_up,
        total_errors,
        duration,
        completed_folders,
        total_folders
    );

    // `completed_folders` is what the scheduler resumes from after a cancel.
    // A folder the ledger refused stored nothing, and a resumed run would skip
    // it: the same checkpoint the terminal frame above carries, by construction.
    Ok(RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures }
        .into_result(duration, cancelled, error_message, checkpoint))
}

struct GraphFolderOutcome {
    index: usize,
    mailbox: String,
    completed: bool,
    backed_up: usize,
    errors: usize,
    external_failures: usize,
    last_error: Option<String>,
    refused: Option<String>,
    /// Why this folder could not be listed (also in `refused`).
    unlisted: Option<String>,
}

async fn run_graph_backup_parallel(
    ctx: BackupRunContext,
    start: std::time::Instant,
    folders: Vec<crate::graph::GraphMailFolder>,
) -> Result<BackupResult, String> {
    let total_folders = folders.len();
    ctx.folders_known(folders.iter().map(|f| f.storage_key.as_str()));
    let skip = ctx.skip_folders.min(total_folders);
    let work = folders
        .into_iter()
        .enumerate()
        .skip(skip)
        .collect::<Vec<_>>();
    let mut done = vec![false; work.len()];
    let (mut backed, mut errors, mut external_failures) = (0, 0, 0);
    let mut last_error = None;
    let mut refused: Option<(usize, String)> = None;
    let (mut unlisted, mut first_unlisted) = (0usize, None);
    for batch in work.chunks(ctx.mailbox_concurrency.clamp(1, 5)) {
        if ctx.cancel.load(Ordering::Relaxed) {
            break;
        }
        let mut tasks = tokio::task::JoinSet::new();
        for (index, folder) in batch {
            let folder = folder.clone();
            let ctx = ctx.clone();
            let index = *index;
            tasks.spawn(async move { backup_graph_folder(ctx, index, folder).await });
        }
        join_backup_batch(&mut tasks, &ctx.cancel, |out| {
            if let Some(why) = out.refused.clone() {
                refused.get_or_insert((out.index, why));
            }
            if let Some(why) = out.unlisted.clone() {
                unlisted += 1;
                first_unlisted.get_or_insert(why);
            }
            let slot = out.index.saturating_sub(skip);
            if slot < done.len() {
                done[slot] = out.completed;
            }
            backed += out.backed_up;
            errors += out.errors;
            external_failures += out.external_failures;
            if out.last_error.is_some() {
                last_error = out.last_error;
            }
            let completed = contiguous_completed_checkpoint(skip, &done).min(total_folders);
            let counters = RunCounters { backed_up: backed, errors, ext_failures: external_failures };
            ctx.folder_done(counters.folder_progress(&ctx.account_id, out.mailbox, total_folders, completed));
        })
        .await?;
    }
    // Not one folder could be listed: the run failed, and is retried as one.
    if unlisted > 0 && unlisted == done.len() {
        return Err(first_unlisted.unwrap_or_default());
    }
    let cancelled = ctx.cancel.load(Ordering::Relaxed);
    let completed = contiguous_completed_checkpoint(skip, &done).min(total_folders);
    let checkpoint = graph_completed_folders_checkpoint(completed, refused.as_ref(), cancelled);
    let error_message = refused
        .as_ref()
        .map(|(_, why)| why.clone())
        .or_else(|| partial_error_message(errors, backed, last_error.as_deref()));
    ctx.end(terminal_backup_progress(
        &ctx.account_id,
        cancelled,
        total_folders,
        checkpoint,
        backed,
        errors,
        external_failures,
        error_message.clone(),
    )).await;
    let duration = start.elapsed().as_secs_f64();
    Ok(RunCounters { backed_up: backed, errors, ext_failures: external_failures }
        .into_result(duration, cancelled, error_message, checkpoint))
}

async fn backup_graph_folder(
    ctx: BackupRunContext,
    index: usize,
    folder: crate::graph::GraphMailFolder,
) -> Result<GraphFolderOutcome, String> {
    use crate::maildir::{copies_to_write, CopiesToWrite};
    let token = ctx.account.access_token.as_deref().ok_or("Missing OAuth2 access token for Graph account")?;
    let client = crate::graph::GraphClient::for_purpose(token, "backup").for_account(&ctx.account.email);
    let mailbox = folder.storage_key;
    let mirror_dir = ctx.mirror_root.as_ref().map(|root| crate::maildir::mirror_cur(Path::new(root), &ctx.account.email, &mailbox)).transpose()?;
    ctx.at_folder(&mailbox, 0);
    let mut listed = Vec::new();
    let mut offset = 0;
    loop {
        if ctx.cancel.load(Ordering::Relaxed) { break; }
        let (messages, next) = match client.list_messages(&folder.id, 100, offset).await {
            Ok(page) => page,
            Err(e) => {
                let why = graph_unlisted(&mailbox, e)?;
                let refused = Some(why.clone());
                // Not backed up: the checkpoint stops here, as an unlisted IMAP folder's does.
                return Ok(GraphFolderOutcome { index, mailbox, completed: false, backed_up: 0, errors: 1, external_failures: 0, last_error: None, refused, unlisted: Some(why) });
            }
        };
        let len = messages.len();
        listed.extend(messages);
        if len == 0 || next.is_none() || len < 100 { break; }
        offset += 100;
    }
    let local_uids = uids_after_presync(&ctx, &mailbox).await?;
    let mirror_dir = mirror_dir.filter(|_| !ctx.drive_stuck());
    let (mut in_vault, mut in_mirror) = held_copies(&ctx, &mailbox, mirror_dir.clone()).await?;
    let mut out = GraphFolderOutcome { index, mailbox: mailbox.clone(), completed: false, backed_up: 0, errors: 0, external_failures: 0, last_error: None, refused: None, unlisted: None };
    if listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
        ctx.to_download(&mailbox, 0);
    }
    if !listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
        let entries = listed.iter().map(|m| (m.id.clone(), m.internet_message_id.clone())).collect::<Vec<_>>();
        let plan = plan_messages(&ctx, &mailbox, entries, local_uids.clone()).await;
        match plan {
            Err(e) => { out.errors += 1; out.refused = Some(format!("{} was not backed up: {}", mailbox, e)); }
            Ok(plan) => { ctx.to_download(&mailbox, plan.len()); for (message_index, uid) in plan {
                if ctx.cancel.load(Ordering::Relaxed) { break; }
                let message = &listed[message_index];
                match client.get_mime_content(&message.id).await {
                    Err(e) => { out.errors += 1; out.last_error = Some(e); }
                    Ok(raw) => {
                        let mirror_to = match copies_to_write(uid, &in_vault, in_mirror.as_ref()) {
                            CopiesToWrite::Nothing => continue,
                            CopiesToWrite::Vault => None,
                            CopiesToWrite::VaultAndMirror => mirror_dir.clone(),
                        };
                        let mirror_write = write_backup_copy(&ctx, &mailbox, uid, vec!["archived".to_string()], raw, None, mirror_to).await?;
                        in_vault.insert(uid);
                        match mirror_write {
                            Some(Ok(())) => if let Some(ref mut mirrored) = in_mirror { mirrored.insert(uid); },
                            Some(Err(e)) => { ctx.not_copied(&mailbox, uid, &e); out.external_failures += 1 }
                            None => {}
                        }
                        out.backed_up += 1;
                        ctx.saved(&mailbox, |n| n + 1);
                    }
                }
            } },
        }
    }
    free_listed(&ctx, &mailbox, listed.iter().map(|m| m.id.clone()).collect()).await?;
    out.completed = !ctx.cancel.load(Ordering::Relaxed);
    Ok(out)
}

/// A folder whose listing failed: skipped and reported with the words the user
/// reads, as `backup_imap_folder` does, so one folder the server will not list
/// does not cost the folders after it. A failed sign-in, throttling or a
/// dropped connection fails every folder after it too: that ends the run
/// (`Err`).
fn unlisted_folder(mailbox: &str, error: String, fatal: bool) -> Result<String, String> {
    if fatal {
        return Err(error);
    }
    warn!("backup: {mailbox}: not listed, going on with the next folder: {error}");
    Ok(format!("{mailbox} was not backed up: {error}"))
}

/// Graph: a refused token, throttling (429, and 503 as the JMAP client reads
/// it) and a request that got no answer stay fatal: the run is retried whole,
/// as before folders were skipped. A 403 stays a skip: Graph refuses single
/// folders that way.
fn graph_unlisted(mailbox: &str, error: String) -> Result<String, String> {
    use crate::graph::GraphClient;
    let fatal = GraphClient::is_token_expired(&error)
        || GraphClient::is_rate_limited(&error)
        || error.contains("(503)")
        || error.contains(" request failed: ");
    unlisted_folder(mailbox, error, fatal)
}

/// JMAP: the same three, as its client names them.
fn jmap_unlisted(mailbox: &str, error: crate::jmap::types::JmapError) -> Result<String, String> {
    use crate::jmap::types::JmapError;
    let fatal = matches!(error, JmapError::Unauthorized | JmapError::RateLimited { .. } | JmapError::Transport(_));
    unlisted_folder(mailbox, error.to_string(), fatal)
}

/// A serial runner's checkpoint, stopped at the first folder that could not
/// be listed: nothing of it was backed up, so a resumed run starts there.
fn unlisted_checkpoint(checkpoint: usize, first_unlisted: Option<&(usize, String)>) -> usize {
    first_unlisted.map_or(checkpoint, |(idx, _)| checkpoint.min(*idx))
}

/// The resume checkpoint a Graph run reports: `completed_folders`, clamped to
/// the first folder the uid ledger refused when the run was cancelled at or
/// after that point. Extracted out of `run_graph_backup_inner`'s final
/// `BackupResult` so it's testable without a live `GraphClient` — a refused
/// folder stored nothing, and a resumed run reading a checkpoint that passed
/// it would skip a folder it never actually backed up. An uncancelled run
/// that reached the end of its folder loop already moved past the refused
/// folder on its own (`completed_folders` counts it like any other), so only
/// a cancelled run needs clamping.
fn graph_completed_folders_checkpoint(completed_folders: usize, refused: Option<&(usize, String)>, cancelled: bool) -> usize {
    match refused {
        Some((idx, _)) if cancelled => completed_folders.min(*idx),
        _ => completed_folders,
    }
}

// ── JMAP backup runner ───────────────────────────────────────────────────────
//
// The Graph runner's shape (`run_graph_backup_inner`): one listing per
// folder, the uid ledger plans what is missing, each message written to the
// vault and the mirror under the same gates (`write_backup_copy`). What
// differs:
// - One `JmapClient` for the whole run, connected under the "backup"
//   purpose. The folders are `mailbox_tree`'s flat list, filed by path
//   ("INBOX", "Work/Sub"): the paths the bridge and the sync file under.
// - The ledger is the mailbox's JMAP ledger (`jmap_id_map.json`,
//   `graph_ledger::ledger_path(.., true)`), handed the ids oldest first with
//   no Message-ID adoption, as `AccountJmap::ids_to_uids` hands them: a uid
//   names the same email here, in the bridge and in the sync.
// - The bytes are the email's blob (`download`), with one `Email/get` per
//   folder for the blob ids and keywords; the file name carries `archived`
//   plus the read, flagged, answered and draft state the keywords say.
// - Folders run one after another on the one session, whatever
//   `mailbox_concurrency` asks: there is no parallel runner.
// - No daily limit, as for Graph: JMAP traffic is not wire-counted.
pub async fn run_jmap_account(ctx: BackupRunContext) -> Result<BackupResult, String> {
    let start = std::time::Instant::now();
    let ctx = ctx.watched();

    if let Some(ref root) = ctx.mirror_root {
        info!("backup(jmap): using external path: {:?}", root);
    }
    backup_prelude(&ctx, false).await?;

    let done = run_jmap_backup_inner(ctx.clone(), start).await;
    let done = ctx.settle(done);
    records_end(&ctx, &done).await;
    done
}

/// The account's JMAP session for a backup run or a status check, every
/// request shown as "backup" on Network Activity. No credentials is
/// `E_JMAP_AUTH` before anything leaves the machine.
async fn jmap_backup_client(account: &ImapConfig) -> Result<crate::jmap::JmapClient, String> {
    let auth = account
        .jmap_auth()
        .ok_or_else(|| format!("E_JMAP_AUTH: there is no password or API token for {} to back up with", account.email))?;
    let url = account.jmap_session_url.as_deref().unwrap_or_default().trim().to_string();
    net_activity::with_purpose("backup", crate::jmap::JmapClient::connect(&url, auth, &account.email))
        .await
        .map_err(|e| e.to_string())
}

/// A JMAP email's backup file flags: `archived`, plus `seen`, `flagged`,
/// `replied` and `draft` as its keywords say (any case).
fn jmap_file_flags(email: &serde_json::Value) -> Vec<String> {
    let on = |keyword: &str| {
        email["keywords"]
            .as_object()
            .is_some_and(|m| m.iter().any(|(k, v)| k.eq_ignore_ascii_case(keyword) && v.as_bool() == Some(true)))
    };
    let mut flags = vec!["archived".to_string()];
    for (keyword, word) in [("$seen", "seen"), ("$flagged", "flagged"), ("$answered", "replied"), ("$draft", "draft")] {
        if on(keyword) {
            flags.push(word.to_string());
        }
    }
    flags
}

fn write_direct_mirror(root: Option<&str>, dir: &Path, filename: &str, raw: &[u8]) -> Result<(), String> {
    let root = root.ok_or("Backup folder unavailable")?;
    crate::mirror_mutation::mutate_at(Path::new(root), dir, |dir| {
        std::fs::create_dir_all(dir).map_err(|e| format!("external mkdir failed: {e}"))?;
        // Whole or not at all: the next run takes a file for the message.
        crate::records::drive::put(&dir.join(filename), raw, crate::fsx::write_atomic).map_err(|e| format!("external write failed: {e}"))
    })
}

/// The uids each side holds of a Graph or JMAP folder. An archive has one side.
async fn held_copies(ctx: &BackupRunContext, mailbox: &str, mirror_dir: Option<PathBuf>) -> Result<(HashSet<u32>, Option<HashSet<u32>>), String> {
    let mailbox_dir = crate::message_store::mailbox_dir(&ctx.archive_ctx.root, &ctx.account_id, mailbox);
    let archive = ctx.plan.archive;
    tokio::task::spawn_blocking(move || {
        let in_mirror: Option<HashSet<u32>> = mirror_dir.map(|dir| crate::maildir::mirror_file_map(&dir).into_keys().collect());
        let in_vault = match &in_mirror {
            Some(held) if archive => held.clone(),
            _ => crate::message_store::raw_paths_at(&mailbox_dir).into_keys().collect(),
        };
        (in_vault, in_mirror)
    })
    .await
    .map_err(|e| format!("folder listing panicked: {e}"))
}

/// What of a Graph or JMAP folder's listing is not in `local`, by the uid the
/// mailbox's ledger files each message under. Directory scan, header reads and
/// a file write on whatever drive the vault is on: off the runtime workers,
/// under the gate every vault write goes through.
async fn plan_messages(ctx: &BackupRunContext, mailbox: &str, entries: Vec<(String, Option<String>)>, local: HashSet<u32>) -> Result<Vec<(usize, u32)>, String> {
    let (root, account, name) = (ctx.archive_ctx.root.clone(), ctx.account_id.clone(), mailbox.to_string());
    let jmap = ctx.account.transport() == crate::imap::Transport::Jmap;
    let gate = Arc::clone(&ctx.archive_ctx.gate);
    let planned = tokio::task::spawn_blocking(move || {
        let ledger = crate::graph_ledger::ledger_path(&crate::header_cache::sidecar_dir(&root, &account, &name), jmap);
        let mut planned = Ok(Vec::new());
        gate(&mut || {
            planned = crate::graph_ledger::plan_fetch_in(&ledger, &root, &account, &name, &entries, &local);
            Ok(())
        })?;
        planned
    })
    .await
    .map_err(|e| format!("uid ledger panicked: {e}"))??;
    // Before the first message is written under one of its numbers.
    plan::keep_ledger(ctx, mailbox).await?;
    Ok(planned)
}

/// Frees this computer of a Graph or JMAP folder's archived messages.
async fn free_listed(ctx: &BackupRunContext, mailbox: &str, ids: Vec<String>) -> Result<(), String> {
    if !ctx.plan.archive || !ctx.plan.free_up || ctx.cancel.load(Ordering::Relaxed) {
        return Ok(());
    }
    let jmap = ctx.account.transport() == crate::imap::Transport::Jmap;
    let Some(uids) = uids_of_ids(&ctx.archive_ctx.root, &ctx.account_id, mailbox, &ids, jmap).await else { return Ok(()) };
    let freed = plan::free(ctx, mailbox, uids.into_iter().map(|uid| (uid, None)).collect()).await?;
    info!("backup: {}: {} copies freed on this computer", mailbox, freed);
    Ok(())
}

/// One backup copy of `uid` in `mailbox` under `flags`, for every
/// runner but IMAP's: the vault file under the mailbox lock and then the gate (lock
/// order), its registry row right after; with `mirror_to`, the mirror file
/// (its Maildir name, `maildir::mirror_filename`) under a gate of its own
/// outside the mailbox lock, so a slow external drive never holds up the
/// folder's other writers. A failed vault write is `Err` and ends the run; the
/// mirror's outcome comes back for the caller to count. Runs off the runtime
/// workers. In a JMAP-format vault the record keeps `ids`, the server's ids
/// of the message (Plan A Task 14), set before its registry row is filed. An
/// archive gets the message in the backup folder alone, and a failure there
/// ends the run.
async fn write_backup_copy(
    ctx: &BackupRunContext,
    mailbox: &str,
    uid: u32,
    flags: Vec<String>,
    raw: Vec<u8>,
    ids: Option<crate::jmap_store::record::ServerIds>,
    mirror_to: Option<PathBuf>,
) -> Result<Option<Result<(), String>>, String> {
    if ctx.plan.archive {
        return plan::store_archived(ctx, mailbox, uid, raw, &flags, false).await.map(|_| Some(Ok(())));
    }
    let root = ctx.archive_ctx.root.clone();
    let filename = crate::maildir::mirror_filename(uid, &flags);
    let gate = Arc::clone(&ctx.archive_ctx.gate);
    let registry = Arc::clone(&ctx.archive_ctx.registry);
    let (account, mailbox) = (ctx.account_id.clone(), mailbox.to_string());
    let raw = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        registry.serialized(&account, &mailbox, || {
            gate(&mut || {
                crate::message_store::create_messages_dir(&root, &account, &mailbox).map_err(|e| format!("mkdir: {e}"))?;
                let written = match crate::message_store::write_new(&root, &account, &mailbox, uid, &raw, &flags, false) {
                    Ok(written) => written,
                    Err(e) => {
                        // A failed plain write can leave a partial file.
                        registry.invalidate(&account, &mailbox);
                        return Err(format!("write .eml: {e}"));
                    }
                };
                if let Some(ids) = ids.clone().filter(|_| crate::message_store::vault_format(&root) == crate::message_store::Format::Jmap) {
                    if let Err(e) = crate::message_store::set_server_ids(&root, &account, &mailbox, uid, ids) {
                        warn!("backup(jmap): server ids of uid {} in {} not recorded: {}", uid, mailbox, e);
                    }
                }
                registry.upsert(&account, &mailbox, uid, &written);
                Ok(())
            })
        })?;
        Ok(raw)
    })
    .await
    .map_err(|e| format!("message write panicked: {e}"))??;
    Ok(copy_out(ctx, mirror_to, filename, raw).await)
}

/// A saved message's copy to the backup folder `to`, when it needs one. Apart
/// from the vault write, so a folder that hangs costs the copy, not the run.
async fn copy_out(ctx: &BackupRunContext, to: Option<PathBuf>, filename: String, raw: Vec<u8>) -> Option<Result<(), String>> {
    let (to, root) = (to?, ctx.live_mirror().map(str::to_string));
    if root.is_none() {
        return Some(Err(DRIVE_STUCK.to_string()));
    }
    let written = ctx.on_drive("message copy", move |_| write_direct_mirror(root.as_deref(), &to, &filename, &raw)).await;
    Some(match written {
        Ok(Some(result)) => result,
        Ok(None) => Err(DRIVE_STUCK.to_string()),
        Err(e) => Err(e),
    })
}

async fn run_jmap_backup_inner(ctx: BackupRunContext, start: std::time::Instant) -> Result<BackupResult, String> {
    use crate::maildir::{copies_to_write, CopiesToWrite};

    let account = &ctx.account;
    let account_id = &ctx.account_id;
    let client = jmap_backup_client(account).await?;
    let (list, _) = client.mailboxes().await.map_err(|e| e.to_string())?;
    let (folders, mailbox_ids) = crate::jmap::mailbox_map::mailbox_tree(&list);

    let total_folders = folders.len();
    ctx.folders_known(folders.iter().map(|f| f.path.as_str()));
    let mut completed_folders = 0usize;
    let mut total_backed_up = 0usize;
    let mut total_errors = 0usize;
    let mut total_ext_failures = 0usize;
    let mut last_message_error: Option<String> = None;
    // The first folder the uid ledger refused, and why: it stored nothing,
    // so a resumed run's checkpoint must not pass it (Graph's rule).
    let mut refused: Option<(usize, String)> = None;
    let mut cancelled = false;
    // Folders that could not be listed: nothing of theirs was fetched.
    let (mut unlisted, mut first_unlisted) = (0usize, None);

    info!(
        "backup(jmap): starting for {} ({} folders, skipping first {})",
        account.email, total_folders, ctx.skip_folders
    );

    for (folder_idx, folder) in folders.iter().enumerate() {
        if ctx.cancel.load(Ordering::Relaxed) {
            warn!("backup(jmap): cancelled for {} at folder {}/{}", account.email, completed_folders, total_folders);
            cancelled = true;
            break;
        }
        if folder_idx < ctx.skip_folders {
            completed_folders += 1;
            continue;
        }

        let mailbox_path = folder.path.clone();
        let Some(mailbox_id) = mailbox_ids.get(&mailbox_path).cloned() else {
            completed_folders += 1;
            continue;
        };
        let mirror_dir = ctx
            .mirror_root
            .as_ref()
            .map(|root| crate::maildir::mirror_cur(Path::new(root), &account.email, &mailbox_path)).transpose()?;

        ctx.at_folder(&mailbox_path, 0);
        // Oldest first: the order the ledger takes a listing in.
        let mut listed = match client.all_email_ids(&mailbox_id).await {
            Ok(listed) => listed,
            Err(e) => {
                let why = jmap_unlisted(&mailbox_path, e)?;
                total_errors += 1;
                unlisted += 1;
                refused.get_or_insert((folder_idx, why.clone()));
                first_unlisted.get_or_insert((folder_idx, why));
                completed_folders += 1;
                let counters = RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures };
                ctx.folder_done(counters.folder_progress(account_id, mailbox_path, total_folders, completed_folders));
                continue;
            }
        };
        listed.reverse();

        // Local uids after the pre-sync with the mirror, off the runtime
        // workers, as the other runners take them.
        let local_uids = uids_after_presync(&ctx, &mailbox_path).await?;
        let mirror_dir = mirror_dir.filter(|_| !ctx.drive_stuck());
        let (mut in_vault, mut in_mirror) = held_copies(&ctx, &mailbox_path, mirror_dir.clone()).await?;

        if listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
            ctx.to_download(&mailbox_path, 0);
        }
        if !listed.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
            let entries: Vec<(String, Option<String>)> = listed.iter().map(|id| (id.clone(), None)).collect();
            let plan = plan_messages(&ctx, &mailbox_path, entries, local_uids.clone()).await;

            match plan {
                Err(e) => {
                    warn!("backup(jmap): {} not backed up: {}", mailbox_path, e);
                    total_errors += 1;
                    refused.get_or_insert((folder_idx, format!("{} was not backed up: {}", mailbox_path, e)));
                }
                Ok(mut plan) => {
                    newest_first_plan(&mut plan);
                    ctx.to_download(&mailbox_path, plan.len());
                    let wanted: Vec<String> = plan.iter().map(|(idx, _)| listed[*idx].clone()).collect();
                    // Not read: skipped and reported as a folder that will
                    // not list is; sign-in, throttling and transport end the run.
                    let got = match client.get_emails(&wanted, &["id", "blobId", "keywords", "threadId"]).await {
                        Ok(got) => got,
                        Err(e) => {
                            let why = jmap_unlisted(&mailbox_path, e)?;
                            total_errors += 1;
                            unlisted += 1;
                            refused.get_or_insert((folder_idx, why.clone()));
                            first_unlisted.get_or_insert((folder_idx, why));
                            Default::default()
                        }
                    };
                    let by_id: std::collections::HashMap<String, serde_json::Value> =
                        got.list.into_iter().filter_map(|e| e["id"].as_str().map(str::to_string).map(|id| (id, e))).collect();
                    for (idx, uid) in plan {
                        if ctx.cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        // Gone since the listing: nothing left to keep.
                        let Some(email) = by_id.get(&listed[idx]) else { continue };
                        let Some(blob_id) = email["blobId"].as_str() else { continue };
                        match client.download(blob_id).await {
                            Ok(raw_bytes) => {
                                let mirror_to = match copies_to_write(uid, &in_vault, in_mirror.as_ref()) {
                                    CopiesToWrite::Nothing => continue,
                                    CopiesToWrite::Vault => None,
                                    CopiesToWrite::VaultAndMirror => mirror_dir.clone(),
                                };
                                let ids = crate::jmap_store::record::ServerIds {
                                    email_id: listed[idx].clone(),
                                    blob_id: blob_id.to_string(),
                                    thread_id: email["threadId"].as_str().map(str::to_string),
                                };
                                let mirror_write = write_backup_copy(&ctx, &mailbox_path, uid, jmap_file_flags(email), raw_bytes, Some(ids), mirror_to).await?;
                                in_vault.insert(uid);
                                match mirror_write {
                                    Some(Ok(())) => {
                                        if let Some(mirrored) = in_mirror.as_mut() {
                                            mirrored.insert(uid);
                                        }
                                    }
                                    Some(Err(e)) => {
                                        warn!("backup(jmap): {}", e);
                                        ctx.not_copied(&mailbox_path, uid, &e);
                                        total_ext_failures += 1;
                                    }
                                    None => {}
                                }
                                total_backed_up += 1;
                                ctx.saved(&mailbox_path, |n| n + 1);
                            }
                            Err(e) => {
                                warn!("backup(jmap): failed to fetch email {} in {}: {}", listed[idx], mailbox_path, e);
                                total_errors += 1;
                                last_message_error = Some(e.to_string());
                            }
                        }
                    }
                }
            }
        }

        // A cancel mid-folder: counting the folder would have the next run
        // skip what it never fetched.
        if ctx.cancel.load(Ordering::Relaxed) {
            warn!(
                "backup(jmap): cancelled for {} inside {} ({}/{} folders done)",
                account.email, mailbox_path, completed_folders, total_folders
            );
            cancelled = true;
            break;
        }

        free_listed(&ctx, &mailbox_path, listed).await?;
        completed_folders += 1;

        let counters = RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures };
        ctx.folder_done(counters.folder_progress(account_id, mailbox_path, total_folders, completed_folders));
    }

    // Not one folder could be listed: the run failed, and is retried as one.
    if unlisted > 0 && unlisted == total_folders.saturating_sub(ctx.skip_folders) {
        return Err(first_unlisted.map(|(_, why)| why).unwrap_or_default());
    }

    // One terminal frame on every path out of the loop, sharing its values
    // with the result (the Graph runner's rule, checkpoint clamped alike).
    let checkpoint = unlisted_checkpoint(graph_completed_folders_checkpoint(completed_folders, refused.as_ref(), cancelled), first_unlisted.as_ref());
    let error_message = refused
        .as_ref()
        .map(|(_, why)| why.clone())
        .or_else(|| partial_error_message(total_errors, total_backed_up, last_message_error.as_deref()));
    ctx.end(terminal_backup_progress(
        account_id,
        cancelled,
        total_folders,
        checkpoint,
        total_backed_up,
        total_errors,
        total_ext_failures,
        error_message.clone(),
    )).await;

    let duration = start.elapsed().as_secs_f64();
    info!(
        "backup(jmap): {} for {}: {} emails backed up, {} errors, {:.1}s (folders: {}/{})",
        if cancelled { "cancelled" } else { "completed" },
        account.email,
        total_backed_up,
        total_errors,
        duration,
        completed_folders,
        total_folders
    );

    Ok(RunCounters { backed_up: total_backed_up, errors: total_errors, ext_failures: total_ext_failures }
        .into_result(duration, cancelled, error_message, checkpoint))
}

// ── Backup status comparison ─────────────────────────────────────────────────
//
// Ported from `backup.rs:59-461` (`FolderBackupStatus`/`AccountBackupStatus`,
// `get_backup_status`, `get_imap_backup_status`, `get_graph_backup_status`,
// its folder rows), minus the bookmark resolution and app-handle
// plumbing — see the module doc's "What did NOT move here" note.
// `scan_local_uids` did not port as its own function: it was a one-line
// wrapper of `scan_cur_uids` over the app's Maildir folder path, and each call
// site below inlines the same thing (the store's mailbox directory, then
// `scan_cur_uids`) without an extra indirection.

#[derive(Serialize, Clone)]
pub struct FolderBackupStatus {
    pub path: String,
    pub name: String,
    pub server_count: usize,
    pub app_count: usize,
    pub external_count: usize,
    /// How many of the server's emails each place holds. The counts above also
    /// take in mail the server no longer has.
    pub app_have: usize,
    pub external_have: usize,
    pub children: Vec<FolderBackupStatus>,
    // Legacy aliases for frontend compat — field-for-field with
    // `backup.rs:69-73`, do not rename or drop either alias.
    #[serde(rename = "folder")]
    pub folder_alias: String,
    #[serde(rename = "local_count")]
    pub local_count_alias: usize,
}

#[derive(Serialize, Default)]
pub struct AccountBackupStatus {
    pub folders: Vec<FolderBackupStatus>,
    pub total_server: usize,
    pub total_local: usize,
    pub total_app: usize,
    pub total_external: usize,
    pub total_app_have: usize,
    pub total_external_have: usize,
    /// Every folder was compared email by email, not by its count alone.
    pub exact: bool,
    /// The backup folder is the only place set to hold the account's mail.
    pub archive: bool,
    /// Each email once. `None`: a folder was only counted.
    pub unique: Option<Unique>,
    /// What `unique` is counted from. `ids`: the provider names an email the
    /// same in every folder, so a folder without its list says nothing.
    #[serde(skip)]
    tally: Tally,
    #[serde(skip)]
    ids: bool,
    #[serde(skip)]
    unlisted: bool,
    /// Per folder of the account, empty ones too: its copies, `None` when only
    /// counted. For `keep_counts`.
    #[serde(skip)]
    counted: Vec<(String, Option<FolderCopies>)>,
    pub external_available: bool,
    /// Status of the external location: "ready", "needs_reauth",
    /// "unavailable", "invalid", "not_configured". Not computed here — the
    /// daemon has no bookmark API, see the module doc — the caller passes
    /// through whatever `external_location::get_external_location` (or
    /// equivalent) already told it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_error: Option<String>,
}

/// The uids a folder has in the vault and in the backup folder.
struct LocalUids {
    app: HashSet<u32>,
    external: Option<HashSet<u32>>,
}

impl LocalUids {
    /// Two `read_dir`s, one on the vault, one on the backup drive. On a drive
    /// another process is hammering they stall for seconds, and on a runtime
    /// worker every IMAP socket pays for it, so they run on the blocking pool.
    async fn read(vault_root: &Path, account_id: &str, email: &str, path: &str, mirror_root: Option<&Path>) -> Result<Self, String> {
        let cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(vault_root, account_id, path));
        let (mirror, email, path) = (mirror_root.map(Path::to_path_buf), email.to_string(), path.to_string());
        tokio::task::spawn_blocking(move || {
            let app = scan_cur_uids(&cur).unwrap_or_default();
            let external = mirror.map(|root| scan_external_uids(&root, &email, &path)).transpose()?;
            Ok(Self { app, external })
        })
        .await
        .map_err(|e| format!("folder scan panicked: {e}"))?
    }

    fn is_empty(&self) -> bool {
        self.app.is_empty() && self.external.as_ref().is_none_or(HashSet::is_empty)
    }
}

impl AccountBackupStatus {
    /// Whether the server's list of a folder says more than its count.
    fn worth_listing(&self, server_count: usize, local: &LocalUids) -> bool {
        server_count > 0 && (self.ids || !local.is_empty())
    }

    /// Adds one folder. `listed`: the emails on the server, uid 0 for one the
    /// vault never numbered; `None` when it was only counted. The folder's
    /// row, or `None` when there is nothing to show.
    fn add(&mut self, path: &str, name: &str, server_count: usize, listed: Option<Vec<Entry>>, local: LocalUids, children: Vec<FolderBackupStatus>) -> Option<FolderBackupStatus> {
        let server_count = listed.as_ref().map_or(server_count, Vec::len);
        let have = |held: &HashSet<u32>| match &listed {
            Some(emails) => emails.iter().filter(|email| held.contains(&email.0)).count(),
            None => held.len().min(server_count),
        };
        let exact = listed.is_some() || server_count == 0 || local.is_empty();
        let (app_count, app_have) = (local.app.len(), have(&local.app));
        let (external_count, external_have) = local.external.as_ref().map_or((0, 0), |held| (held.len(), have(held)));
        match &listed {
            Some(emails) => {
                self.unlisted |= self.ids && emails.iter().any(|email| email.1.is_none());
                for email in emails {
                    let there = local.external.as_ref().is_some_and(|held| held.contains(&email.0));
                    // An archive's first copy is the one in the backup folder.
                    self.tally.add(*email, if self.archive { there } else { local.app.contains(&email.0) }, there);
                }
            }
            None if exact && !self.ids => (0..server_count).for_each(|_| self.tally.add((0, None, false), false, false)),
            None => self.unlisted |= server_count > 0,
        }
        self.total_server += server_count;
        self.total_app += app_count;
        self.total_local += app_count;
        self.total_external += external_count;
        self.total_app_have += app_have;
        self.total_external_have += external_have;
        self.exact &= exact;
        self.counted.push((path.to_string(), exact.then(|| if self.archive {
            FolderCopies { vault: external_count, left: server_count - external_have, uncopied: BTreeSet::new() }
        } else {
            FolderCopies {
                vault: app_count,
                left: server_count - app_have,
                uncopied: local.external.map(|held| local.app.difference(&held).copied().collect()).unwrap_or_default(),
            }
        })));
        (server_count > 0 || app_count > 0 || external_count > 0 || !children.is_empty()).then(|| FolderBackupStatus {
            path: path.to_string(),
            name: name.to_string(),
            server_count,
            app_count,
            external_count,
            app_have,
            external_have,
            children,
            folder_alias: path.to_string(),
            local_count_alias: app_count,
        })
    }
}

/// The vault uids a Graph or JMAP folder's ids were filed under, 0 for an id
/// no ledger entry names. `None` when the ledger cannot be read.
async fn uids_of_ids(vault_root: &Path, account_id: &str, path: &str, ids: &[String], jmap: bool) -> Option<Vec<u32>> {
    let sidecars = vault_root.join("email_cache").join(crate::header_cache::cache_base_name(account_id, path));
    let ids = ids.to_vec();
    tokio::task::spawn_blocking(move || {
        let ledger = crate::graph_ledger::load(&crate::graph_ledger::ledger_path(&sidecars, jmap)).ok()?;
        let uid_of: std::collections::HashMap<&str, u32> = ledger.iter().map(|(uid, id)| (id.as_str(), *uid)).collect();
        Some(ids.iter().map(|id| uid_of.get(id.as_str()).copied().unwrap_or(0)).collect())
    })
    .await
    .ok()?
}

/// Keeps what a check counted for the account's card, so it need not wait for
/// a run. A folder that was only counted keeps what the last run said of it.
pub fn keep_counts(root: &Path, account_id: &str, mirror_root: Option<&Path>, status: &AccountBackupStatus) -> Result<(), String> {
    let mut kept = Coverage::load(root, account_id, mirror_root.and_then(Path::to_str), status.archive);
    kept.of_folders = status.counted.len();
    // A check that could not tell leaves the last count, with its date.
    if status.unique.is_some() {
        kept.unique = status.unique.clone();
    }
    kept.folders.retain(|name, _| status.counted.iter().any(|(path, _)| path == name));
    for (path, copies) in &status.counted {
        if let Some(copies) = copies {
            kept.folders.insert(path.clone(), copies.clone());
        }
    }
    if kept.folders.is_empty() {
        return Ok(());
    }
    kept.save(root, account_id)
}

/// IMAP backup status with folder hierarchy. Ported from `backup.rs:366-470`.
///
/// Deviation from the app source: the app's inner `get_background` failure
/// (`.unwrap_or_else(|_| panic!("pool"))`) is not ported — a pool hiccup on
/// one folder must not crash the daemon process (it would take down every
/// other account's sync and the search index with it). Propagated with `?`
/// instead, same as every other daemon-facing route: a status call that
/// can't reach the server fails outright rather than reporting a
/// half-correct tree with zeroed-out counts for a folder it silently gave up
/// on.
///
/// Also bounded (`imap::bounded`) where the app source left the `LIST` and
/// per-folder `UID SEARCH` calls unbounded — an RPC handler awaiting an IMAP
/// socket forever is the same hazard Task 1's `run_imap_account` already
/// guards its own `LIST`/`UID FETCH` calls against; this status path gets no
/// weaker a guarantee just because it isn't a long-running job.
async fn get_imap_backup_status(
    pool: &ImapPool,
    account_id: &str,
    account: &ImapConfig,
    vault_root: &Path,
    mirror_root: Option<&Path>,
    plan: &BackupPlan,
) -> Result<AccountBackupStatus, String> {
    let (mailboxes, gmail) = {
        let mut guard = pool.get_background(account).await?;
        let result = imap::bounded("LIST", 60, async {
            let boxes = imap::list_mailboxes(&mut guard.session).await?;
            Ok((boxes, imap::abd_cmds::capabilities(&mut guard.session).await?.gmail_ext))
        })
        .await;
        match &result {
            Ok(_) => pool.return_background(account, guard).await,
            Err(_) => pool.discard(account, guard).await,
        }
        result?
    };

    // Build tree recursively, getting server counts via IMAP. A `Result`
    // return (the app source's `build_tree` returned a bare `Vec`) is what
    // lets a mid-tree pool failure `?` out of the whole status call instead
    // of panicking — see this function's own doc comment.
    #[allow(clippy::too_many_arguments)]
    async fn build_tree(
        pool: &ImapPool,
        account: &ImapConfig,
        vault_root: &Path,
        account_id: &str,
        mailboxes: &[imap::MailboxInfo],
        mirror_root: Option<&Path>,
        covered: &(dyn Fn(&imap::MailboxInfo) -> bool + Sync),
        status: &mut AccountBackupStatus,
    ) -> Result<Vec<FolderBackupStatus>, String> {
        let mut result = Vec::new();
        for mbox in mailboxes {
            // Recurse into children first
            let children = Box::pin(build_tree(
                pool, account, vault_root, account_id,
                &mbox.children, mirror_root, covered, status,
            )).await?;

            if mbox.noselect || !covered(mbox) {
                // Not selectable, or not backed up: include only if it has children with data
                if !children.is_empty() {
                    result.push(FolderBackupStatus {
                        path: mbox.path.clone(),
                        name: mbox.name.clone(),
                        server_count: 0,
                        app_count: 0,
                        external_count: 0,
                        app_have: 0,
                        external_have: 0,
                        children,
                        folder_alias: mbox.path.clone(),
                        local_count_alias: 0,
                    });
                }
                continue;
            }

            // The count the SELECT answers with: listing every message to count
            // them took longer than its bound on a 100k-message All Mail.
            let sc = pool
                .run_read(account, false, |mut session| {
                    let path = mbox.path.clone();
                    async move {
                        let what = format!("SELECT {path}");
                        match imap::bounded(&what, 60, imap::check_mailbox_status(&mut session, &path, false)).await {
                            Ok((exists, ..)) => Ok((exists as usize, session, Some(path))),
                            // The server's own answer: nothing there to back up.
                            Err(e) if imap::select_refused(&e, &path) => Ok((0, session, None)),
                            Err(e) => Err(e),
                        }
                    }
                })
                .await
                .map_err(|e| {
                    warn!("backup status: {}: {}", mbox.path, e);
                    format!("errors.backupFolderUnreadable: {}", mbox.path)
                })?;

            let local = LocalUids::read(vault_root, account_id, &account.email, &mbox.path, mirror_root).await?;
            let listed = if status.worth_listing(sc, &local) {
                let dir = crate::message_store::mailbox_dir(vault_root, account_id, &mbox.path);
                folder::listed_now(pool, account, &dir, &mbox.path, sc).await
            } else {
                None
            };
            result.extend(status.add(&mbox.path, &mbox.name, sc, listed, local, children));
        }
        Ok(result)
    }

    let mut status = AccountBackupStatus { exact: true, ids: gmail, archive: plan.archive, external_available: mirror_root.is_some(), ..Default::default() };
    let covered = plan.covers(flatten_mailboxes(&mailboxes).into_iter());
    status.folders = build_tree(pool, account, vault_root, account_id, &mailboxes, mirror_root, &covered, &mut status).await?;
    Ok(status)
}

/// Graph/Outlook backup status — uses total_item_count from folder metadata.
/// Ported from `backup.rs:473-543`.
async fn get_graph_backup_status(
    account_id: &str,
    account: &ImapConfig,
    vault_root: &Path,
    mirror_root: Option<&Path>,
    plan: &BackupPlan,
) -> Result<AccountBackupStatus, String> {
    let access_token = account
        .access_token
        .as_deref()
        .ok_or_else(|| "Missing OAuth2 access token for Graph account".to_string())?;
    let email = account.email.clone();

    let client = crate::graph::GraphClient::for_purpose(access_token, "backup").for_account(&email);
    let graph_folders = client.list_folders().await?;

    let mut status = AccountBackupStatus { exact: true, archive: plan.archive, external_available: mirror_root.is_some(), ..Default::default() };
    for folder in &graph_folders {
        let path = &folder.storage_key;
        let count = folder.total_item_count.max(0) as usize;
        let local = LocalUids::read(vault_root, account_id, &email, path, mirror_root).await?;
        let listed = if status.worth_listing(count, &local) {
            match client.all_message_ids(&folder.id).await {
                Ok(ids) => uids_of_ids(vault_root, account_id, path, &ids, false).await.map(|uids| uids.into_iter().map(|uid| (uid, None, false)).collect()),
                Err(e) => {
                    warn!("backup status: {} is only counted: {}", path, e);
                    None
                }
            }
        } else {
            None
        };
        let row = status.add(path, &folder.display_name, count, listed, local, vec![]);
        status.folders.extend(row);
    }
    Ok(status)
}

/// JMAP backup status: each mailbox's `totalEmails`, flat and by path
/// (`mailbox_tree`), against the vault and mirror counts.
async fn get_jmap_backup_status(
    account_id: &str,
    account: &ImapConfig,
    vault_root: &Path,
    mirror_root: Option<&Path>,
    plan: &BackupPlan,
) -> Result<AccountBackupStatus, String> {
    let client = jmap_backup_client(account).await?;
    let (list, _) = client.mailboxes().await.map_err(|e| e.to_string())?;
    let (infos, mailbox_ids) = crate::jmap::mailbox_map::mailbox_tree(&list);
    let counts: std::collections::HashMap<String, usize> = list.iter().map(|m| (m.id.clone(), m.total_emails as usize)).collect();
    let email = account.email.clone();

    // An email in several mailboxes has one id.
    let mut numbers: std::collections::HashMap<String, u64> = Default::default();
    let mut status = AccountBackupStatus { exact: true, ids: true, archive: plan.archive, external_available: mirror_root.is_some(), ..Default::default() };
    for info in &infos {
        let Some(id) = mailbox_ids.get(&info.path) else { continue };
        let count = counts.get(id).copied().unwrap_or(0);
        let local = LocalUids::read(vault_root, account_id, &email, &info.path, mirror_root).await?;
        let listed = if status.worth_listing(count, &local) {
            match client.all_email_ids(id).await {
                Ok(ids) => uids_of_ids(vault_root, account_id, &info.path, &ids, true).await.map(|uids| {
                    let emails = uids.into_iter().zip(ids);
                    emails.map(|(uid, id)| { let next = numbers.len() as u64; (uid, Some(*numbers.entry(id).or_insert(next)), false) }).collect()
                }),
                Err(e) => {
                    warn!("backup status: {} is only counted: {}", info.path, e);
                    None
                }
            }
        } else {
            None
        };
        let row = status.add(&info.path, &info.name, count, listed, local, vec![]);
        status.folders.extend(row);
    }
    Ok(status)
}

/// Compare server email counts vs local backup counts for each folder.
/// Ported from `backup.rs:311-363`'s `get_backup_status`, minus the bookmark
/// resolution: `mirror_root` is already resolved by the caller, and
/// `external_status`/`external_error` are whatever the caller already knows
/// about that resolution (see `AccountBackupStatus::external_status`'s doc
/// comment) — passed straight through onto the result, exactly as the app's
/// own wrapper enriched `get_imap_backup_status`/`get_graph_backup_status`'s
/// otherwise-`None` fields after the fact.
pub async fn get_backup_status(
    pool: &ImapPool,
    account_id: &str,
    account: &ImapConfig,
    vault_root: &Path,
    mirror_root: Option<&Path>,
    external_status: Option<String>,
    external_error: Option<String>,
    plan: &BackupPlan,
) -> Result<AccountBackupStatus, String> {
    let mut status = match account.transport() {
        crate::imap::Transport::Jmap => get_jmap_backup_status(account_id, account, vault_root, mirror_root, plan).await?,
        crate::imap::Transport::Graph => get_graph_backup_status(account_id, account, vault_root, mirror_root, plan).await?,
        crate::imap::Transport::Imap => {
            net_activity::with_purpose("backup", get_imap_backup_status(pool, account_id, account, vault_root, mirror_root, plan)).await?
        }
    };

    status.unique = (!status.unlisted).then(|| status.tally.count(status.total_server, mirror_root.is_some(), crate::clock::now_ms())).flatten();
    status.external_status = external_status;
    status.external_error = external_error;

    Ok(status)
}

// ── Local/mirror uid scanning ────────────────────────────────────────────────

/// A backup folder's vault uids, counted after the pre-sync with its mirror
/// when there is one. The run fetches every server uid missing from this set.
/// Counted before the pre-sync, a uid only the mirror held was still missing
/// once restored: the fetch downloaded it again and stored the server's copy
/// beside the restored one, under a second name.
///
/// The pre-sync runs outside the vault gate and the registry's mailbox lock (a
/// copy off a slow external drive must not block the folder's reads), so a
/// restore into the vault is not recorded row by row: the folder is
/// invalidated once, which needs no lock, and its next read lists it again.
async fn uids_after_presync(ctx: &BackupRunContext, mailbox: &str) -> Result<HashSet<u32>, String> {
    if ctx.plan.archive {
        return plan::archived_uids(ctx, mailbox).await;
    }
    let cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(&ctx.archive_ctx.root, &ctx.account_id, mailbox));
    if let Some(root) = ctx.live_mirror().map(PathBuf::from) {
        let mirror = crate::maildir::mirror_cur(&root, &ctx.account.email, mailbox)?;
        let (registry, account, name, cur) = (Arc::clone(&ctx.archive_ctx.registry), ctx.account_id.clone(), mailbox.to_string(), cur.clone());
        let run = ctx.clone();
        let started = std::time::Instant::now();
        let synced = ctx
            .on_drive("pre-sync", move |steps| {
                let uncopied = std::cell::RefCell::new((BTreeSet::new(), None::<String>));
                let steps = Steps {
                    uncopied: &|uid, why| {
                        let mut lacks = uncopied.borrow_mut();
                        lacks.0.insert(uid);
                        if !why.is_empty() {
                            lacks.1.get_or_insert_with(|| why.to_string());
                        }
                    },
                    checked: &|checked, total| {
                        if !run.drive_stuck() {
                            run.verifying(&name, checked, total);
                        }
                    },
                    ..*steps
                };
                let uids = vault_uids_after_presync_at(&registry, &account, &name, &cur, Some(&root), Some(&mirror), &steps);
                (uids, uncopied.into_inner())
            })
            .await?;
        info!("backup: {}: compared with the backup folder in {:.1}s", mailbox, started.elapsed().as_secs_f64());
        if let Some((uids, (uncopied, why))) = synced {
            let uids = uids?;
            if let Some(why) = why {
                warn!("backup: {}: {} copies are not in the backup folder: {}", mailbox, uncopied.len(), why);
                ctx.reach().coverage.why = Some(why_not_copied(&why).to_string());
            }
            ctx.compared(mailbox, uids.len(), Some(uncopied));
            return Ok(uids);
        }
    }
    let uids = tokio::task::spawn_blocking(move || scan_cur_uids(&cur)).await.map_err(|e| format!("folder listing panicked: {e}"))??;
    if ctx.mirror_root.is_some() {
        ctx.reach().coverage.why = Some(why_not_copied(DRIVE_STUCK).to_string());
    }
    ctx.compared(mailbox, uids.len(), None);
    Ok(uids)
}

/// `uids_after_presync`'s blocking half.
fn vault_uids_after_presync_at(
    reg: &VaultRegistry,
    account_id: &str,
    mailbox: &str,
    vault_cur_dir: &Path,
    mirror_root: Option<&Path>,
    mirror_dir: Option<&Path>,
    steps: &Steps,
) -> Result<HashSet<u32>, String> {
    if let (Some(root), Some(mirror_dir)) = (mirror_root, mirror_dir) {
        // An old import the vault moved out of the server's uid range is
        // still at U in the backup folder, and the copy by uid below would
        // bring it straight back: the vault's ledger goes to both sides first.
        let replayed = match (vault_cur_dir.parent(), mirror_dir.parent()) {
            (Some(vault), Some(mirror)) => crate::import_rehome::replay_at(vault, root, mirror),
            _ => false,
        };
        // The server numbered the folder anew and the vault followed: the
        // backup folder's files are other messages under the same uids.
        if let Some(now) = vault_cur_dir.parent().and_then(crate::maildir::read_generation) {
            if let Err(e) = plan::settle_generation(root, mirror_dir, None, now) {
                warn!("backup: {}: the backup folder's numbering was not noted: {}", mailbox, e);
            }
        }
        let (synced, vault_touched) = sync_locations_at(root, vault_cur_dir, mirror_dir, steps);
        (steps.step)();
        if replayed || vault_touched {
            reg.invalidate(account_id, mailbox);
        }
        if synced > 0 {
            info!("backup: pre-synced {} files between {:?} and {:?}", synced, vault_cur_dir, mirror_dir);
        }
    }
    scan_cur_uids(vault_cur_dir)
}

/// The pre-sync of one folder with its backup folder (`replay`, then the
/// copy both ways), for a caller that re-files the folder next: a Graph/IMAP
/// switch (`transport_switch`) must see the uids only the mirror still holds,
/// or the mirror copies them back under the old numbering afterwards.
pub fn presync_folder(reg: &VaultRegistry, root: &Path, account_id: &str, email: &str, mailbox: &str, mirror_root: &Path) -> Result<(), String> {
    let cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(root, account_id, mailbox));
    let mirror = crate::maildir::mirror_cur(mirror_root, email, mailbox)?;
    vault_uids_after_presync_at(reg, account_id, mailbox, &cur, Some(mirror_root), Some(&mirror), &Steps::UNWATCHED).map(|_| ())
}

/// `plan::start_afresh`, for a Graph/IMAP switch.
pub fn start_archive_afresh(root: &Path, email: &str) -> Result<bool, String> {
    plan::start_afresh(root, email).map_err(|e| plan::in_words(&e))
}

/// The folder's rehome ledger replayed onto its backup folder now, rather
/// than at the next backup run's pre-sync.
pub fn replay_folder(root: &Path, account_id: &str, email: &str, mailbox: &str, mirror_root: &Path) -> Result<(), String> {
    let mirror = crate::maildir::mirror_cur(mirror_root, email, mailbox)?;
    if let Some(mirror_mailbox) = mirror.parent() {
        crate::import_rehome::replay_at(&crate::message_store::mailbox_dir(root, account_id, mailbox), mirror_root, mirror_mailbox);
    }
    Ok(())
}

/// Every uid the vault holds in an account's folder.
fn vault_uids(root: &Path, account_id: &str, mailbox: &str) -> HashSet<u32> {
    scan_cur_uids(&crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(root, account_id, mailbox))).unwrap_or_default()
}

/// Every uid a file in the vault's Maildir message directory `cur_dir`
/// carries, by the mirror's loose rule (`message_store::loose_uids_in`).
fn scan_cur_uids(cur_dir: &Path) -> Result<HashSet<u32>, String> {
    crate::message_store::loose_uids_in(cur_dir)
}

/// Which uids of `<email>/<mailbox>` are present in an external backup
/// directory. Ported from `backup.rs:143-153`.
fn scan_external_uids(backup_path: &Path, email: &str, mailbox: &str) -> Result<HashSet<u32>, String> {
    let cur_dir = crate::maildir::mirror_cur(backup_path, email, mailbox)?;
    if !backup_path.is_dir() {
        return Err("errors.E_ABD_NO_BACKUP_DRIVE".to_string());
    }
    match crate::message_store::mirror_uids_in(&cur_dir) {
        Ok(uids) => Ok(uids),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && backup_path.is_dir() => Ok(HashSet::new()),
        Err(_) => Err("errors.E_ABD_NO_BACKUP_DRIVE".to_string()),
    }
}

/// Which uids of `<email>/<mailbox>` are present in the external mirror.
/// Ported from `backup.rs:1488-1518`'s `backup_scan_uids` command, minus the
/// bookmark resolution — `mirror_root` is already resolved by the caller.
///
/// `None` means "could not determine": the app's two `None`-returning
/// branches (no location configured at all, or one configured but
/// unreachable) both collapse into the caller's single already-resolved
/// `mirror_root: Option<&Path>` being `None` — this read path (unlike
/// `purge_uids`) treats them identically, so no separate "not configured"
/// signal is needed here. `Some(vec![])` is the positive claim "reachable,
/// confirmed nothing mirrored" — the caller must never conflate the two, see
/// the module doc's Global Constraint note.
pub fn scan_uids(mirror_root: Option<&Path>, email: &str, mailbox: &str) -> Option<Vec<u32>> {
    let root = mirror_root?;
    Some(scan_external_uids(root, email, mailbox).ok()?.into_iter().collect())
}

/// Sync files between the vault Maildir and the backup location (bidirectional).
/// - Vault files missing from backup → copy to backup keeping the Maildir
///   name (`<uid>:2,<flags>.eml`) so flags survive the round trip
/// - Backup files missing from the vault → copy to the vault, named with
///   `archived` on top of whatever flags the backup filename carried (legacy
///   `<uid>.eml` copies carry none): the vault copy the restore makes is what
///   puts the row in the list and what Clear cached emails keeps. Never
///   re-imports a message the generation repair already set aside, nor one
///   the vault removed on purpose (`vault_files::was_removed`): the backup
///   keeps its copy, the vault stays without it.
/// Returns total files synced, and whether any copy INTO the vault was
/// attempted (the caller's vault registry then lists the folder again).
fn sync_locations_at(root: &Path, vault_cur_dir: &Path, backup_dir: &Path, steps: &Steps) -> (usize, bool) {
    use std::fs;
    let mut vault_touched = false;
    let started = std::time::SystemTime::now();
    let mailbox_dir = vault_cur_dir.parent().unwrap_or(vault_cur_dir);

    // Ensure both dirs exist; if backup dir can't be created (disconnected drive), skip
    let _ = fs::create_dir_all(vault_cur_dir);
    if let Err(e) = crate::mirror_mutation::mutate_at(root, backup_dir, |dir| fs::create_dir_all(dir).map_err(|e| e.to_string())) {
        for (uid, _, _) in crate::message_store::mirror_sources_in(vault_cur_dir) {
            (steps.uncopied)(uid, &e);
        }
        return (0, false); // Backup location not available — skip sync, backup to the vault only
    }

    // Asked before each copy.
    let mut synced = copy_to_backup_at(root, vault_cur_dir, backup_dir, &mut |_| {
        (steps.step)();
        !(steps.stop)()
    }, steps.checked, steps.uncopied);
    (steps.step)();

    // Backup → Vault: copy backup .eml files that don't exist in the vault,
    // restoring flags from the backup filename (legacy `<uid>.eml` has none).
    let mut in_vault: HashSet<u32> = crate::message_store::raw_paths_in(vault_cur_dir).into_keys().collect();
    let held_before = in_vault.clone();
    let mut in_mirror: HashSet<u32> = HashSet::new();
    let mut orphaned_ids: Option<HashSet<String>> = None;
    for (uid, name, path) in crate::maildir::mirror_files(backup_dir) {
        if !name.ends_with(".eml") {
            continue;
        }
        in_mirror.insert(uid);
        // By name first: a stat per file is minutes on a cloud folder of
        // 200,000, and nearly all of them are in the vault already.
        if in_vault.contains(&uid) || path.is_dir() {
            continue;
        }
        // Before the removal records are pruned: half a listing proves nothing.
        if (steps.stop)() {
            return (synced, vault_touched);
        }
        (steps.step)();
        if crate::vault_files::was_removed(mailbox_dir, uid, &path) {
            continue;
        }
        // The mirror is keyed by uid and carries no generation of its own, so
        // a uid it holds is only as good as the generation that wrote it.
        // `orphaned/` is the one local record of which messages this
        // generation does NOT have — see orphaned_message_ids.
        let ids = orphaned_ids.get_or_insert_with(|| orphaned_message_ids(vault_cur_dir));
        if !ids.is_empty() {
            if let Some(id) = crate::maildir::read_message_id(&path) {
                if ids.contains(&id) {
                    warn!("backup: not restoring {} — the generation repair set this message aside", name);
                    continue;
                }
            }
        }
        let mut flags = crate::maildir::mirror_flags(&name);
        flags.push("archived".to_string());
        // Read whole before the vault is touched: a cloud folder can hang in
        // the read, and by the time it returns the run may have moved on.
        let Ok(raw) = std::fs::read(&path) else { continue };
        // Encrypted, and nobody typed the archive's password: it stays in the backup folder.
        let Some(raw) = crate::records::drive::open(raw) else { continue };
        if crate::maildir::message_id_in(&raw).is_some_and(|id| ids.contains(&id)) {
            continue;
        }
        if (steps.stop)() {
            return (synced, vault_touched);
        }
        // Even a failed copy can leave a partial file behind.
        vault_touched = true;
        if crate::message_store::copy_in(vault_cur_dir, uid, &flags, &raw).is_ok() {
            synced += 1;
            in_vault.insert(uid);
        }
    }
    // An empty listing may be a failed one: the records stay until a real one.
    crate::vault_files::prune_removals(mailbox_dir, started, |uid| {
        held_before.contains(&uid) || (!in_mirror.is_empty() && !in_mirror.contains(&uid))
    });

    (synced, vault_touched)
}

#[cfg(test)]
fn sync_locations(vault_cur_dir: &Path, backup_dir: &Path) -> (usize, bool) {
    // Test fixtures explicitly create their own mirror root.
    std::fs::create_dir_all(backup_dir).unwrap();
    sync_locations_at(backup_dir, vault_cur_dir, backup_dir, &Steps::UNWATCHED)
}

/// Vault → backup, the first half of `sync_locations`: copies every vault file
/// whose uid the backup does not hold, keeping the Maildir name so the flag
/// suffix travels with the message. `keep_going` is asked before each copy,
/// with the count so far; `checked` hears how many of the vault's files are
/// accounted for, `uncopied` of each one the backup still lacks. Returns how
/// many files were copied.
fn copy_to_backup_at(root: &Path, vault_cur_dir: &Path, backup_dir: &Path, keep_going: &mut dyn FnMut(usize) -> bool, checked: &dyn Fn(usize, usize), uncopied: &dyn Fn(u32, &str)) -> usize {
    let Ok(handle) = crate::mirror_mutation::MirrorRoot::resolve(root) else { return 0 };
    let Ok(backup_dir) = handle.rebase(root, backup_dir) else { return 0 };
    let mut copied = 0;
    let mut listing = MirrorListing::new();
    // One look for the whole folder. A turn at the backup folder per file it
    // already holds was 200,000 turns, each with a stat on the slowest disk
    // there is, before the first new message was fetched.
    let sources = crate::message_store::mirror_sources_in(vault_cur_dir);
    let total = sources.len();
    checked(0, total);
    let held = crate::maildir::mirror_file_map(&backup_dir);
    let deleted = crate::records::drive::deleted_in(&backup_dir);
    let mut going = true;
    for (done, (uid, name, path)) in sources.into_iter().enumerate() {
        if done > 0 { checked(done, total); }
        if held.contains_key(&uid) || deleted.contains(&uid) { continue; }
        going = going && keep_going(copied);
        if !going { uncopied(uid, ""); continue; }
        // Recheck current UID presence inside exclusion, including flag renames.
        let wrote = handle.mutate_versioned(&backup_dir, |_, revision| -> Result<bool, String> {
            listing.ensure_current(&handle, &backup_dir, revision);
            if listing.contains(uid) { return Ok(false); }
            std::fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
            let name = if name.ends_with(".eml") { name } else { format!("{name}.eml") };
            let dst = backup_dir.join(name);
            // Whole or not at all: the next run takes a file under this uid for
            // the message, also one an app that quit had half written.
            let raw = std::fs::read(&path).map_err(|e| e.to_string())?;
            crate::records::drive::put(&dst, &raw, crate::fsx::write_atomic)?;
            listing.files.insert(uid, dst);
            Ok(true)
        });
        match wrote.and_then(|w| w) {
            Ok(wrote) => copied += usize::from(wrote),
            Err(e) => uncopied(uid, &e),
        }
    }
    copied
}


/// The mirror folder of a vault-only folder (`local_folder`): its directory
/// plus the marker's creation stamp. A folder deleted and then imported again
/// the same day gets the same name and restarts at the same uids, so a mirror
/// keyed by the name alone would hold the deleted folder's message under each
/// reused uid, and the new one would never be copied.
fn local_mirror_name(dir: &str, marker: &crate::local_folder::Marker) -> String {
    format!("{dir} ({})", marker.created)
}

/// The account's vault-only folders, mirrored into the backup location. One
/// way only, vault to backup: every delete in such a folder is a local one
/// with no server copy and no mirror purge, and the restore half of
/// `sync_locations` would bring each deleted message back on the next run.
/// The vault is only read, so this takes no gate and no registry lock. A
/// folder with no `cur/` holds no mail and is skipped; a backup folder that
/// cannot be made (the drive is gone) is skipped, as the pre-sync does.
///
/// Runs before the server folders, so a server that cannot be listed (or a
/// Graph token that is missing) does not keep the only copy of this mail off
/// the backup drive. It reports one progress frame per folder, named by its
/// display name, and again every `PROGRESS_EVERY` copies so the app's stall
/// watchdog sees a long first copy working. Local folders are not in
/// `total_folders`/`completed_folders`: those are the server-folder resume
/// checkpoint the app feeds back as `skip_folders`.
fn mirror_local_folders(ctx: &BackupRunContext, steps: &Steps) {
    const PROGRESS_EVERY: usize = 500;
    let Some(mirror_root) = ctx.mirror_root.as_deref() else { return };
    // The account dir an import writes: keyed by the sanitized id.
    let account_dir = crate::vault_files::account_dir(
        &ctx.archive_ctx.root.join("Maildir"),
        &crate::search_index::text::vault_dir_name(&ctx.account_id),
    );
    let folders = match crate::local_folder::list(&account_dir) {
        Ok(folders) => folders,
        Err(e) => {
            warn!("backup: local folders of {} not listed: {}", ctx.account_id, e);
            return;
        }
    };
    let cancelled = || (steps.stop)();
    for (dir, marker) in folders {
        if cancelled() {
            return;
        }
        let cur = crate::message_store::maildir_messages_dir(&account_dir.join(&dir));
        // A folder holding JMAP records only has mail too.
        if !matches!(crate::message_store::has_message_dir(&account_dir.join(&dir)), Ok(true)) {
            continue;
        }
        let frame = || BackupProgress {
            account_id: ctx.account_id.clone(),
            folder: marker.name.clone(),
            total_folders: 0,
            completed_folders: ctx.skip_folders,
            total_emails: 0,
            completed_emails: 0,
            errors: 0,
            active: true,
            last_error: None,
            missing_in_folder: 0,
            checked_in_folder: 0,
            to_check_in_folder: 0,
            cancelled: false,
            success: true,
            external_copy_ok: true,
            external_copy_error: None,
            external_copy_failed_count: 0,
            stop_reason: None,
            limit_bytes: None,
            resume_after_ms: None,
            done_folders: 0,
            open_folders: Vec::new(),
            coverage: None,
        };
        (ctx.on_progress)(frame());
        let backup_dir = match crate::maildir::mirror_cur(Path::new(mirror_root), &ctx.account.email, &local_mirror_name(&dir, &marker)) {
            Ok(dir) => dir,
            Err(e) => {
                warn!("backup: local mirror refused: {}", e);
                continue;
            }
        };
        let copied = copy_to_backup_at(Path::new(mirror_root), &cur, &backup_dir, &mut |done| {
            if done > 0 {
                (steps.step)();
                if done % PROGRESS_EVERY == 0 {
                    (ctx.on_progress)(frame());
                }
            }
            !cancelled()
        }, &|_, _| {}, &|_, _| {});
        (steps.step)();
        if copied > 0 {
            info!("backup: mirrored {} files of local folder {} to {:?}", copied, dir, backup_dir);
        }
    }
}

/// `mirror_local_folders` off the runtime workers: directory listings and file
/// copies on whatever drive the vault and the backup are on.
/// What every runner does before it lists a folder. Drain BEFORE any
/// mirroring work: a run that copies first would put back the very files the
/// queue is about to delete. The contacts copy is IMAP's and Graph's only
/// (`mirror_contacts`): the JMAP runner has none.
async fn backup_prelude(ctx: &BackupRunContext, mirror_contacts: bool) -> Result<(), String> {
    if ctx.plan.archive {
        plan::mark(ctx).await?;
    }
    if ctx.mirror_root.is_some() && !ctx.drive_stuck() {
        drain_purge_queue_blocking(ctx).await?;
    }
    records_begin(ctx).await?;
    if !ctx.drive_stuck() {
        mirror_local_folders_blocking(ctx).await;
    }
    if mirror_contacts && !ctx.drive_stuck() {
        mirror_contacts_blocking(ctx).await;
    }
    ctx.recall().await;
    Ok(())
}

/// An account that keeps records (`crate::records`) has the run in its log. An archive that cannot
/// be written to ends the run; a full copy goes on without its backup folder.
async fn records_begin(ctx: &BackupRunContext) -> Result<(), String> {
    let Some(root) = ctx.live_mirror().map(PathBuf::from) else { return Ok(()) };
    let email = ctx.account.email.clone();
    let begun = ctx
        .on_drive("records", move |steps| {
            crate::records::drive::begin(&root, &email, |_, _| {
                (steps.step)();
                !(steps.stop)()
            })
        })
        .await?;
    match begun {
        Some(Err(e)) if ctx.plan.archive => Err(plan::in_words(&e)),
        Some(Err(e)) => {
            warn!("backup: records not kept: {e}");
            Ok(())
        }
        _ => Ok(()),
    }
}

async fn records_end(ctx: &BackupRunContext, done: &Result<BackupResult, String>) {
    let Some(root) = ctx.live_mirror().map(PathBuf::from) else { return };
    let email = ctx.account.email.clone();
    let (saved, failed, why) = match done {
        Ok(r) => (r.emails_backed_up, r.errors + r.external_copy_failed_count, r.error_message.clone().or(r.external_copy_error.clone())),
        Err(e) => (0, 0, Some(e.clone())),
    };
    let ended = ctx.on_drive("records", move |_| crate::records::drive::end(&root, &email, saved, failed, why.as_deref())).await;
    if let Ok(Some(Err(e))) = ended {
        warn!("backup: the run is not in the records: {e}");
    }
}

async fn mirror_local_folders_blocking(ctx: &BackupRunContext) {
    let run = ctx.clone();
    if let Err(e) = ctx.on_drive("local folder copy", move |steps| mirror_local_folders(&run, steps)).await {
        warn!("backup: the local folder pass panicked: {}", e);
    }
}

/// `mirror_contacts` off the runtime workers, for the vault and the backup drive.
async fn mirror_contacts_blocking(ctx: &BackupRunContext) {
    let Some(mirror_root) = ctx.mirror_root.clone() else { return };
    let (root, gate) = (ctx.archive_ctx.root.clone(), Arc::clone(&ctx.archive_ctx.gate));
    let done = ctx.on_drive("contacts copy", move |_| mirror_contacts(&root, Path::new(&mirror_root), &gate)).await;
    match done {
        Ok(Some(Err(e))) => warn!("backup: the contacts copy failed: {}", e),
        Err(e) => warn!("backup: the contacts pass panicked: {}", e),
        Ok(Some(Ok(())) | None) => {}
    }
}

/// The contacts safety copy (`Contacts/contacts.vcf`, written by the daemon's
/// people snapshot) rides along with the mail. Vault to backup whenever the
/// bytes differ: custody is the truth, so the vault copy always wins. Backup to
/// vault only when the vault has no copy at all (a restored or fresh vault);
/// that write runs under the vault gate like every other vault write.
fn mirror_contacts(vault_root: &Path, mirror_root: &Path, gate: &crate::archive::ArchiveGate) -> Result<(), String> {
    if !mirror_root.is_dir() { return Err("Backup folder unavailable".into()); }
    let rel = Path::new("Contacts").join("contacts.vcf");
    let (vault, mirror) = (vault_root.join(&rel), mirror_root.join(&rel));
    let put = |dst: &Path, bytes: &[u8]| -> Result<(), String> {
        if let Some(dir) = dst.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        write_durable(dst, bytes).map_err(|e| e.to_string())
    };
    match std::fs::read(&vault) {
        Ok(bytes) => {
            if std::fs::read(&mirror).map_or(true, |held| held != bytes) {
                put(&mirror, &bytes)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match std::fs::read(&mirror) {
            Ok(bytes) => gate(&mut || put(&vault, &bytes)),
            Err(_) => Ok(()),
        },
        Err(e) => Err(e.to_string()),
    }
}

/// Message-IDs the generation repair moved out of the uid namespace.
///
/// `orphaned/` is the repair's own record that a file is not this generation's:
/// it read the Message-ID, found no uid the current server gives it, and set the
/// file aside rather than delete it. The backup mirror still holds that same
/// message under its OLD uid, and the restore direction above would copy it
/// straight back into `cur/` — undoing the repair on every backup run, forever,
/// because `.uidvalidity` now matches the server and `repair_generation` no-ops.
///
/// Built lazily by the caller — a sync with nothing to restore never reads it.
fn orphaned_message_ids(vault_cur_dir: &Path) -> HashSet<String> {
    let orphan_dir = match vault_cur_dir.parent() {
        Some(p) => p.join(crate::maildir::ORPHAN_DIR),
        None => return HashSet::new(),
    };
    let mut ids = HashSet::new();
    if let Ok(entries) = std::fs::read_dir(&orphan_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                continue;
            }
            if let Some(id) = crate::maildir::read_message_id(&entry.path()) {
                ids.insert(id);
            }
        }
    }
    ids
}

// ── Flag catch-up ─────────────────────────────────────────────────────────────

/// Flag changes per call of `apply_flags`, which holds the flag writer and the
/// mailbox's lock: a star or read toggle waits for one batch, not the folder.
pub const FLAG_BATCH: usize = 2000;

/// Entries compared per hold of the custody store. Small: on a vault on an
/// external drive 1,000 entries have cost 6 s, and a foreground read waits.
pub const CUSTODY_PAGE: usize = 100;

/// `changes` cut down to the messages a copy of which (vault file, mirror
/// file, custody entry) says something else, then applied batch by batch.
/// Every step is progress for the stall watchdog.
async fn catch_up_flags(ctx: &BackupRunContext, mailbox: &str, changes: Vec<FlagChange>) -> Result<(), String> {
    // `apply_flags` writes the backup folder too: with that one hanging, the
    // next run catches up.
    if ctx.drive_stuck() {
        return Ok(());
    }
    let Some(mut changes) = only_behind(ctx, mailbox, changes).await? else { return Ok(()) };
    let mut total = Applied::default();
    while !changes.is_empty() && !ctx.cancel.load(Ordering::Relaxed) {
        let batch: Vec<FlagChange> = changes.drain(..changes.len().min(FLAG_BATCH)).collect();
        let (apply, name) = (Arc::clone(&ctx.apply_flags), mailbox.to_string());
        let Some(result) = ctx.on_drive("flag catch-up", move |_| (apply)(&name, &batch)).await? else { break };
        let failed = result.is_err();
        let applied = map_flag_catchup_outcome(result, &ctx.account_id, mailbox);
        total.renamed += applied.renamed;
        total.mirrored += applied.mirrored;
        total.index_patched += applied.index_patched;
        if failed {
            break; // the next run heals the rest
        }
        (ctx.pulse)();
    }
    if total.total() > 0 {
        info!(
            "backup: {}: flags caught up on {} vault, {} mirror, {} custody",
            mailbox, total.renamed, total.mirrored, total.index_patched
        );
    }
    Ok(())
}

/// Those of `changes` some copy does not say yet. Reads only: nothing a star
/// or read toggle waits on is held for longer than one page of entries.
/// `None` when the backup folder hung.
async fn only_behind(ctx: &BackupRunContext, mailbox: &str, changes: Vec<FlagChange>) -> Result<Option<Vec<FlagChange>>, String> {
    if changes.is_empty() {
        return Ok(Some(changes));
    }
    let dirs = crate::vault_flags::dirs_for(
        &ctx.archive_ctx.root,
        &ctx.account_id,
        mailbox,
        Some(&ctx.account.email),
        ctx.mirror_root.as_deref(),
    );
    let custody_behind = Arc::clone(&ctx.custody_behind);
    let name = mailbox.to_string();
    ctx.on_drive("flag comparison", move |steps| {
        let mut behind = crate::vault_flags::files_behind(&dirs, &changes);
        (steps.step)();
        for page in changes.chunks(CUSTODY_PAGE) {
            if (steps.stop)() {
                break; // the caller stops before its first batch
            }
            match custody_behind(&name, page) {
                Ok(uids) => behind.extend(uids),
                // Not known is not the same: written as before.
                Err(e) => {
                    warn!("backup: {}: entry flags not compared: {}", name, e);
                    behind.extend(page.iter().map(|c| c.uid));
                }
            }
            (steps.step)();
        }
        changes.into_iter().filter(|c| behind.contains(&c.uid)).collect()
    })
    .await
}

/// One flag change per server uid the vault holds, carrying the server's flags
/// plus `archived`: every copy this run counted as backed up is a vault copy,
/// and `A` is what says so.
fn catch_up_changes(server_flags: &[(u32, Vec<String>)], local_uids: &HashSet<u32>) -> Vec<FlagChange> {
    server_flags
        .iter()
        .filter(|(uid, _)| local_uids.contains(uid))
        .map(|(uid, flags)| {
            let mut flags = flags.clone();
            flags.push("archived".to_string());
            FlagChange { uid: *uid, flags, on: None }
        })
        .collect()
}

/// A daemon hiccup on the flag catch-up call (a restart, a build-id mismatch)
/// must not fail an account whose folders otherwise saved everything:
/// `apply_everywhere` was infallible and swallowed a custody-patch failure on
/// its own before it. Warn and fall back to `Applied::default()` — the next
/// run's `catch_up_changes` recomputes the same set from `local_uids`, so the
/// heal retries on its own instead of failing the whole account run.
fn map_flag_catchup_outcome(outcome: Result<Applied, String>, account_id: &str, mailbox_path: &str) -> Applied {
    match outcome {
        Ok(applied) => applied,
        Err(e) => {
            warn!("backup: {}/{} flag catch-up failed: {}", account_id, mailbox_path, e);
            Applied::default()
        }
    }
}

// ── What to tell the user ────────────────────────────────────────────────────

/// `None` when nothing failed — the caller renders a plain success. Otherwise
/// the count AND the server's own words, because "Unknown error" on an
/// otherwise complete backup is what trains people to ignore the alarm.
fn partial_error_message(errors: usize, backed_up: usize, last_error: Option<&str>) -> Option<String> {
    if errors == 0 {
        return None;
    }
    let attempted = backed_up + errors;
    let head = format!("{} of {} message{} could not be fetched", errors, attempted, if attempted == 1 { "" } else { "s" });
    Some(match last_error {
        Some(e) if !e.trim().is_empty() => format!("{}. Last error: {}", head, e.trim()),
        _ => format!("{}.", head),
    })
}

// ── Mailboxes ─────────────────────────────────────────────────────────────────

/// Flatten nested mailbox tree into a flat list
fn flatten_mailboxes(mailboxes: &[imap::MailboxInfo]) -> Vec<&imap::MailboxInfo> {
    let mut result = Vec::new();
    for m in mailboxes {
        result.push(m);
        if !m.children.is_empty() {
            result.extend(flatten_mailboxes(&m.children));
        }
    }
    result
}

// ── Pending backup purge queue ──────────────────────────────────────────────
//
// The external backup volume is routinely absent (unplugged drive, unmounted
// network share). "Delete everywhere" must still complete, so uids whose mirror
// copy could not be reached are parked here and applied on the next backup run.
// Ported from `backup.rs:190-260`. Task 3 adds `queue_purge` (the writer side)
// and `purge_uids` (the full `backup_purge_uids` decision: purge now vs queue
// for later vs no-op when nothing is configured) below `purge_backup_files`.

#[cfg(test)]
fn read_purge_queue(data_dir: &Path) -> std::collections::BTreeMap<String, Vec<u32>> {
    // A store that will not open must not brick delete-everywhere; start over
    // rather than error, the same thing the JSON reader did with a corrupt file.
    crate::app_db::with(data_dir, |conn| Ok(crate::app_db::ops::purge_read(conn))).unwrap_or_default()
}

#[cfg(test)]
fn write_purge_queue(data_dir: &Path, q: &std::collections::BTreeMap<String, Vec<u32>>) -> Result<(), String> {
    crate::app_db::with(data_dir, |conn| crate::app_db::ops::purge_write(conn, q))
}

/// Delete every mirror file under `<root>/<email>/<mailbox>/cur/` whose uid is
/// in `uids`. Returns how many files were removed.
fn purge_backup_files(root: &Path, email: &str, mailbox: &str, uids: &HashSet<u32>) -> Result<usize, String> {
    let handle = crate::mirror_mutation::MirrorRoot::resolve(root)?;
    let cur = crate::maildir::mirror_cur(handle.path(), email, mailbox)?;
    // Whatever may not be deleted is no error: the mail left everywhere else, and the archive keeps it.
    let asked = uids.iter().copied().collect::<Vec<_>>();
    let allowed = crate::records::drive::may_delete(handle.path(), email, mailbox, &asked, plan::is_archive(handle.path(), email))?;
    let wanted = allowed.into_iter().collect::<Vec<_>>();
    let mut removed = 0;
    for chunk in wanted.chunks(100) {
        handle.mutate(|_| {
            for (uid, _, path) in crate::maildir::mirror_files(&cur) {
                if !chunk.contains(&uid) { continue; }
                match std::fs::remove_file(&path) {
                    Ok(()) => removed += 1,
                    Err(e) => warn!("backup purge: failed to remove {:?}: {}", path, e),
                }
            }
            Ok(())
        })?;
    }
    Ok(removed)
}

/// Queue `uids` of `<email>/<mailbox>` for purge next time the mirror is
/// reachable. Ported from `backup.rs:214-226`.
fn queue_purge(data_dir: &Path, email: &str, mailbox: &str, uids: &[u32]) -> Result<(), String> {
    crate::maildir::mirror_cur(Path::new("."), email, mailbox)?;
    crate::app_db::with(data_dir, |conn| crate::app_db::ops::purge_append_legacy(conn,
        &std::collections::BTreeMap::from([(format!("{}|{}",email,mailbox),uids.to_vec())])))
}

/// What `purge_uids` did: files removed now, or uids queued for the next
/// reachable run.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct PurgeOutcome {
    pub removed: usize,
    pub queued: usize,
}

/// Delete `uids` of `<email>/<mailbox>` from the external mirror now if it's
/// reachable, or queue them for the next backup run that can reach it.
/// Ported from `backup.rs:1443-1480`'s `backup_purge_uids` command, minus the
/// bookmark resolution (`resolve_backup_path`) that stays with the Tauri
/// shell — `mirror_root` is already resolved by the caller, `None` meaning
/// either "not configured" or "configured but unreachable". `external_status`
/// disambiguates those two exactly as `external_location::get_external_location`
/// did for the app-side command (the daemon has no bookmark API to call that
/// itself — `main.rs`'s module-list comment). A missing `external_status`
/// (`None`) is treated as `"not_configured"`: the guard this queue exists to
/// keep ("no backup configured at all is not a queue-worthy event") must fail
/// closed, not open, when a caller omits the field.
pub fn purge_uids(
    data_dir: &Path,
    mirror_root: Option<&Path>,
    external_status: Option<&str>,
    email: &str,
    mailbox: &str,
    uids: &[u32],
) -> Result<PurgeOutcome, String> {
    if mirror_root.is_some() || external_status.unwrap_or("not_configured") != "not_configured" {
        crate::maildir::mirror_cur(mirror_root.unwrap_or_else(|| Path::new(".")), email, mailbox)?;
    }
    if uids.is_empty() {
        return Ok(PurgeOutcome { removed: 0, queued: 0 });
    }

    let Some(root) = mirror_root else {
        if external_status.unwrap_or("not_configured") == "not_configured" {
            return Ok(PurgeOutcome { removed: 0, queued: 0 });
        }
        queue_purge(data_dir, email, mailbox, uids)?;
        info!("backup purge: mirror unreachable, queued {} uids for {}/{}", uids.len(), email, mailbox);
        return Ok(PurgeOutcome { removed: 0, queued: uids.len() });
    };

    let uid_set: HashSet<u32> = uids.iter().copied().collect();
    let removed = purge_backup_files(root, email, mailbox, &uid_set)?;
    info!("backup purge: removed {} mirror files for {}/{}", removed, email, mailbox);
    Ok(PurgeOutcome { removed, queued: 0 })
}

/// Native protected purge outcomes are per target. Queued means a durable
/// protected offline obligation; an online partial failure stays unresolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MirrorPurgeIssue {
    MissingProof, InvalidProof, Conflict, Unavailable, Listing, Read,
    Mismatch, Remove, Storage, Acknowledgement,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProvedPurgeOutcome {
    Removed { files: usize },
    Queued,
    Unconfigured,
    Unresolved { removed: usize, reason: MirrorPurgeIssue },
}

/// One target, fresh complete fallible listing, every same-UID candidate.
/// Called off runtime workers with no DB/vault/coordinator lock. Native
/// replacement stays excluded from byte read through actual unlink.
fn purge_proved_files(root: &Path, proof: &crate::app_db::ops::MirrorPurgeProof) -> (usize, Option<MirrorPurgeIssue>) {
    let Ok(handle) = crate::mirror_mutation::MirrorRoot::resolve(root) else { return (0,Some(MirrorPurgeIssue::Unavailable)); };
    let target = proof.target();
    let result = handle.mutate(|root| {
        let cur = crate::maildir::mirror_cur(root,&target.email,&target.mailbox)?;
        if crate::records::drive::may_delete(root, &target.email, &target.mailbox, &[target.uid], plan::is_archive(root, &target.email))?.is_empty() { return Ok((0, None)); }
        // Collect before deleting anything so an incomplete listing cannot
        // masquerade as confirmed absence or first-entry-only success.
        let candidates = match crate::maildir::try_mirror_files(&cur) {
            Ok(entries) => entries,
            Err(_) => return Ok((0,Some(MirrorPurgeIssue::Listing))),
        };
        let mut removed = 0;
        let mut issue = None;
        for (uid, _, path) in candidates {
            if uid != target.uid { continue; }
            let raw = match std::fs::read(&path) {
                Ok(raw) => raw,
                Err(_) => { issue.get_or_insert(MirrorPurgeIssue::Read); continue; }
            };
            if crate::records::drive::mail_hash(&raw) != proof.sha256() {
                issue.get_or_insert(MirrorPurgeIssue::Mismatch);
                continue;
            }
            #[cfg(test)]
            tests::protected_before_unlink();
            match std::fs::remove_file(&path) {
                Ok(()) => removed += 1,
                Err(_) => { issue.get_or_insert(MirrorPurgeIssue::Remove); }
            }
        }
        Ok((removed,issue))
    });
    result.unwrap_or((0,Some(MirrorPurgeIssue::Unavailable)))
}

/// Synchronous native capability: callers run the entire call on blocking
/// execution and hold external access until it returns. Proof comes from an
/// already native-validated original artifact, never a frontend digest.
/// Persist before immediate effects so legacy/conflicting obligations refuse
/// before unlink. No DB lock crosses root resolution, guard waiting or IO.
pub fn purge_proved(
    data_dir: &Path, mirror_root: Option<&Path>, external_status: Option<&str>,
    target: &crate::app_db::ops::MirrorPurgeTarget,
    proof: Option<&crate::app_db::ops::MirrorPurgeProof>,
) -> ProvedPurgeOutcome {
    use crate::app_db::ops::{self,PurgeEnqueue};
    use ProvedPurgeOutcome::{Unconfigured,Unresolved,Queued,Removed};
    if mirror_root.is_none() && external_status.unwrap_or("not_configured") == "not_configured" { return Unconfigured; }
    let Some(proof) = proof else { return Unresolved{removed:0,reason:MirrorPurgeIssue::MissingProof}; };
    if proof.target() != target { return Unresolved{removed:0,reason:MirrorPurgeIssue::InvalidProof}; }
    let queued = crate::app_db::with(data_dir, |conn| {
        if ops::purge_enqueue_proved(conn,proof)? == PurgeEnqueue::Conflict { return Ok(None); }
        let item = ops::purge_get(conn,target)?;
        Ok(item.filter(|item| item.proved().as_ref() == Ok(proof)))
    });
    let item = match queued {
        Ok(Some(item)) => item,
        Ok(None) => return Unresolved{removed:0,reason:MirrorPurgeIssue::Conflict},
        Err(_) => return Unresolved{removed:0,reason:MirrorPurgeIssue::Storage},
    };
    let Some(root) = mirror_root else { return Queued; };
    let (removed,issue) = purge_proved_files(root,proof);
    if let Some(reason) = issue { return Unresolved{removed,reason}; }
    match crate::app_db::with(data_dir, |conn| ops::purge_ack(conn,&item)) {
        Ok(true) => Removed{files:removed},
        _ => Unresolved{removed,reason:MirrorPurgeIssue::Acknowledgement},
    }
}

/// Keep queue IO, canonicalization and root-guard waits off runtime workers.
/// The caller awaits completion before any account mirroring begins.
async fn drain_purge_queue_blocking(ctx: &BackupRunContext) -> Result<(), String> {
    let Some(root) = ctx.mirror_root.as_ref().map(PathBuf::from) else { return Ok(()) };
    let (data_dir, email, archive) = (ctx.app_dir.clone(), ctx.account.email.clone(), ctx.plan.archive);
    ctx.on_drive("backup purge", move |steps| {
        if !archive {
            if let Err(e) = plan::set_mark(&root, &email, false) {
                warn!("backup: the archive mark was not removed: {e}");
            }
        }
        drain_purge_queue_watched(&data_dir, &root, steps)
    }).await?;
    Ok(())
}

/// Snapshot evidence, release app.db, perform one bounded mirror target,
/// release root exclusion, then conditionally acknowledge that exact payload.
fn drain_purge_queue_watched(data_dir: &Path, root: &Path, steps: &Steps) -> usize {
    use crate::app_db::ops;
    let items = match crate::app_db::with(data_dir,ops::purge_items) {
        Ok(items) => items,
        Err(e) => { warn!("backup purge: queue snapshot failed: {e}"); return 0; }
    };
    let mut removed_total = 0;
    for item in items {
        if (steps.stop)() { break; }
        (steps.step)();
        let (removed,complete) = if item.proof_json.is_some() {
            let Ok(proof) = item.proved() else { continue; };
            let (removed,issue) = purge_proved_files(root,&proof);
            (removed,issue.is_none())
        } else {
            // Explicit compatibility policy only. Legacy rows never acquire
            // native proof from today's mirror and never authorize new work.
            let Some((email,mailbox)) = item.scope.split_once('|') else { continue; };
            let Ok(cur) = crate::maildir::mirror_cur(root,email,mailbox) else { continue; };
            if !cur.exists() { continue; }
            match purge_backup_files(root,email,mailbox,&HashSet::from([item.uid])) {
                Ok(removed) => (removed,true),
                Err(_) => continue,
            }
        };
        removed_total += removed;
        if complete {
            if let Err(e) = crate::app_db::with(data_dir,|conn| ops::purge_ack(conn,&item)) {
                warn!("backup purge: item acknowledgement failed: {e}");
            }
        }
    }
    removed_total
}

#[cfg(test)]
fn drain_purge_queue(data_dir: &Path, root: &Path) -> usize {
    drain_purge_queue_watched(data_dir, root, &Steps::UNWATCHED)
}

// ── On-demand mirror copy ─────────────────────────────────────────────────────
//
// `archive_emails` with no mirror writes only the vault, and a whole-account
// backup run is the only thing that fills the drive otherwise. "Archive, Back
// up & Delete" (and the account-wide archive job after it) needs the chosen
// messages on the drive, and needs proof they are there, before anything is
// removed from the server. `copy_uids_to_mirror` is that step: the vault file
// is copied under its own Maildir name (as `sync_locations` and the archive's
// own mirror write do, so flags survive a restore), and every copy the drive
// holds is then checked against the vault file, not merely found by uid.
//
// It reads the vault and writes only the mirror, so it takes no vault lock; the
// daemon handler checks the vault is reachable (`common::vault_root`, the same
// read-side gate `backup_status` uses) and runs it on the blocking pool. Each
// file is one small unit (read, atomic temp-dotfile write, rename, read-back),
// so a caller batching a large selection never holds anything for long.

/// The caller-owned listing of one mirror folder (`<mirror>/<email>/<mailbox>/cur`).
///
/// A `read_dir` of a backup-drive folder is the slowest disk access the app
/// makes (memory `project_backup_hangs_on_slow_external_drive`), so a caller
/// copying in batches builds ONE listing, passes it to every
/// `copy_uids_to_mirror_listed` call and lets each copy it lands join it. The
/// listing is bound to the folder it was read for: a call for another folder
/// reads that folder again.
#[derive(Debug, Default)]
pub struct MirrorListing {
    dir: Option<PathBuf>,
    files: std::collections::HashMap<u32, PathBuf>,
    loads: usize,
    root: Option<crate::mirror_mutation::MirrorRoot>,
    revision: Option<u64>,
}

impl MirrorListing {
    pub fn new() -> Self {
        Self::default()
    }

    /// How many times a folder has been read from disk into this listing.
    pub fn loads(&self) -> usize {
        self.loads
    }

    /// Whether the listing holds `uid` (under any mirror filename shape).
    pub fn contains(&self, uid: u32) -> bool {
        self.files.contains_key(&uid)
    }

    /// Forget everything; the next call reads the folder again.
    pub fn invalidate(&mut self) {
        self.dir = None;
        self.files.clear();
        self.root = None;
        self.revision = None;
    }

    pub(crate) fn ensure_current(&mut self, root: &crate::mirror_mutation::MirrorRoot, cur_dir: &Path, revision: u64) {
        if self.dir.as_deref() != Some(cur_dir)
            || !self.root.as_ref().is_some_and(|old| old.same_guard(root))
            || self.revision != Some(revision) {
            self.files = crate::maildir::mirror_file_map(cur_dir);
            self.dir = Some(cur_dir.to_path_buf());
            self.loads += 1;
            self.root = Some(root.clone());
        }
        self.revision = Some(revision.wrapping_add(1));
    }
}

/// What `copy_uids_to_mirror` did with each requested uid. Every requested uid
/// lands in exactly one of `verified`, `missing`, `mismatched` or `failed`;
/// `copied` is the subset of `verified` this call had to write.
///
/// Only `verified` may be treated as "the drive holds this message". The other
/// three all mean "keep it on the server", for different reasons:
/// - `missing`: the vault has no file for the uid, so there is nothing to copy;
/// - `mismatched`: the drive already holds something else for the uid (another
///   message, or a truncated copy). It is left exactly as it was;
/// - `failed`: the write or the read-back failed (drive full, unplugged, I/O error).
#[derive(Serialize, Debug, PartialEq, Eq, Default, Clone)]
pub struct MirrorCopyOutcome {
    pub copied: Vec<u32>,
    pub verified: Vec<u32>,
    pub missing: Vec<u32>,
    pub mismatched: Vec<u32>,
    pub failed: Vec<u32>,
}

/// `copy_uids_to_mirror_listed` with a listing built for this one call.
pub fn copy_uids_to_mirror(
    vault_root: &Path,
    mirror_root: &Path,
    account_id: &str,
    email: &str,
    mailbox: &str,
    uids: &[u32],
) -> Result<MirrorCopyOutcome, String> {
    copy_uids_to_mirror_listed(vault_root, mirror_root, account_id, email, mailbox, uids, &mut MirrorListing::new())
}

/// Copy the vault files of `uids` (`<vault>/Maildir/<account_id>/<mailbox>/cur`)
/// to the mirror (`<mirror_root>/<email>/<mailbox>/cur`) and verify each one.
///
/// - An archived vault copy (`A`) is preferred over a working-cache copy of the
///   same uid.
/// - The mirror name is the vault name, so flags travel with the message.
/// - A drive copy is never overwritten. When the mirror already holds the uid
///   (under any name shape) it is compared with the vault file: the same
///   message counts as present and nothing is written, anything else is
///   `mismatched` and left alone.
/// - "The same message" is the same length and the same Message-ID (a message
///   without one must match byte for byte). A file merely found under the uid
///   is not proof: uids are per mailbox and a drive is shared over years.
/// - A fresh copy is written to a temp dotfile and renamed into place, read
///   back and compared the same way; a copy that fails the check is removed and
///   reported `failed`.
///
/// `Err` when the names are unsafe, the mirror root is not there, or its folder cannot be made:
/// the caller treats that as "backup unreachable" for the whole batch. The root
/// itself is never created, so an unplugged drive cannot be replaced by a folder
/// on the internal disk.
pub fn copy_uids_to_mirror_listed(
    vault_root: &Path,
    mirror_root: &Path,
    account_id: &str,
    email: &str,
    mailbox: &str,
    uids: &[u32],
    listing: &mut MirrorListing,
) -> Result<MirrorCopyOutcome, String> {
    crate::maildir::mirror_cur(mirror_root, email, mailbox)?;
    if uids.is_empty() {
        return Ok(MirrorCopyOutcome::default());
    }
    if !mirror_root.is_dir() {
        return Err("Backup folder unavailable".to_string());
    }
    let wanted: HashSet<u32> = uids.iter().copied().collect();
    let sources = crate::message_store::archived_first_paths(vault_root, account_id, mailbox, &wanted);
    copy_uids_to_mirror_from(vault_root, mirror_root, account_id, email, mailbox, uids, listing, &sources)
}

/// `copy_uids_to_mirror_listed` with the vault side given by the caller: the
/// file per uid from a listing it already holds (the Archive & delete job's
/// archived listing of the folder, kept across batches), so no call lists the
/// vault folder. A uid the map lacks is `missing`; a listed path renamed
/// since (a flag change) is resolved by uid once more, as with a fresh listing.
#[allow(clippy::too_many_arguments)]
pub fn copy_uids_to_mirror_from(
    vault_root: &Path,
    mirror_root: &Path,
    account_id: &str,
    email: &str,
    mailbox: &str,
    uids: &[u32],
    listing: &mut MirrorListing,
    sources: &std::collections::HashMap<u32, PathBuf>,
) -> Result<MirrorCopyOutcome, String> {
    copy_uids_to_mirror_checked(vault_root,mirror_root,account_id,email,mailbox,uids,listing,sources,None)
}

/// User bulk copying uses the exact bytes proved by its archive/store result.
/// Legacy backup callers retain their existing Message-ID/length comparison.
pub fn copy_uids_to_mirror_proved(
    vault_root: &Path,
    mirror_root: &Path,
    account_id: &str,
    email: &str,
    mailbox: &str,
    uids: &[u32],
    sources: &std::collections::HashMap<u32, PathBuf>,
    expected: &std::collections::HashMap<u32, String>,
) -> Result<MirrorCopyOutcome, String> {
    copy_uids_to_mirror_checked(
        vault_root,
        mirror_root,
        account_id,
        email,
        mailbox,
        uids,
        &mut MirrorListing::new(),
        sources,
        Some(expected),
    )
}

fn copy_uids_to_mirror_checked(
    vault_root: &Path,
    mirror_root: &Path,
    account_id: &str,
    email: &str,
    mailbox: &str,
    uids: &[u32],
    listing: &mut MirrorListing,
    sources: &std::collections::HashMap<u32, PathBuf>,
    expected: Option<&std::collections::HashMap<u32, String>>,
) -> Result<MirrorCopyOutcome, String> {
    crate::maildir::mirror_cur(mirror_root, email, mailbox)?;
    if uids.is_empty() { return Ok(MirrorCopyOutcome::default()); }
    let handle = crate::mirror_mutation::MirrorRoot::resolve(mirror_root)?;
    let mirror_cur = crate::maildir::mirror_cur(handle.path(), email, mailbox)?;
    let mut out = MirrorCopyOutcome::default();

    let mut seen: HashSet<u32> = HashSet::new();
    let wanted: Vec<u32> = uids.iter().copied().filter(|u| seen.insert(*u)).collect();

    for uid in wanted {
        let Some(src) = sources.get(&uid) else {
            out.missing.push(uid);
            continue;
        };
        let result = handle.mutate_versioned(&mirror_cur, |_, revision| {
            if std::fs::create_dir_all(&mirror_cur).is_err() { return CopyOne::Failed; }
            listing.ensure_current(&handle, &mirror_cur, revision);
            copy_one_to_mirror(
            vault_root,
            account_id,
            mailbox,
            uid,
            src,
            &mirror_cur,
            listing,
            expected.and_then(|expected| expected.get(&uid).map(String::as_str)),
        )
        }).unwrap_or(CopyOne::Failed);
        match result {
            CopyOne::Copied => {
                out.copied.push(uid);
                out.verified.push(uid);
            }
            CopyOne::Present => out.verified.push(uid),
            CopyOne::VaultGone => out.missing.push(uid),
            CopyOne::Mismatch => out.mismatched.push(uid),
            CopyOne::Failed => out.failed.push(uid),
        }
        // One small unit per file: let a foreground read run between two.
        std::thread::yield_now();
    }
    info!(
        "backup copy: {}/{} {} requested: {} copied, {} verified, {} missing, {} mismatched, {} failed",
        email,
        mailbox,
        seen.len(),
        out.copied.len(),
        out.verified.len(),
        out.missing.len(),
        out.mismatched.len(),
        out.failed.len()
    );
    Ok(out)
}

enum CopyOne {
    Copied,
    Present,
    VaultGone,
    Mismatch,
    Failed,
}

/// Copies `uid`'s vault file to the mirror and checks the copy. The source is
/// the store's raw file for the uid (`message_store::raw_path_listed`): the
/// listed path while it is there, else the uid found once more.
fn copy_one_to_mirror(
    vault_root: &Path,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    listed_src: &Path,
    mirror_cur: &Path,
    listing: &mut MirrorListing,
    expected: Option<&str>,
) -> CopyOne {
    // A flag change renames the vault file after the listing: resolve by uid
    // once more before calling it gone.
    let src = if expected.is_some() {
        // Receipt paths come from a current targeted registry read. A rename
        // after that read is unproved; do not relist a mailbox per source.
        crate::message_store::listed_message(listed_src)
            .map(|(_, blob, _)| blob)
            .unwrap_or_else(|| listed_src.to_path_buf())
    } else {
        match crate::message_store::raw_path_listed(
            vault_root, account_id, mailbox, uid, listed_src,
        ) {
            Some(path) => path,
            None => return CopyOne::VaultGone,
        }
    };
    // The vault file's name, or for a JMAP record's blob the Maildir name of
    // its uid under its flags: the mirror always holds `.eml` files.
    let Some(name) = crate::message_store::copy_name(vault_root, account_id, mailbox, uid, &src)
    else {
        return CopyOne::Failed;
    };
    let dst_name = if name.ends_with(".eml") {
        name
    } else {
        format!("{name}.eml")
    };
    let dst = mirror_cur.join(&dst_name);

    // What the drive already holds for this uid: the listing's entry if it is
    // still there, else a file under the exact destination name (a writer the
    // listing has not seen).
    let existing = listing
        .files
        .get(&uid)
        .filter(|p| p.exists())
        .cloned()
        .or_else(|| dst.exists().then(|| dst.clone()));
    if let Some(expected) = expected {
        let bytes = match std::fs::read(&src) {
            Ok(bytes) => bytes,
            Err(_) => return CopyOne::VaultGone,
        };
        if crate::bulk_worker::bytes_hash(&bytes) != expected {
            return CopyOne::Mismatch;
        }
        if let Some(existing) = existing {
            if std::fs::read(&existing)
                .is_ok_and(|bytes| crate::records::drive::mail_hash(&bytes) == expected)
            {
                listing.files.insert(uid, existing);
                return CopyOne::Present;
            }
            return CopyOne::Mismatch;
        }
        if crate::records::drive::put(&dst, &bytes, write_durable).is_err() {
            return CopyOne::Failed;
        }
        if !crate::records::drive::proves(&dst, &bytes) {
            let _ = std::fs::remove_file(&dst);
            return CopyOne::Failed;
        }
        listing.files.insert(uid, dst);
        return CopyOne::Copied;
    }
    if let Some(existing) = existing {
        return if same_message(&src, &existing) {
            listing.files.insert(uid, existing);
            CopyOne::Present
        } else {
            CopyOne::Mismatch
        };
    }
    listing.files.remove(&uid);

    let bytes = match std::fs::read(&src) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return CopyOne::VaultGone,
        Err(e) => {
            warn!("backup copy: cannot read {:?}: {}", src, e);
            return CopyOne::Failed;
        }
    };
    // The caller's root guard spans the current-name check, durable write,
    // readback and any failed-copy unlink.
    // Durable, not just atomic: the server copy is deleted on the strength of
    // this file, so it must be on the drive, not in the page cache.
    if let Err(e) = crate::records::drive::put(&dst, &bytes, write_durable) {
        warn!(
            "backup copy: write to the backup folder failed for uid {}: {}",
            uid, e
        );
        return CopyOne::Failed;
    }
    if !same_message(&src, &dst) {
        warn!(
            "backup copy: the copy of uid {} did not read back the same, removing it",
            uid
        );
        let _ = std::fs::remove_file(&dst);
        return CopyOne::Failed;
    }
    listing.files.insert(uid, dst);
    CopyOne::Copied
}

/// Write `bytes` to `dst` so that it survives a power cut or an unplugged
/// drive once this returns: a temp dotfile beside it, `sync_all` (a full
/// flush to the device on macOS), rename into place, then a sync of the
/// folder so the rename itself is on disk. Only the mirror copy a server
/// delete rests on uses it; `fsx::write_atomic` stays as it is for everyone
/// else. A sync a filesystem does not support (a full flush on some network
/// shares and FUSE mounts, a folder sync on FAT/exFAT drives and on Windows,
/// where a folder cannot be opened this way) is skipped: that drive gets what
/// it got before, never a refusal of every copy. A real I/O error still fails.
pub(crate) fn sync_unsupported(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported)
        || e.raw_os_error() == Some(25) // ENOTTY
}

pub(crate) fn write_durable(dst: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let name = dst
        .file_name()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "write_durable: path has no file name"))?;
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut tmp_name = std::ffi::OsString::from(".");
    tmp_name.push(name);
    tmp_name.push(format!(".tmp-{}-{}", std::process::id(), seq));
    let tmp = dst.with_file_name(tmp_name);
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        match f.sync_all() {
            Err(e) if sync_unsupported(&e) => {
                warn!("backup copy: this drive does not support a full sync ({e}); written without it");
                Ok(())
            }
            other => other,
        }
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, dst) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    #[cfg(unix)]
    if let Some(dir) = dst.parent() {
        if let Err(e) = std::fs::File::open(dir).and_then(|d| d.sync_all()) {
            if !sync_unsupported(&e) {
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Whether `copy` holds the message `src` holds: same length and same
/// Message-ID; without an id on either side, the same bytes. An unreadable file
/// on either side is not the same message.
fn same_message(src: &Path, copy: &Path) -> bool {
    if crate::records::drive::is_encrypted(copy) {
        return std::fs::read(src).is_ok_and(|raw| crate::records::drive::proves(copy, &raw));
    }
    let (Ok(a), Ok(b)) = (std::fs::metadata(src), std::fs::metadata(copy)) else { return false };
    if a.len() != b.len() {
        return false;
    }
    match (crate::maildir::read_message_id(src), crate::maildir::read_message_id(copy)) {
        (Some(x), Some(y)) => x == y,
        (None, None) => match (std::fs::read(src), std::fs::read(copy)) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        },
        _ => false,
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn change(uid: u32, flags: &[&str]) -> (u32, Vec<String>) {
        (uid, flags.iter().map(|s| s.to_string()).collect())
    }

    /// A backup takes each folder newest first: a uid is handed out in
    /// arrival order, so the highest is the newest. 2026-12-08 a first backup
    /// of a 20-year Gmail All Mail spent its day on 2005 and 2006 while the
    /// person wanted last year safe first.
    #[test]
    fn a_backup_fetches_newest_first() {
        let mut uids = vec![3, 1, 7, 2];
        newest_first(&mut uids);
        assert_eq!(uids, vec![7, 3, 2, 1]);
        // A ledger plan (Graph, JMAP): listing index, uid.
        let mut plan = vec![(0usize, 4u32), (1, 9), (2, 5)];
        newest_first_plan(&mut plan);
        assert_eq!(plan, vec![(1, 9), (2, 5), (0, 4)]);
    }

    /// The real `catch_up_changes(server_flags: &[(u32, Vec<String>)], local_uids:
    /// &HashSet<u32>)` filters by LOCAL uid (only vault copies get a catch-up
    /// change), not by every server uid — the plan brief's illustrative test
    /// assumed a different signature; this exercises the actual one from
    /// `backup.rs:1009-1022`.
    #[test]
    fn catch_up_changes_builds_one_flag_change_per_local_uid_present_on_the_server() {
        let server_flags = vec![change(101, &["\\Seen"]), change(102, &[]), change(103, &["\\Flagged"])];
        let local_uids: HashSet<u32> = [101u32, 102u32].into_iter().collect();

        let changes = catch_up_changes(&server_flags, &local_uids);

        assert_eq!(changes.len(), 2, "only the two local uids get a catch-up change");
        assert!(changes.iter().any(|c| c.uid == 101 && c.flags == vec!["\\Seen".to_string(), "archived".to_string()]));
        assert!(changes.iter().any(|c| c.uid == 102 && c.flags == vec!["archived".to_string()]));
        assert!(!changes.iter().any(|c| c.uid == 103), "uid 103 has no local copy, so it gets no change");
    }

    #[test]
    fn catch_up_changes_is_empty_when_no_server_uid_has_a_local_copy() {
        let server_flags = vec![change(1, &[]), change(2, &[])];
        let local_uids: HashSet<u32> = HashSet::new();
        assert!(catch_up_changes(&server_flags, &local_uids).is_empty());
    }

    #[test]
    fn map_flag_catchup_outcome_falls_back_to_default_on_error_instead_of_failing_the_run() {
        let applied = map_flag_catchup_outcome(Err("daemon hiccup".to_string()), "acct", "INBOX");
        assert_eq!(applied, Applied::default());
    }

    #[test]
    fn map_flag_catchup_outcome_passes_through_ok() {
        let expected = Applied { renamed: 3, mirrored: 2, index_patched: 3, sidecars_patched: 0 };
        let applied = map_flag_catchup_outcome(Ok(Applied { renamed: 3, mirrored: 2, index_patched: 3, sidecars_patched: 0 }), "acct", "INBOX");
        assert_eq!(applied, expected);
    }

    // ── flatten_mailboxes ──────────────────────────────────────────────────

    fn mbox(path: &str, noselect: bool, children: Vec<imap::MailboxInfo>) -> imap::MailboxInfo {
        imap::MailboxInfo {
            name: path.to_string(),
            path: path.to_string(),
            special_use: None,
            special_use_guessed: false,
            flags: vec![],
            delimiter: Some("/".to_string()),
            noselect,
            children,
        }
    }

    #[test]
    fn flatten_mailboxes_includes_every_nested_child_in_document_order() {
        let tree = vec![mbox("INBOX", false, vec![]), mbox("Archive", true, vec![mbox("Archive/2024", false, vec![])])];
        let flat = flatten_mailboxes(&tree);
        let paths: Vec<&str> = flat.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, vec!["INBOX", "Archive", "Archive/2024"]);
    }

    #[test]
    fn mirror_exclusion_legacy_drain_does_not_block_runtime() {
        use crate::mirror_mutation::MirrorRoot;
        use std::sync::mpsc;
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join("7.eml"), b"legacy queued copy").unwrap();
        queue_purge(app.path(), "me@test", "INBOX", &[7]).unwrap();
        let account = serde_json::json!({"email":"me@test", "imapHost":"127.0.0.1", "imapPort":1, "password":"pw"});
        let ctx = BackupRunContext {
            account_id: "acct".into(), account_json: account.to_string(),
            account: serde_json::from_value(account).unwrap(), app_dir: app.path().into(),
            mirror_root: Some(mirror.path().to_str().unwrap().into()), cancel: Arc::default(),
            skip_folders: 0, mailbox_concurrency: 1, message_concurrency: 5, limit: None, watch: Default::default(),
            plan: Default::default(), custody_forget: Arc::new(|_, _| {}),
            on_progress: Arc::new(|_| {}), pulse: Arc::new(|| {}), apply_flags: Arc::new(|_, _| Ok(Applied::default())), custody_behind: Arc::new(|_, _| Ok(Default::default())), follow_numbering: Arc::new(|_, _| Ok(())),
            archive_ctx: Arc::new(ArchiveCtx {
                root: vault.path().into(), pool: Arc::new(crate::imap::ImapPool::new()),
                gate: Arc::new(|work| work()), registry: Arc::new(VaultRegistry::open(app.path(), vault.path())),
                sinks: crate::archive::ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
            }),
        };
        let root = MirrorRoot::resolve(mirror.path()).unwrap();
        let (responsive_tx, responsive_rx) = mpsc::channel();
        std::thread::scope(|threads| {
            root.mutate(|_| {
                threads.spawn(move || {
                    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                    runtime.block_on(async {
                        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
                        let backup = tokio::spawn(async move {
                            entered_tx.send(()).unwrap();
                            // This task must yield its only runtime thread while
                            // the actual queued purge waits for root exclusion.
                            run_imap_account(ctx).await
                        });
                        entered_rx.await.unwrap();
                        let _ = responsive_tx.send(());
                        backup.abort();
                        let _ = backup.await;
                    });
                    // Runtime drop joins the already-started blocking drain.
                });
                responsive_rx.recv_timeout(std::time::Duration::from_secs(2))
                    .expect("actual backup drain blocked the current-thread runtime on the mirror guard");
                Ok(())
            }).unwrap();
        });
        assert!(!cur.join("7.eml").exists());
        assert!(read_purge_queue(app.path()).is_empty());
    }

    #[test]
    fn mirror_exclusion_direct_writer_cannot_replace_checked_bytes() {
        use crate::mirror_mutation::MirrorRoot;
        use std::sync::mpsc;
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(mirror.path()).unwrap();
        let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "Projects/Sub").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let checked = cur.join(crate::maildir::mirror_filename(7, &["archived".into()]));
        std::fs::write(&checked, b"checked A").unwrap();
        let account = serde_json::json!({"email":"me@test", "imapHost":"mock", "password":"pw"});
        let ctx = BackupRunContext {
            account_id: "acct".into(), account_json: account.to_string(),
            account: serde_json::from_value(account).unwrap(), app_dir: app.path().into(),
            mirror_root: Some(mirror.path().to_str().unwrap().into()), cancel: Arc::default(),
            skip_folders: 0, mailbox_concurrency: 1, message_concurrency: 5, limit: None, watch: Default::default(),
            plan: Default::default(), custody_forget: Arc::new(|_, _| {}),
            on_progress: Arc::new(|_| {}), pulse: Arc::new(|| {}), apply_flags: Arc::new(|_, _| Ok(Applied::default())), custody_behind: Arc::new(|_, _| Ok(Default::default())), follow_numbering: Arc::new(|_, _| Ok(())),
            archive_ctx: Arc::new(ArchiveCtx {
                root: vault.path().into(), pool: Arc::new(crate::imap::ImapPool::new()),
                gate: Arc::new(|work| work()), registry: Arc::new(VaultRegistry::open(app.path(), vault.path())),
                sinks: crate::archive::ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
            }),
        };
        let (attempt_tx, attempt_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            root.mutate(|_| {
                assert_eq!(std::fs::read(&checked).unwrap(), b"checked A");
                scope.spawn(move || {
                    attempt_tx.send(()).unwrap();
                    let result = tokio::runtime::Runtime::new().unwrap().block_on(write_backup_copy(
                        &ctx, "Projects/Sub", 7, vec!["archived".into()], b"replacement B".to_vec(),
                        Some(crate::jmap_store::record::ServerIds { email_id: "e7".into(), blob_id: "b7".into(), thread_id: None }), Some(cur),
                    ));
                    done_tx.send(result).unwrap();
                });
                attempt_rx.recv().unwrap();
                assert!(done_rx.recv_timeout(std::time::Duration::from_millis(200)).is_err(),
                    "actual direct writer replaced bytes between check and unlink");
                std::fs::remove_file(&checked).unwrap();
                Ok(())
            }).unwrap();
            assert!(done_rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap().unwrap().unwrap().is_ok());
        });
        assert_eq!(std::fs::read(checked).unwrap(), b"replacement B");
    }

    #[test]
    fn mirror_exclusion_presync_refuses_root_removed_between_units() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let cur = mirror.path().join("me@test/Projects/Sub/cur");
        for uid in [1, 2] { std::fs::write(vault.path().join(format!("{uid}.eml")), b"message").unwrap(); }
        let copied = copy_to_backup_at(mirror.path(), vault.path(), &cur, &mut |done| {
            if done == 1 { std::fs::remove_dir_all(mirror.path()).unwrap(); }
            true
        }, &|_, _| {}, &|_, _| {});
        assert_eq!(copied, 1, "a removed root must refuse the next bounded unit");
        assert!(!mirror.path().exists(), "a later unit must not recreate the drive root");
    }

    #[test]
    fn mirror_exclusion_presync_writer_waits_for_checked_unlink() {
        use crate::mirror_mutation::MirrorRoot;
        use std::sync::mpsc;
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(mirror.path()).unwrap();
        let cur = mirror.path().join("me@test/Projects/Sub/cur");
        std::fs::create_dir_all(&cur).unwrap();
        let source = vault.path().join("cur");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("7.eml"), b"replacement B").unwrap();
        let checked = cur.join("7.eml");
        std::fs::write(&checked, b"checked A").unwrap();
        let (attempt_tx, attempt_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            root.mutate(|_| {
                assert_eq!(std::fs::read(&checked).unwrap(), b"checked A");
                // Model the checked path becoming the absent destination of a
                // real native writer; its fresh check must wait for this unit.
                std::fs::remove_file(&checked).unwrap();
                let cur = &cur;
                let source = &source;
                let mirror_root = mirror.path();
                scope.spawn(move || {
                    attempt_tx.send(()).unwrap();
                    let copied = copy_to_backup_at(mirror_root, source, cur, &mut |_| true, &|_, _| {}, &|_, _| {});
                    done_tx.send(copied).unwrap();
                });
                attempt_rx.recv().unwrap();
                assert!(done_rx.recv_timeout(std::time::Duration::from_millis(200)).is_err(),
                    "actual presync writer entered a checked-unlink unit");
                Ok(())
            }).unwrap();
            assert_eq!(done_rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap(), 1);
        });
        assert_eq!(std::fs::read(checked).unwrap(), b"replacement B");
    }

    // ── A run against a huge, slow or hung backup folder ────────────────────

    /// Five INBOX messages on the server, `held` of them in the vault, and a
    /// backup folder that already holds `mirrored`.
    struct BigRun {
        _server: mock_imap::MockImap,
        vault: tempfile::TempDir,
        mirror: tempfile::TempDir,
        _app: tempfile::TempDir,
        frames: Arc<std::sync::Mutex<Vec<BackupProgress>>>,
        ctx: BackupRunContext,
    }

    fn big_run(held: &[u32], mirrored: &[u32], patience: Duration) -> BigRun {
        big_run_on(mock_imap::Scenario::new().mailbox(mock_imap::state::synthetic_mailbox("INBOX", 5)), held, mirrored, patience)
    }

    fn big_run_on(scenario: mock_imap::Scenario, held: &[u32], mirrored: &[u32], patience: Duration) -> BigRun {
        let server = mock_imap::MockImap::start(scenario);
        let (vault, mirror, app) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let vault_cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(vault.path(), "acct", "INBOX"));
        let mirror_cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
        for (dir, uids) in [(&vault_cur, held), (&mirror_cur, mirrored)] {
            std::fs::create_dir_all(dir).unwrap();
            for uid in uids {
                std::fs::write(dir.join(crate::maildir::mirror_filename(*uid, &["archived".into()])), format!("Message-ID: <{uid}@test>\r\n\r\nbody")).unwrap();
            }
        }
        let account = serde_json::json!({"email":"me@test", "imapHost":server.host(), "imapPort":server.port(), "imapSecure":false, "password":"pw"});
        let frames: Arc<std::sync::Mutex<Vec<BackupProgress>>> = Arc::default();
        let sink = Arc::clone(&frames);
        let ctx = BackupRunContext {
            account_id: "acct".into(), account_json: account.to_string(),
            account: serde_json::from_value(account).unwrap(), app_dir: app.path().into(),
            mirror_root: Some(mirror.path().to_str().unwrap().into()), cancel: Arc::default(),
            skip_folders: 0, mailbox_concurrency: 1, message_concurrency: 5, limit: None,
            watch: Arc::new(RunWatch { patience, ..Default::default() }),
            plan: Default::default(), custody_forget: Arc::new(|_, _| {}),
            on_progress: Arc::new(move |p| sink.lock().unwrap().push(p)), pulse: Arc::new(|| {}),
            apply_flags: Arc::new(|_, _| Ok(Applied::default())), custody_behind: Arc::new(|_, _| Ok(Default::default())), follow_numbering: Arc::new(|_, _| Ok(())),
            archive_ctx: Arc::new(ArchiveCtx {
                root: vault.path().into(), pool: Arc::new(crate::imap::ImapPool::new()),
                gate: Arc::new(|work| work()), registry: Arc::new(VaultRegistry::open(app.path(), vault.path())),
                sinks: crate::archive::ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
            }),
        };
        BigRun { _server: server, vault, mirror, _app: app, frames, ctx }
    }

    impl BigRun {
        fn vault_uids(&self) -> HashSet<u32> {
            scan_cur_uids(&crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(self.vault.path(), "acct", "INBOX"))).unwrap()
        }
    }

    #[test]
    fn a_run_counts_what_the_backup_folder_lacks_until_a_later_run_copies_it() {
        let run = big_run(&[1, 2, 3], &[1], DRIVE_PATIENCE);
        // `.eml` makes the backup's name for copy 2 longer than a name can be.
        let cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(run.vault.path(), "acct", "INBOX"));
        let good = cur.join(crate::maildir::mirror_filename(2, &["archived".into()]));
        let long = cur.join(format!("2{}{}", crate::maildir::INFO_PREFIX, "A".repeat(250)));
        std::fs::rename(&good, &long).unwrap();

        let result = on_runtime(run_imap_account(run.ctx.clone())).unwrap();
        assert!(result.success && !result.external_copy_ok, "a failed retry is not a clean backup");
        assert_eq!(result.external_copy_failed_count, 1);
        let kept = coverage_of(run.vault.path(), "acct", Some(0)).unwrap();
        assert_eq!((kept.emails, kept.vault, kept.copied, kept.complete), (5, 5, Some(4), true));
        assert!(kept.why.is_some());
        let of_another_folder = coverage_of(run.vault.path(), "acct", Some(u64::MAX)).unwrap();
        assert_eq!((of_another_folder.vault, of_another_folder.copied), (5, None), "chosen after that run");
        let (count, emails) = uncopied_emails(run.vault.path(), "acct", 10);
        assert_eq!((count, emails.len(), &emails[0]["uid"]), (1, 1, &serde_json::json!(2)));
        assert_eq!(run.frames.lock().unwrap().last().unwrap().coverage, Some(kept));

        std::fs::rename(long, good).unwrap();
        let again = BackupRunContext { watch: Default::default(), ..run.ctx.clone() };
        let result = on_runtime(run_imap_account(again)).unwrap();
        assert!(result.external_copy_ok);
        assert_eq!(coverage_of(run.vault.path(), "acct", Some(0)).unwrap().copied, Some(5));
    }

    #[test]
    fn a_check_counts_what_the_card_shows_without_a_run() {
        // The server has 1 to 5. 900 is kept, the server no longer has it.
        let run = big_run(&[1, 2, 3, 900], &[1, 900], DRIVE_PATIENCE);
        let root = run.vault.path();
        let mirror = run.ctx.mirror_root.as_deref().map(Path::new);
        let status = on_runtime(get_backup_status(&run.ctx.archive_ctx.pool, "acct", &run.ctx.account, root, mirror, None, None, &Default::default())).unwrap();
        assert_eq!((status.total_server, status.total_app, status.total_external), (5, 4, 2));
        assert_eq!((status.total_app_have, status.total_external_have, status.exact), (3, 1, true), "900 hides no gap");

        assert!(coverage_of(root, "acct", Some(0)).is_none());
        keep_counts(root, "acct", mirror, &status).unwrap();
        let kept = coverage_of(root, "acct", Some(0)).unwrap();
        assert_eq!((kept.emails, kept.vault, kept.copied, kept.complete), (6, 4, Some(2), true));
        assert_eq!(uncopied_emails(root, "acct", 10).0, 2);
    }

    /// Two emails: 1 in INBOX and Work, 2 in Work. All Mail has both.
    fn labelled() -> mock_imap::Scenario {
        use mock_imap::state::GmailMsg;
        let raw = |n: u32| format!("From: a@b.c\r\nSubject: Mail {n}\r\nMessage-ID: <{n}@test>\r\n\r\nbody {n}\r\n");
        mock_imap::Scenario::gmail()
            .gmail_message(GmailMsg::new(raw(1)).labels(&["\\Inbox", "Work"]))
            .gmail_message(GmailMsg::new(raw(2)).labels(&["Work"]))
    }

    #[test]
    fn an_email_under_three_labels_is_counted_once() {
        let run = big_run_on(labelled(), &[], &[], DRIVE_PATIENCE);
        let root = run.vault.path();
        on_runtime(run_imap_account(run.ctx.clone())).unwrap();
        let unique = coverage_of(root, "acct", Some(0)).unwrap().unique.expect("every folder was listed");
        assert_eq!((unique.emails, unique.vault, unique.copied, unique.checked), (2, 2, Some(2), 2));
        assert_eq!((unique.entries, unique.entries_vault), (5, 5));
        assert!(unique.as_of > 0);
        assert_eq!(run.frames.lock().unwrap().last().unwrap().coverage.as_ref().unwrap().unique, Some(unique.clone()));
        assert_eq!(coverage_of(root, "acct", Some(u64::MAX)).unwrap().unique.unwrap().copied, None, "the backup folder is newer than the run");

        // Work loses both its copies: two entries gone, no email gone.
        std::fs::remove_dir_all(crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(root, "acct", "Work"))).unwrap();
        let mirror = run.ctx.mirror_root.as_deref().map(Path::new);
        let status = on_runtime(get_backup_status(&run.ctx.archive_ctx.pool, "acct", &run.ctx.account, root, mirror, None, None, &BackupPlan::default())).unwrap();
        let checked = status.unique.clone().unwrap();
        assert_eq!((checked.emails, checked.vault, checked.copied, checked.entries, checked.entries_vault), (2, 2, Some(2), 5, 3));
        keep_counts(root, "acct", mirror, &status).unwrap();
        assert_eq!(coverage_of(root, "acct", Some(0)).unwrap().unique, Some(checked));
    }

    #[test]
    fn a_missing_email_is_not_hidden_by_mail_the_server_no_longer_has() {
        // The server has 1 to 5; 901 to 903 are only kept.
        let run = big_run(&[1, 2, 901, 902, 903], &[1, 901, 902, 903], DRIVE_PATIENCE);
        let mirror = run.ctx.mirror_root.as_deref().map(Path::new);
        let status = on_runtime(get_backup_status(&run.ctx.archive_ctx.pool, "acct", &run.ctx.account, run.vault.path(), mirror, None, None, &BackupPlan::default())).unwrap();
        assert_eq!(status.total_app, 5, "as many as the server has");
        let unique = status.unique.unwrap();
        assert_eq!((unique.emails, unique.vault, unique.copied), (5, 2, Some(1)));
    }

    #[test]
    fn a_half_known_account_gives_no_count_of_single_emails() {
        let mut tally = Tally::default();
        tally.add((1, Some(7), true), true, true);
        assert_eq!(tally.count(1, true, 1).unwrap().vault, 1);
        tally.add((1, None, true), true, true);
        assert_eq!(tally.count(2, true, 1), None, "the second may be the first again");
    }

    #[test]
    fn a_folder_that_was_only_counted_keeps_what_the_last_run_said() {
        let dir = tempfile::tempdir().unwrap();
        let mut status = AccountBackupStatus { exact: true, ..Default::default() };
        let held = || LocalUids { app: HashSet::from([1, 2, 3]), external: None };
        let row = status.add("INBOX", "INBOX", 2, None, held(), vec![]).unwrap();
        assert_eq!((row.app_have, status.exact), (2, false), "never more than the server has");
        keep_counts(dir.path(), "acct", None, &status).unwrap();
        assert!(coverage_of(dir.path(), "acct", None).is_none(), "nothing was compared");

        status.add("Sent", "Sent", 0, Some(vec![(1, None, false), (0, None, false)]), held(), vec![]);
        keep_counts(dir.path(), "acct", None, &status).unwrap();
        let kept = coverage_of(dir.path(), "acct", None).unwrap();
        assert_eq!((kept.emails, kept.vault, kept.complete), (4, 3, false), "INBOX is still to be compared");
    }

    #[test]
    fn a_run_without_a_backup_folder_has_no_copies_to_count() {
        let mut run = big_run(&[1], &[], DRIVE_PATIENCE);
        run.ctx.mirror_root = None;
        assert!(on_runtime(run_imap_account(run.ctx.clone())).unwrap().external_copy_ok);
        let kept = coverage_of(run.vault.path(), "acct", Some(0)).unwrap();
        assert_eq!((kept.emails, kept.vault, kept.copied), (5, 5, None));
    }

    #[test]
    fn a_frame_names_every_open_folder_and_counts_the_ended_ones_in_any_order() {
        let run = big_run(&[], &[], DRIVE_PATIENCE);
        let ctx = &run.ctx;
        on_runtime(ctx.recall());
        ctx.folders_known(["INBOX", "Sent", "Old"].into_iter());
        for (folder, held, missing) in [("INBOX", 10, 4), ("Sent", 1, 2), ("Old", 0, 0)] {
            ctx.at_folder(folder, 0);
            ctx.compared(folder, held, Some(Default::default()));
            ctx.to_download(folder, missing);
        }
        ctx.not_copied("INBOX", 7, "No space left on device (os error 28)");
        // Third in line, first to end: the checkpoint stays at 0.
        ctx.folder_done(RunCounters::default().folder_progress("acct", "Old".into(), 3, 0));
        let frame = run.frames.lock().unwrap().last().unwrap().clone();
        assert_eq!((frame.completed_folders, frame.done_folders), (0, 1));
        let open: Vec<_> = frame.open_folders.iter().map(|f| (f.folder.as_str(), f.saved, f.to_save)).collect();
        assert_eq!(open, [("INBOX", 0, 4), ("Sent", 0, 2)]);
        let coverage = frame.coverage.unwrap();
        assert_eq!((coverage.emails, coverage.vault, coverage.copied, coverage.complete), (17, 11, Some(10), true));
        assert_eq!(coverage.why.as_deref(), Some("errors.backupFolderFull"));
    }

    /// Runs `work` while another unit holds the backup folder: a file provider
    /// that never answers.
    fn while_the_drive_hangs<T>(mirror: &Path, work: impl FnOnce() -> T) -> T {
        let root = crate::mirror_mutation::MirrorRoot::resolve(mirror).unwrap();
        root.mutate(|_| Ok(work())).unwrap()
    }

    fn on_runtime<T>(work: impl std::future::Future<Output = T>) -> T {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let done = runtime.block_on(work);
        // The hung call is still in there.
        runtime.shutdown_background();
        done
    }

    #[test]
    fn a_hung_backup_folder_leaves_the_mail_saved_in_the_vault_and_the_run_ends() {
        let run = big_run(&[1, 2], &[1], Duration::from_millis(200));
        let ctx = run.ctx.clone();
        let result = while_the_drive_hangs(run.mirror.path(), || {
            on_runtime(async { tokio::time::timeout(Duration::from_secs(20), run_imap_account(ctx)).await })
        })
        .expect("the run waited for the backup folder")
        .unwrap();

        assert_eq!(run.vault_uids(), HashSet::from([1, 2, 3, 4, 5]));
        assert_eq!(result.emails_backed_up, 3);
        assert!(result.success && !result.external_copy_ok);
        assert_eq!(result.external_copy_error.as_deref(), Some(DRIVE_STUCK));
        let last = run.frames.lock().unwrap().last().cloned().unwrap();
        assert!(!last.active && !last.external_copy_ok);
        assert_eq!(last.external_copy_error.as_deref(), Some(DRIVE_STUCK));
    }

    #[test]
    fn files_the_backup_folder_already_holds_take_no_turn_at_it() {
        let run = big_run(&[1, 2, 3], &[1, 2, 3], DRIVE_PATIENCE);
        let vault_cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(run.vault.path(), "acct", "INBOX"));
        let mirror_cur = crate::maildir::mirror_cur(run.mirror.path(), "me@test", "INBOX").unwrap();
        let (root, done) = (run.mirror.path().to_path_buf(), std::sync::mpsc::channel());
        while_the_drive_hangs(run.mirror.path(), || {
            std::thread::spawn(move || done.0.send(copy_to_backup_at(&root, &vault_cur, &mirror_cur, &mut |_| true, &|_, _| {}, &|_, _| {})));
            assert_eq!(done.1.recv_timeout(Duration::from_secs(10)), Ok(0), "a copied file waited for the backup folder");
        });
    }

    #[test]
    fn stop_ends_the_pre_sync_and_the_run_before_the_download() {
        let run = big_run(&[1, 2, 3], &[], DRIVE_PATIENCE);
        let mut ctx = run.ctx.clone();
        let (cancel, copies) = (Arc::clone(&ctx.cancel), Arc::new(AtomicU64::new(0)));
        let seen = Arc::clone(&copies);
        // Stop is pressed while the first file is copied.
        ctx.pulse = Arc::new(move || {
            let mirrored = seen.fetch_add(1, Ordering::SeqCst);
            if mirrored > 0 { cancel.store(true, Ordering::SeqCst); }
        });
        let result = on_runtime(run_imap_account(ctx)).unwrap();
        assert!(result.cancelled);
        assert_eq!(run.vault_uids(), HashSet::from([1, 2, 3]), "nothing was downloaded after Stop");
        let mirror_cur = crate::maildir::mirror_cur(run.mirror.path(), "me@test", "INBOX").unwrap();
        assert!(crate::maildir::mirror_file_map(&mirror_cur).len() < 3, "the pre-sync went on after Stop");
    }

    #[test]
    fn a_run_names_its_folder_and_counts_before_the_folder_ends() {
        let run = big_run(&[1, 2], &[1, 2], DRIVE_PATIENCE);
        on_runtime(run_imap_account(run.ctx.clone())).unwrap();
        let frames = run.frames.lock().unwrap().clone();
        assert_eq!((frames[0].folder.as_str(), frames[0].total_folders, frames[0].missing_in_folder), ("INBOX", 1, 0));
        let listed = frames.iter().find(|f| f.missing_in_folder > 0).unwrap();
        assert_eq!((listed.folder.as_str(), listed.completed_folders, listed.missing_in_folder), ("INBOX", 0, 3));
        let last = frames.last().unwrap();
        assert_eq!((last.active, last.completed_emails), (false, 3));
    }

    #[test]
    fn a_run_counts_the_copies_it_verifies_before_the_download() {
        let run = big_run(&[1, 2], &[1], DRIVE_PATIENCE);
        on_runtime(run_imap_account(run.ctx.clone())).unwrap();
        let frames = run.frames.lock().unwrap().clone();
        assert_eq!((frames[1].checked_in_folder, frames[1].to_check_in_folder), (0, 2));
        // The download begins: nothing is verified any more.
        assert_eq!((frames[2].to_check_in_folder, frames[2].missing_in_folder), (0, 3));
    }

    fn paused_by_the_provider(command: &str, nth: usize, reply: &str) {
        let run = big_run_on(
            mock_imap::Scenario::new()
                .mailbox(mock_imap::state::synthetic_mailbox("INBOX", 5))
                .fault(mock_imap::Trigger::nth(command, nth), mock_imap::Action::RespondRaw(reply.into())),
            &[1, 2], &[1, 2], DRIVE_PATIENCE,
        );
        let result = on_runtime(run_imap_account(run.ctx.clone())).unwrap();
        assert!(result.cancelled, "{command} {nth}: {:?}", result.error_message);
        assert_eq!(result.error_message.as_deref(), Some(PROVIDER_LIMIT), "{command}");
        let last = run.frames.lock().unwrap().last().cloned().unwrap();
        assert_eq!((last.active, last.stop_reason, last.limit_bytes), (false, Some(STOP_LIMIT_REACHED), None), "{command}");
        assert!(last.resume_after_ms.is_some(), "{command}");
    }

    #[test]
    fn a_provider_that_limits_downloads_pauses_the_run_and_names_when_it_goes_on() {
        let refused = "{tag} NO [ALERT] Account exceeded bandwidth limits. (Failure)\r\n";
        // The sign-in, the folder list, a folder's listing, its download.
        for (command, nth) in [("LOGIN", 1), ("LIST", 1), ("SELECT", 1), ("SELECT", 2)] {
            paused_by_the_provider(command, nth, refused);
        }
    }

    #[test]
    fn a_count_covers_every_open_folder_and_never_goes_back() {
        let run = big_run(&[], &[], DRIVE_PATIENCE);
        let ctx = run.ctx.clone();
        ctx.folders_known(["INBOX", "Sent"].into_iter());
        ctx.at_folder("A", 4);
        ctx.saved("A", |n| n + 3);
        ctx.at_folder("B", 9);
        ctx.saved("B", |n| n + 1);
        ctx.folder_done(RunCounters { backed_up: 4, ..Default::default() }.folder_progress("acct", "A".into(), 2, 1));
        let counts: Vec<_> = run.frames.lock().unwrap().iter().map(|f| f.completed_emails).collect();
        assert_eq!(counts, vec![0, 3, 5], "B's saved message is still counted once A ends");
    }

    // ── vault_uids_after_presync / scan_cur_uids ────────────────────────────

    fn write_vault_file(dir: &Path, uid: u32, flags: &[&str]) {
        std::fs::create_dir_all(dir).unwrap();
        let flag_str: Vec<String> = flags.iter().map(|s| s.to_string()).collect();
        std::fs::write(dir.join(crate::vault_files::build_maildir_filename(uid, &flag_str)), b"body").unwrap();
    }

    #[test]
    fn scan_cur_uids_reads_uids_out_of_maildir_filenames() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_file(tmp.path(), 7, &[]);
        write_vault_file(tmp.path(), 9, &["\\Seen"]);
        let uids = scan_cur_uids(tmp.path()).unwrap();
        assert_eq!(uids, [7u32, 9u32].into_iter().collect());
    }

    #[test]
    fn scan_cur_uids_on_a_missing_dir_is_empty_not_an_error() {
        let uids = scan_cur_uids(Path::new("/nonexistent/does/not/exist")).unwrap();
        assert!(uids.is_empty());
    }

    #[test]
    fn vault_uids_after_presync_pulls_in_a_mirror_only_uid_via_sync_locations() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        // Only in the mirror — a restored file the vault has never seen.
        write_vault_file(mirror.path(), 42, &[]);

        let (_app, reg) = test_registry(vault.path());
        let uids = vault_uids_after_presync_at(&reg, "acct", "INBOX", vault.path(), Some(mirror.path()), Some(mirror.path()), &Steps::UNWATCHED).unwrap();

        assert!(uids.contains(&42), "the pre-sync must restore the mirror-only uid into the vault before scanning");
    }

    /// A first pre-sync can copy for longer than the stall watchdog waits.
    #[test]
    fn the_presync_reports_every_file_it_copies_either_way() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        write_vault_file(vault.path(), 1, &[]);
        write_vault_file(vault.path(), 2, &[]);
        write_vault_file(mirror.path(), 42, &[]);
        let (_app, reg) = test_registry(vault.path());
        let copied = std::cell::Cell::new(0);
        let presync = || vault_uids_after_presync_at(&reg, "acct", "INBOX", vault.path(), Some(mirror.path()), Some(mirror.path()),
            &Steps { step: &|| copied.set(copied.get() + 1), stop: &|| false, checked: &|_, _| {}, uncopied: &|_, _| {} }).unwrap();

        presync();
        let with_copies = copied.replace(0);
        assert_eq!(presync().len(), 3);
        assert!(with_copies >= copied.get() + 3, "two to the backup folder, one back from it: {with_copies} steps, {} without", copied.get());
    }

    /// An old import the vault moved out of the server's uid range is still
    /// at U in the backup folder: the pre-sync must not copy it back.
    #[test]
    fn vault_uids_after_presync_keeps_a_rehomed_import_out_of_the_server_uid() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let (vault_cur, mirror_cur) = (vault.path().join("INBOX").join("cur"), mirror.path().join("INBOX").join("cur"));
        for cur in [&vault_cur, &mirror_cur] {
            std::fs::create_dir_all(cur).unwrap();
            std::fs::write(cur.join(crate::vault_files::build_maildir_filename(5, &["archived".to_string()])), eml("import@x")).unwrap();
        }
        let server = crate::import_rehome::ServerView::from_headers(&[serde_json::json!({"uid": 5, "messageId": "<real@x>"})]);
        let plan = crate::import_rehome::plan(vault_cur.parent().unwrap(), &server, false, &HashSet::new());
        crate::import_rehome::apply(vault_cur.parent().unwrap(), &plan).unwrap();

        let (_app, reg) = test_registry(vault.path());
        let uids = vault_uids_after_presync_at(&reg, "acct", "INBOX", &vault_cur, Some(mirror.path()), Some(&mirror_cur), &Steps::UNWATCHED).unwrap();

        let b = crate::maildir::IMPORT_UID_BASE;
        assert_eq!(uids, HashSet::from([b]), "U stays free for the server's own message");
        assert_eq!(crate::maildir::mirror_file_map(&mirror_cur).into_keys().collect::<HashSet<_>>(), HashSet::from([b]));
    }

    /// An import copy (at the import uid B) of a message the server now holds
    /// at 5 is set aside by the pass. The mirror still has B: the pre-sync
    /// sets the mirror's copy aside too instead of restoring it into the vault.
    #[test]
    fn vault_uids_after_presync_keeps_a_set_aside_import_copy_out_of_the_vault() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let (vault_cur, mirror_cur) = (vault.path().join("INBOX").join("cur"), mirror.path().join("INBOX").join("cur"));
        let b = crate::maildir::IMPORT_UID_BASE;
        let raw = "Message-ID: <m@x>\r\nSubject: Hi\r\nDate: Mon, 1 Jan 2024 10:00:00 +0000\r\n\r\nbody\r\n";
        for cur in [&vault_cur, &mirror_cur] {
            std::fs::create_dir_all(cur).unwrap();
            for uid in [5, b] {
                std::fs::write(cur.join(crate::vault_files::build_maildir_filename(uid, &["archived".to_string()])), raw).unwrap();
            }
        }
        let row = serde_json::json!({"uid": 5, "messageId": "<m@x>", "subject": "Hi", "messageDate": "Mon, 1 Jan 2024 10:00:00 +0000"});
        let server = crate::import_rehome::ServerView::from_headers(&[row]);
        let plan = crate::import_rehome::plan(vault_cur.parent().unwrap(), &server, false, &HashSet::new());
        assert_eq!(crate::import_rehome::apply(vault_cur.parent().unwrap(), &plan).unwrap().set_aside, vec![b]);

        let (_app, reg) = test_registry(vault.path());
        let uids = vault_uids_after_presync_at(&reg, "acct", "INBOX", &vault_cur, Some(mirror.path()), Some(&mirror_cur), &Steps::UNWATCHED).unwrap();

        assert_eq!(uids, HashSet::from([5]), "the import copy stays out of the vault");
        assert_eq!(crate::maildir::mirror_file_map(&mirror_cur).into_keys().collect::<HashSet<_>>(), HashSet::from([5]));
        assert!(mirror.path().join("INBOX").join(crate::maildir::ORPHAN_DIR).read_dir().unwrap().next().is_some(), "set aside in the mirror, not deleted");
    }

    // ── RunCounters ──────────────────────────────────────────────────────────

    #[test]
    fn run_counters_into_result_maps_every_field() {
        let c = RunCounters { backed_up: 7, errors: 2, ext_failures: 3 };
        let r = c.into_result(1.5, false, Some("why".into()), 4);
        assert_eq!((r.emails_backed_up, r.errors, r.completed_folders, r.external_copy_failed_count), (7, 2, 4, 3));
        assert!(r.success && !r.cancelled && !r.external_copy_ok);
        assert_eq!(r.duration_secs, 1.5);
        assert_eq!(r.error_message.as_deref(), Some("why"));
        assert_eq!(r.external_copy_error.as_deref(), Some("3 emails failed to copy to external backup"));
        let r = c.into_result(0.0, true, None, 1);
        assert!(!r.success && r.cancelled, "success is the inverse of cancelled");
        let clean = RunCounters::default().into_result(0.0, false, None, 0);
        assert!(clean.external_copy_ok && clean.external_copy_error.is_none() && clean.success);
    }

    #[test]
    fn run_counters_folder_progress_is_an_active_success_frame() {
        let c = RunCounters { backed_up: 5, errors: 1, ext_failures: 2 };
        let p = c.folder_progress("acct", "INBOX".into(), 9, 3);
        assert_eq!((p.account_id.as_str(), p.folder.as_str(), p.total_folders, p.completed_folders), ("acct", "INBOX", 9, 3));
        assert_eq!((p.total_emails, p.completed_emails, p.errors, p.external_copy_failed_count), (6, 5, 1, 2));
        assert!(p.active && p.success && !p.cancelled && !p.external_copy_ok);
        assert!(p.last_error.is_none() && p.external_copy_error.is_none() && p.stop_reason.is_none());
        assert_eq!(p.missing_in_folder, 0);
    }

    // ── contacts safety copy ─────────────────────────────────────────────────

    fn open_gate() -> crate::archive::ArchiveGate {
        Arc::new(|f: &mut dyn FnMut() -> Result<(), String>| f())
    }

    fn contacts_file(root: &Path) -> PathBuf {
        root.join("Contacts").join("contacts.vcf")
    }

    #[test]
    fn contacts_vcf_round_trips_through_the_backup_mirror() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(vault.path().join("Contacts")).unwrap();
        std::fs::write(contacts_file(vault.path()), b"BEGIN:VCARD\nFN:Al\nEND:VCARD\n").unwrap();

        mirror_contacts(vault.path(), mirror.path(), &open_gate()).unwrap();
        assert_eq!(std::fs::read(contacts_file(mirror.path())).unwrap(), b"BEGIN:VCARD\nFN:Al\nEND:VCARD\n");

        // A changed vault copy replaces the drive copy: custody is the truth.
        std::fs::write(contacts_file(vault.path()), b"BEGIN:VCARD\nFN:Bo\nEND:VCARD\n").unwrap();
        mirror_contacts(vault.path(), mirror.path(), &open_gate()).unwrap();
        assert_eq!(std::fs::read(contacts_file(mirror.path())).unwrap(), b"BEGIN:VCARD\nFN:Bo\nEND:VCARD\n");

        // A fresh vault with no copy gets the drive copy back, and keeps it afterwards.
        let fresh = tempfile::tempdir().unwrap();
        mirror_contacts(fresh.path(), mirror.path(), &open_gate()).unwrap();
        assert_eq!(std::fs::read(contacts_file(fresh.path())).unwrap(), b"BEGIN:VCARD\nFN:Bo\nEND:VCARD\n");
        std::fs::write(contacts_file(fresh.path()), b"BEGIN:VCARD\nFN:Cy\nEND:VCARD\n").unwrap();
        mirror_contacts(fresh.path(), mirror.path(), &open_gate()).unwrap();
        assert_eq!(std::fs::read(contacts_file(mirror.path())).unwrap(), b"BEGIN:VCARD\nFN:Cy\nEND:VCARD\n");
    }

    #[test]
    fn mirror_exclusion_contacts_cannot_recreate_an_absent_drive() {
        let vault = tempfile::tempdir().unwrap();
        let parent = tempfile::tempdir().unwrap();
        let missing = parent.path().join("absent-drive");
        std::fs::create_dir_all(vault.path().join("Contacts")).unwrap();
        std::fs::write(vault.path().join("Contacts/contacts.vcf"), b"contacts").unwrap();
        let gate: crate::archive::ArchiveGate = std::sync::Arc::new(|work| work());
        assert!(mirror_contacts(vault.path(), &missing, &gate).is_err());
        assert!(!missing.exists(), "contacts must not make an internal replacement for an absent drive");
    }

    #[test]
    fn contacts_mirror_does_nothing_when_neither_side_has_a_copy() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        mirror_contacts(vault.path(), mirror.path(), &open_gate()).unwrap();
        assert!(!vault.path().join("Contacts").exists());
        assert!(!mirror.path().join("Contacts").exists());
    }

    fn unsafe_mirror_fixture(email: &str, mailbox: &str) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("mirror");
        std::fs::create_dir_all(root.join(MAIL)).unwrap();
        let cur = root.join(email).join(mailbox).join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        let sentinel = cur.join(crate::maildir::mirror_filename(42, &[]));
        std::fs::write(&sentinel, b"outside mail must survive").unwrap();
        (temp, root, sentinel)
    }

    #[test]
    fn purge_uids_rejects_unsafe_mirror_names() {
        for (email, mailbox) in [(MAIL, "../../outside"), ("../outside", BOX)] {
            let (temp, root, sentinel) = unsafe_mirror_fixture(email, mailbox);
            let data = temp.path().join("data");
            assert!(purge_uids(&data, Some(&root), Some("available"), email, mailbox, &[42]).is_err());
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"outside mail must survive");
            assert!(purge_uids(&data, None, Some("unavailable"), email, mailbox, &[42]).is_err());
            assert!(read_purge_queue(&data).is_empty());
        }
    }

    #[test]
    fn mirror_copy_rejects_unsafe_mirror_names_before_creating_dirs() {
        for (email, mailbox) in [(MAIL, "../../outside"), ("../outside", BOX)] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("mirror");
            std::fs::create_dir_all(&root).unwrap();
            let outcome = copy_uids_to_mirror(temp.path(), &root, ACCT, email, mailbox, &[42]);
            assert!(outcome.is_err(), "unsafe destination must fail before copy");
            assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
            assert!(!temp.path().join("outside").exists());
        }
    }

    #[test]
    fn scan_uids_does_not_read_unsafe_mirror_names_outside_mirror() {
        for (email, mailbox) in [(MAIL, "../../outside"), ("../outside", BOX)] {
            let (_temp, root, sentinel) = unsafe_mirror_fixture(email, mailbox);
            assert_eq!(scan_uids(Some(&root), email, mailbox), None);
            assert_eq!(std::fs::read(sentinel).unwrap(), b"outside mail must survive");
        }
    }

    #[test]
    fn drain_purge_queue_does_not_touch_unsafe_mirror_names_escaped_mail() {
        for (email, mailbox) in [(MAIL, "../../outside"), ("../outside", BOX)] {
            let (temp, root, sentinel) = unsafe_mirror_fixture(email, mailbox);
            let data = temp.path().join("data");
            let valid_cur = root.join(MAIL).join(BOX).join("cur");
            std::fs::create_dir_all(&valid_cur).unwrap();
            let valid = valid_cur.join(crate::maildir::mirror_filename(7, &[]));
            std::fs::write(&valid, b"valid queued mail").unwrap();
            let bad_key = format!("{email}|{mailbox}");
            let queue = std::collections::BTreeMap::from([(bad_key.clone(), vec![42]), (format!("{MAIL}|{BOX}"), vec![7])]);
            write_purge_queue(&data, &queue).unwrap();
            assert_eq!(drain_purge_queue(&data, &root), 1);
            assert_eq!(std::fs::read(sentinel).unwrap(), b"outside mail must survive");
            assert!(!valid.exists());
            assert_eq!(read_purge_queue(&data), std::collections::BTreeMap::from([(bad_key, vec![42])]));
        }
    }

    #[test]
    fn scan_uids_does_not_confirm_a_missing_mirror_is_empty() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(scan_uids(Some(&temp.path().join("unplugged")), MAIL, BOX), None);
    }

    #[tokio::test]
    async fn mirror_status_rejects_unsafe_names_instead_of_reporting_zero() {
        let temp = tempfile::tempdir().unwrap();
        for (email, mailbox) in [(MAIL, "../outside"), ("../outside", BOX)] {
            assert_eq!(LocalUids::read(temp.path(), ACCT, email, mailbox, Some(temp.path())).await.err().as_deref(), Some("errors.backupUnsafePath"));
        }
        let safe = LocalUids::read(temp.path(), ACCT, MAIL, BOX, Some(temp.path())).await.unwrap();
        assert_eq!(safe.external, Some(HashSet::new()));
    }

    // ── purge queue ──────────────────────────────────────────────────────────

    fn protected_offline_replacement_case(original: &[u8], replacement: &[u8]) {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let native = tempfile::tempdir().unwrap();
        let source = native.path().join("7.eml");
        std::fs::write(&source, original).unwrap();
        // A native artifact selected before deletion supplies the exact proof.
        let proof = crate::bulk_worker::StoredProof {
            uid: 7, name: "7.eml".into(),
            sha256: crate::bulk_worker::bytes_hash(&std::fs::read(&source).unwrap()),
        };
        assert_ne!(proof.sha256, crate::bulk_worker::bytes_hash(replacement));
        let bound = crate::app_db::ops::MirrorPurgeProof::server("me@test", &crate::bulk::Group {
            account_id:"account".into(),mailbox:"INBOX".into(),uids:vec![7],
        }, &"a".repeat(64), &crate::bulk_worker::Identity::Imap {validity:19,message_ids:Default::default()}, &proof).unwrap();
        let queued = purge_proved(app.path(),None,Some("unavailable"),bound.target(),Some(&bound));
        assert_eq!(queued,ProvedPurgeOutcome::Queued);
        std::fs::remove_file(source).unwrap();
        let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let candidate = cur.join(crate::maildir::mirror_filename(7, &[]));
        std::fs::write(&candidate, replacement).unwrap();
        let removed = drain_purge_queue(app.path(), mirror.path());
        assert!(candidate.exists(), "queued original A must never erase replacement B");
        assert_eq!(std::fs::read(candidate).unwrap(), replacement);
        assert_eq!(removed, 0);
        let items = protected_items(app.path());
        assert_eq!(items.len(),1);
        assert_eq!(items[0].proved().unwrap(),bound);
    }

    #[test]
    fn protected_purge_offline_replacement_preserves_new_bytes() {
        protected_offline_replacement_case(b"Message-ID: <A@test>\r\n\r\noriginal", b"Message-ID: <B@test>\r\n\r\nreplacement");
    }

    #[test]
    fn protected_purge_same_mid_same_length_replacement_preserves_new_bytes() {
        let a = b"Message-ID: <same@test>\r\n\r\nbody A";
        let b = b"Message-ID: <same@test>\r\n\r\nbody B";
        assert_eq!(a.len(), b.len());
        protected_offline_replacement_case(a, b);
    }


    fn protected_native_proof(uid: u32, raw: &[u8]) -> crate::app_db::ops::MirrorPurgeProof {
        crate::app_db::ops::MirrorPurgeProof::server("me@test", &crate::bulk::Group {
            account_id: "account".into(), mailbox: "INBOX".into(), uids: vec![uid],
        }, &"a".repeat(64), &crate::bulk_worker::Identity::Imap {
            validity: 19, message_ids: Default::default(),
        }, &crate::bulk_worker::StoredProof {uid, name:format!("{uid}.eml"), sha256:crate::bulk_worker::bytes_hash(raw)}).unwrap()
    }

    fn protected_items(app: &Path) -> Vec<crate::app_db::ops::PurgeItem> {
        crate::app_db::with(app, crate::app_db::ops::purge_items).unwrap()
    }

    fn protected_seed(app: &Path, proof: &crate::app_db::ops::MirrorPurgeProof) {
        assert_eq!(purge_proved(app, None, Some("unavailable"), proof.target(), Some(proof)), ProvedPurgeOutcome::Queued);
    }

    #[test]
    fn protected_purge_exact_and_flag_renamed_duplicates_drain_after_reopen() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7, b"A");
        // Use independent SQLite connections across the persisted handoff.
        { let c = crate::app_db::db::open(app.path()).unwrap(); crate::app_db::ops::purge_enqueue_proved(&c, &proof).unwrap(); }
        let c = crate::app_db::db::open(app.path()).unwrap();
        assert_eq!(crate::app_db::ops::purge_items(&c).unwrap()[0].proved().unwrap(), proof);
        drop(c);
        let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        for name in ["7.eml", "7_S.eml", "7;2,F.eml"] { std::fs::write(cur.join(name), b"A").unwrap(); }
        std::fs::rename(cur.join("7_S.eml"), cur.join("7_F.eml")).unwrap();
        assert_eq!(drain_purge_queue(app.path(), mirror.path()), 3);
        assert!(protected_items(app.path()).is_empty());
        assert_eq!(drain_purge_queue(app.path(), mirror.path()), 0);
        assert_eq!(std::fs::read_dir(cur).unwrap().count(), 0);
    }

    #[test]
    fn protected_purge_immediate_and_delayed_check_every_same_uid_candidate() {
        for online in [true,false] {
            let app = tempfile::tempdir().unwrap();
            let mirror = tempfile::tempdir().unwrap();
            let proof = protected_native_proof(7,b"A");
            let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
            std::fs::create_dir_all(&cur).unwrap();
            for name in ["7.eml", "7_S.eml"] { std::fs::write(cur.join(name), b"A").unwrap(); }
            std::fs::write(cur.join("7_F.eml"), b"B").unwrap();
            std::fs::write(cur.join("8.eml"), b"A").unwrap();
            if online {
                assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
                    ProvedPurgeOutcome::Unresolved{removed:2,reason:MirrorPurgeIssue::Mismatch});
            } else {
                protected_seed(app.path(),&proof);
                assert_eq!(drain_purge_queue(app.path(), mirror.path()),2);
            }
            assert!(!cur.join("7.eml").exists());
            assert!(!cur.join("7_S.eml").exists());
            assert_eq!(std::fs::read(cur.join("7_F.eml")).unwrap(),b"B");
            assert!(cur.join("8.eml").exists());
            assert_eq!(protected_items(app.path()).len(),1);
        }
    }

    #[test]
    fn protected_purge_empty_listing_completes_but_missing_or_failed_listing_does_not() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let cur = crate::maildir::mirror_cur(mirror.path(), "me@test", "INBOX").unwrap();
        protected_seed(app.path(),&proof);
        assert_eq!(drain_purge_queue(app.path(),mirror.path()),0);
        assert_eq!(protected_items(app.path()).len(),1);
        std::fs::create_dir_all(cur.parent().unwrap()).unwrap();
        std::fs::write(&cur,b"not a directory").unwrap();
        assert!(matches!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Unresolved{reason:MirrorPurgeIssue::Listing,..}));
        assert_eq!(protected_items(app.path()).len(),1);
        std::fs::remove_file(&cur).unwrap();
        std::fs::create_dir(&cur).unwrap();
        assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Removed{files:0});
        assert!(protected_items(app.path()).is_empty());
    }

    #[test]
    fn protected_purge_unreadable_candidate_preserves_unresolved_obligation() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(cur.join("7.eml")).unwrap();
        assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Read});
        assert!(cur.join("7.eml").is_dir());
        assert_eq!(protected_items(app.path()).len(),1);
    }

    #[test]
    fn protected_purge_missing_proof_and_unconfigured_never_claim_queue() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        assert_eq!(purge_proved(app.path(),None,Some("not_configured"),proof.target(),Some(&proof)),ProvedPurgeOutcome::Unconfigured);
        assert_eq!(purge_proved(app.path(),None,None,proof.target(),None),ProvedPurgeOutcome::Unconfigured);
        for root in [None,Some(mirror.path())] {
            assert_eq!(purge_proved(app.path(),root,Some("unavailable"),proof.target(),None),
                ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::MissingProof});
        }
        assert!(protected_items(app.path()).is_empty());
        assert_eq!(purge_proved(app.path(),Some(&mirror.path().join("missing")),Some("unavailable"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Unavailable});
        assert_eq!(protected_items(app.path()).len(),1);
    }

    #[test]
    fn protected_purge_failed_persistence_never_claims_queued() {
        let app = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let original = b"unreadable database evidence";
        std::fs::write(app.path().join("app.db"),original).unwrap();
        assert_eq!(purge_proved(app.path(),None,Some("unavailable"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Storage});
        assert_eq!(std::fs::read(app.path().join("app.db")).unwrap(),original);
    }

    #[test]
    fn protected_purge_legacy_overlap_and_conflicting_proof_refuse_before_unlink() {
        for legacy in [true,false] {
            let app = tempfile::tempdir().unwrap();
            let mirror = tempfile::tempdir().unwrap();
            let proof = protected_native_proof(7,b"A");
            let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
            std::fs::create_dir_all(&cur).unwrap();
            std::fs::write(cur.join("7.eml"),b"A").unwrap();
            if legacy { queue_purge(app.path(),"me@test","INBOX",&[7]).unwrap(); }
            else { protected_seed(app.path(),&protected_native_proof(7,b"B")); }
            let before = protected_items(app.path());
            assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
                ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Conflict});
            assert_eq!(std::fs::read(cur.join("7.eml")).unwrap(),b"A");
            assert_eq!(protected_items(app.path()),before);
        }
    }

    fn protected_nested_unknown_case(nested: &str) {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let mut value = serde_json::to_value(&proof).unwrap();
        let boundary = if nested == "artifact" { &mut value["artifact"] } else { &mut value["provenance"]["identity"] };
        boundary["futureConstraint"] = serde_json::json!("opaque original evidence");
        let raw = value.to_string();
        crate::app_db::with(app.path(),|c| c.execute(
            "INSERT INTO pending_backup_purge(scope,uid,proof_json) VALUES ('me@test|INBOX',7,?1)",[&raw]
        ).map(|_|()).map_err(|e|e.to_string())).unwrap();
        let before = protected_items(app.path());
        let interpreted = before[0].proved();
        let enqueued = crate::app_db::with(app.path(),|c| crate::app_db::ops::purge_enqueue_proved(c,&proof)).unwrap();
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let candidate = cur.join("7.eml");
        std::fs::write(&candidate,b"A").unwrap();
        // Exercise every real path before asserting, so RED captures the
        // unsafe interpretation, enqueue match, unlink and lost raw evidence.
        let removed = drain_purge_queue(app.path(),mirror.path());
        let remaining = protected_items(app.path());
        let surviving = std::fs::read(candidate).ok();
        assert!(interpreted.is_err(), "unknown {nested} accepted: enqueue={enqueued:?}, removed={removed}, remaining={remaining:?}, surviving={surviving:?}");
        assert_eq!(enqueued,crate::app_db::ops::PurgeEnqueue::Conflict);
        assert_eq!(removed,0);
        assert_eq!(surviving.as_deref(),Some(b"A".as_slice()));
        assert_eq!(remaining,before);
        assert_eq!(remaining[0].proof_json.as_deref(),Some(raw.as_str()));
    }

    #[test]
    fn protected_nested_artifact_unknown_field_preserves_raw_obligation() {
        protected_nested_unknown_case("artifact");
    }

    #[test]
    fn protected_nested_identity_unknown_field_preserves_raw_obligation() {
        protected_nested_unknown_case("identity");
    }

    #[test]
    fn protected_purge_malformed_future_and_wrong_binding_stay_inspectable() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let mut future = serde_json::to_value(&proof).unwrap();
        future["version"] = serde_json::json!(999);
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join("7.eml"),b"A").unwrap();
        for raw in ["{broken".into(),future.to_string(),serde_json::to_string(&protected_native_proof(8,b"A")).unwrap()] {
            crate::app_db::with(app.path(),|c| c.execute("INSERT OR REPLACE INTO pending_backup_purge(scope,uid,proof_json) VALUES ('me@test|INBOX',7,?1)",[&raw]).map(|_|()).map_err(|e|e.to_string())).unwrap();
            assert_eq!(drain_purge_queue(app.path(),mirror.path()),0);
            assert_eq!(protected_items(app.path())[0].proof_json.as_deref(),Some(raw.as_str()));
            assert_eq!(std::fs::read(cur.join("7.eml")).unwrap(),b"A");
        }
    }

    thread_local! {
        static BEFORE_PROVED_UNLINK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    }
    pub(super) fn protected_before_unlink() {
        BEFORE_PROVED_UNLINK.with(|hook| { if let Some(work) = hook.borrow_mut().take() { work(); } });
    }

    #[test]
    fn protected_purge_real_drain_excludes_native_writer_through_unlink() {
        use std::sync::mpsc;
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        protected_seed(app.path(),&proof);
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let name = crate::maildir::mirror_filename(7,&[]);
        let candidate = cur.join(&name);
        std::fs::write(&candidate,b"A").unwrap();
        let root = mirror.path().to_str().unwrap().to_string();
        let db_dir = app.path().to_path_buf();
        let (attempt_tx,attempt_rx) = mpsc::channel();
        let (done_tx,done_rx) = mpsc::channel();
        let writer = std::rc::Rc::new(std::cell::RefCell::new(None));
        let keep_writer = writer.clone();
        BEFORE_PROVED_UNLINK.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
            // Reaching app.db here proves the mirror phase released its DB snapshot.
            let (db_tx,db_rx) = mpsc::channel();
            std::thread::spawn(move || db_tx.send(crate::app_db::with(&db_dir,crate::app_db::ops::purge_items)).unwrap());
            assert_eq!(db_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap().unwrap().len(),1);
            *keep_writer.borrow_mut() = Some(std::thread::spawn(move || {
                attempt_tx.send(()).unwrap();
                let result = write_direct_mirror(Some(&root),&cur,&name,b"B");
                let _ = done_tx.send(());
                result
            }));
            attempt_rx.recv().unwrap();
            assert!(done_rx.recv_timeout(std::time::Duration::from_millis(200)).is_err(),
                "real native writer replaced checked bytes before actual purge unlink");
        })));
        assert_eq!(drain_purge_queue(app.path(),mirror.path()),1);
        writer.borrow_mut().take().unwrap().join().unwrap().unwrap();
        assert_eq!(std::fs::read(candidate).unwrap(),b"B");
        assert!(protected_items(app.path()).is_empty());
    }

    #[test]
    fn protected_purge_stale_ack_retains_changed_and_concurrent_queue_evidence() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join("7.eml"),b"A").unwrap();
        let app_dir = app.path().to_path_buf();
        BEFORE_PROVED_UNLINK.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
            crate::app_db::with(&app_dir,|c| {
                c.execute("UPDATE pending_backup_purge SET proof_json='changed future proof' WHERE uid=7",[]).map_err(|e|e.to_string())?;
                crate::app_db::ops::purge_append_legacy(c,&std::collections::BTreeMap::from([("other|Sent".into(),vec![9])]))
            }).unwrap();
        })));
        assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
            ProvedPurgeOutcome::Unresolved{removed:1,reason:MirrorPurgeIssue::Acknowledgement});
        let rows = protected_items(app.path());
        assert_eq!(rows.len(),2);
        assert_eq!(rows.iter().find(|r|r.uid==7).unwrap().proof_json.as_deref(),Some("changed future proof"));
        assert!(rows.iter().any(|r|r.uid==9 && r.proof_json.is_none()));
    }

    #[test]
    fn protected_purge_cancel_stops_between_targets_and_retains_next_item() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        for uid in [7,8] {
            protected_seed(app.path(),&protected_native_proof(uid,b"A"));
            std::fs::write(cur.join(format!("{uid}.eml")),b"A").unwrap();
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let signal = cancel.clone();
        BEFORE_PROVED_UNLINK.with(|hook| *hook.borrow_mut() = Some(Box::new(move || signal.store(true,Ordering::Relaxed))));
        assert_eq!(drain_purge_queue_watched(app.path(), mirror.path(), &Steps { step: &|| {}, stop: &|| cancel.load(Ordering::Relaxed), checked: &|_, _| {}, uncopied: &|_, _| {} }),1);
        assert!(!cur.join("7.eml").exists());
        assert!(cur.join("8.eml").exists());
        assert_eq!(protected_items(app.path()).iter().map(|r|r.uid).collect::<Vec<_>>(),vec![8]);
    }

    #[test]
    fn protected_purge_failed_unlink_preserves_file_and_obligation() {
        let app = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let proof = protected_native_proof(7,b"A");
        let cur = crate::maildir::mirror_cur(mirror.path(),"me@test","INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let candidate = cur.join("7.eml");
        std::fs::write(&candidate,b"A").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let old = std::fs::metadata(&cur).unwrap().permissions();
            std::fs::set_permissions(&cur,std::fs::Permissions::from_mode(0o500)).unwrap();
            let out = purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof));
            std::fs::set_permissions(&cur,old).unwrap();
            assert_eq!(out,ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Remove});
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(&candidate).unwrap();
            assert_eq!(purge_proved(app.path(),Some(mirror.path()),Some("ready"),proof.target(),Some(&proof)),
                ProvedPurgeOutcome::Unresolved{removed:0,reason:MirrorPurgeIssue::Remove});
            drop(held);
        }
        assert_eq!(std::fs::read(candidate).unwrap(),b"A");
        assert_eq!(protected_items(app.path()).len(),1);
        assert_eq!(drain_purge_queue(app.path(),mirror.path()),1);
        assert!(protected_items(app.path()).is_empty());
    }

    #[test]
    fn drain_purge_queue_removes_files_and_leaves_unreachable_entries_queued() {
        let app_dir = tempfile::tempdir().unwrap();
        let mirror_root = tempfile::tempdir().unwrap();

        // Seed a queue with two mailboxes: one whose mirror folder exists
        // (purge-able now), one that doesn't (drive not mounted yet).
        let cur = mirror_root.path().join("me@example.com").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(crate::vault_files::build_maildir_filename(1, &[])), b"body").unwrap();

        let mut q = std::collections::BTreeMap::new();
        q.insert("me@example.com|INBOX".to_string(), vec![1u32]);
        q.insert("me@example.com|Archive".to_string(), vec![2u32]);
        write_purge_queue(app_dir.path(), &q).unwrap();

        let removed = drain_purge_queue(app_dir.path(), mirror_root.path());

        assert_eq!(removed, 1);
        let leftover = read_purge_queue(app_dir.path());
        assert!(leftover.contains_key("me@example.com|Archive"), "the unreachable folder stays queued");
        assert!(!leftover.contains_key("me@example.com|INBOX"), "the applied entry is dropped from the queue");
    }

    #[test]
    fn purge_uids_removes_now_when_the_mirror_is_reachable() {
        let app_dir = tempfile::tempdir().unwrap();
        let mirror_root = tempfile::tempdir().unwrap();
        let cur = mirror_root.path().join("me@example.com").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(crate::vault_files::build_maildir_filename(5, &[])), b"body").unwrap();

        let outcome =
            purge_uids(app_dir.path(), Some(mirror_root.path()), Some("ready"), "me@example.com", "INBOX", &[5]).unwrap();

        assert_eq!(outcome, PurgeOutcome { removed: 1, queued: 0 });
        assert!(read_purge_queue(app_dir.path()).is_empty(), "a reachable purge must not also queue");
    }

    #[test]
    fn purge_uids_queues_when_configured_but_unreachable() {
        let app_dir = tempfile::tempdir().unwrap();

        let outcome = purge_uids(app_dir.path(), None, Some("unavailable"), "me@example.com", "INBOX", &[7, 8]).unwrap();

        assert_eq!(outcome, PurgeOutcome { removed: 0, queued: 2 });
        let queued = read_purge_queue(app_dir.path());
        assert_eq!(queued.get("me@example.com|INBOX"), Some(&vec![7u32, 8u32]));
    }

    #[test]
    fn purge_uids_is_a_no_op_when_nothing_is_configured() {
        let app_dir = tempfile::tempdir().unwrap();

        let outcome = purge_uids(app_dir.path(), None, Some("not_configured"), "me@example.com", "INBOX", &[9]).unwrap();

        assert_eq!(outcome, PurgeOutcome { removed: 0, queued: 0 });
        assert!(read_purge_queue(app_dir.path()).is_empty(), "no backup configured at all is not a queue-worthy event");
    }

    #[test]
    fn purge_uids_fails_closed_to_not_configured_when_the_caller_omits_the_status() {
        // A caller that forgets to pass `external_status` must not have its
        // omission read as "configured but unreachable" — that would queue a
        // purge for a user with no backup drive at all.
        let app_dir = tempfile::tempdir().unwrap();

        let outcome = purge_uids(app_dir.path(), None, None, "me@example.com", "INBOX", &[9]).unwrap();

        assert_eq!(outcome, PurgeOutcome { removed: 0, queued: 0 });
        assert!(read_purge_queue(app_dir.path()).is_empty());
    }

    // ── scan_uids ──────────────────────────────────────────────────────────
    //
    // The task brief's illustrative test called a single-signature
    // `scan_uids(mirror_root: &Path, ...)` and a hypothetical
    // `scan_uids_for_status("not_configured", &[])` helper that doesn't exist
    // in the real code. The actual `scan_uids` takes `mirror_root: Option<&Path>`
    // (see its doc comment for why one `Option` collapses the app's two
    // `None`-returning cases) — these tests exercise that real signature.

    #[test]
    fn scan_uids_is_none_when_no_mirror_root_is_resolved() {
        assert_eq!(scan_uids(None, "a@b.com", "INBOX"), None, "not configured and unreachable both resolve to no root");
    }

    #[test]
    fn scan_uids_is_some_empty_when_the_mirror_is_reachable_but_has_nothing() {
        let mirror_root = tempfile::tempdir().unwrap();
        // Reachable root, but this account/mailbox has no `cur/` at all yet —
        // still a confirmed "nothing mirrored", not an unknown.
        assert_eq!(scan_uids(Some(mirror_root.path()), "a@b.com", "INBOX"), Some(vec![]));
    }

    #[test]
    fn scan_uids_returns_every_mirrored_uid_when_reachable_and_populated() {
        let mirror_root = tempfile::tempdir().unwrap();
        let cur = mirror_root.path().join("a@b.com").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(crate::vault_files::build_maildir_filename(3, &[])), b"x").unwrap();
        std::fs::write(cur.join(crate::vault_files::build_maildir_filename(1, &[])), b"x").unwrap();

        let mut uids = scan_uids(Some(mirror_root.path()), "a@b.com", "INBOX").unwrap();
        uids.sort_unstable();
        assert_eq!(uids, vec![1u32, 3u32], "mirror_file_map is a HashMap — sort before comparing");
    }

    // ── Terminal progress frame (Task 7a) ────────────────────────────────────
    //
    // `run_graph_account` cannot be driven end-to-end in a unit test: it
    // builds its own `GraphClient::for_purpose(.., "backup")` and makes real HTTP
    // calls — no injected trait seam, the same real-code constraint the
    // "Graph resume checkpoint" tests below already ran into for Task 2 (see
    // that section's own comment). What both twins actually share, and what
    // this task's fix is really about, is `terminal_backup_progress`: the one
    // function that builds their identical terminal (`active: false`) frame.
    // These tests exercise it directly. The surrounding code changes
    // (asserted by inspection, not by a test that can't exist without a live
    // GraphClient) make calling it from `run_graph_account` unconditional —
    // once after the folder loop ends, for any reason: normal completion,
    // the cancel-`break` at the top of the loop, the cancel-`break` after a
    // folder finishes, or a zero-folder account that never runs an
    // iteration. Before this fix, Graph had no call to it at all.
    #[test]
    fn terminal_backup_progress_reports_cancelled_with_no_external_failures() {
        let progress = terminal_backup_progress("acct-1", true, 5, 2, 10, 1, 0, None);
        assert!(!progress.active, "the terminal frame is always the one that flips active off");
        assert!(progress.cancelled);
        assert!(!progress.success, "a cancelled run is not a successful one");
        assert_eq!(progress.folder, "Cancelled");
        assert!(progress.external_copy_ok, "no external failures means ok stays true");
        assert!(progress.external_copy_error.is_none());
        assert_eq!(progress.external_copy_failed_count, 0);
        assert_eq!(progress.total_emails, 11);
        assert_eq!(progress.completed_emails, 10);
        assert_eq!(progress.errors, 1);
    }

    /// Task 7b: the frame is the only path `BackupResult::error_message` has
    /// to the user now that the daemon drops the run's result — a Gmail
    /// bandwidth stop and `partial_error_message`'s "N of M could not be
    /// fetched" both ride here, on `last_error`. Task 7a hardcoded it `None`.
    #[test]
    fn terminal_backup_progress_carries_the_runs_error_message() {
        let why = "Daily download limit reached for this provider.".to_string();
        let progress = terminal_backup_progress("acct-1", true, 5, 2, 10, 0, 0, Some(why.clone()));
        assert_eq!(progress.last_error.as_deref(), Some(why.as_str()));

        let clean = terminal_backup_progress("acct-1", false, 5, 5, 10, 0, 0, None);
        assert!(clean.last_error.is_none(), "a run with nothing to report carries no message");
        assert!(clean.success);
    }

    #[test]
    fn terminal_backup_progress_reports_completion_and_external_failures() {
        let progress = terminal_backup_progress("acct-1", false, 5, 5, 20, 0, 3, None);
        assert!(!progress.active);
        assert!(!progress.cancelled);
        assert!(progress.success, "an external-copy failure is a degraded run, not a failed one");
        assert_eq!(progress.folder, "Complete");
        assert!(!progress.external_copy_ok);
        assert_eq!(progress.external_copy_failed_count, 3);
        assert_eq!(progress.external_copy_error.as_deref(), Some("3 emails failed to copy to external backup"));
    }

    // ── Graph resume checkpoint ──────────────────────────────────────────────
    //
    // The task brief's illustrative test called `run_graph_account(ctx)`
    // directly and read a `result.folder_checkpoints` map off `BackupResult`.
    // Neither exists in the real code: `run_graph_account` needs a live
    // `GraphClient` (network calls, no injected trait seam — matching how
    // `handlers/graph.rs`'s own routes construct one per call rather than
    // through a mockable interface), and `BackupResult.completed_folders` is
    // a single resume-position `usize` from Task 1, not a per-folder map.
    // These tests exercise the actual clamp logic
    // (`graph_completed_folders_checkpoint`, extracted from
    // `run_graph_backup_inner`'s final `BackupResult` build) that implements
    // the brief's real intent: a folder the ledger refused must not be
    // skipped by a resumed run, matching `backup.rs:1394-1397`'s behavior
    // today.

    /// Graph has no seam for a whole run: the mapping its runners apply to a
    /// folder whose listing failed. A refused token ends the run; anything
    /// else skips the folder with the words the user reads.
    #[test]
    fn a_folder_that_will_not_list_is_skipped_unless_the_sign_in_failed() {
        assert_eq!(
            graph_unlisted("Archive", "Graph list_messages failed (500) busy".into()),
            Ok("Archive was not backed up: Graph list_messages failed (500) busy".into())
        );
        assert_eq!(graph_unlisted("Archive", "Graph list_messages failed (401) expired".into()), Err("Graph list_messages failed (401) expired".into()));
        // Throttling and a request that never got an answer end the run too:
        // it is retried, as before folders were skipped.
        // 503 is throttling too, as the JMAP client reads it; 403 stays a
        // skip (Graph refuses single folders that way).
        assert_eq!(graph_unlisted("Archive", "Graph list_messages failed (403) denied".into()), Ok("Archive was not backed up: Graph list_messages failed (403) denied".into()));
        for fatal in ["Graph list_messages failed (429:retry_after=30) slow down", "Graph list_messages failed (503) busy", "Graph list_messages request failed: connection reset"] {
            assert_eq!(graph_unlisted("Archive", fatal.into()), Err(fatal.into()));
        }
        use crate::jmap::types::JmapError;
        assert_eq!(jmap_unlisted("Work", JmapError::Unauthorized), Err("E_JMAP_AUTH: authentication failed".into()));
        for fatal in [JmapError::RateLimited { retry_after: Some(5) }, JmapError::Transport("reset".into())] {
            assert_eq!(jmap_unlisted("Work", fatal.clone()), Err(fatal.to_string()));
        }
        let busy = JmapError::Method { kind: "serverFail".into(), description: None };
        assert_eq!(jmap_unlisted("Work", busy.clone()), Ok(format!("Work was not backed up: {busy}")));
        // The checkpoint stops at the first folder that did not list.
        let unlisted = (2usize, "Archive was not backed up: busy".to_string());
        assert_eq!((unlisted_checkpoint(5, Some(&unlisted)), unlisted_checkpoint(1, Some(&unlisted)), unlisted_checkpoint(5, None)), (2, 1, 5));
    }

    #[test]
    fn graph_completed_folders_checkpoint_stops_at_the_refused_folder_when_cancelled() {
        let refused = (2usize, "Refused Folder was not backed up: ledger busy".to_string());
        let checkpoint = graph_completed_folders_checkpoint(5, Some(&refused), true);
        assert_eq!(checkpoint, 2, "a resumed run must re-scan the refused folder, not skip past it");
    }

    #[test]
    fn graph_completed_folders_checkpoint_is_unclamped_when_the_run_was_not_cancelled() {
        // A run that reached the end of its folder loop already moved past
        // the refused folder on its own — `completed_folders` counts it like
        // any other and nothing here should claw it back.
        let refused = (2usize, "Refused Folder was not backed up: ledger busy".to_string());
        let checkpoint = graph_completed_folders_checkpoint(5, Some(&refused), false);
        assert_eq!(checkpoint, 5);
    }

    #[test]
    fn graph_completed_folders_checkpoint_passes_through_with_no_refused_folder() {
        assert_eq!(graph_completed_folders_checkpoint(5, None, true), 5);
        assert_eq!(graph_completed_folders_checkpoint(5, None, false), 5);
    }

    #[test]
    fn parallel_checkpoint_stops_before_the_first_incomplete_folder() {
        assert_eq!(contiguous_completed_checkpoint(4, &[true, true, false, true, true]), 6);
        assert_eq!(contiguous_completed_checkpoint(4, &[true, true, true]), 7);
    }

    // ── sync_locations / scan_external_uids / purge_backup_files /
    //    partial_error_message (Task 5 carry-over) ───────────────────────────
    //
    // These cases came over verbatim (paths and helper spellings aside) from
    // `src-tauri/src/backup.rs`'s own test modules when Task 5 deleted the
    // app-side runners: Tasks 1-3 ported the *functions* but not all of their
    // coverage, and these are the hard-won invariants — flags surviving both
    // directions of the mirror sync, a uid prefix (`1010` vs `101`) not being
    // purged by accident, and a partial run explaining itself instead of
    // saying "Unknown error".

    fn eml(message_id: &str) -> Vec<u8> {
        format!("From: a@b.test\r\nSubject: s\r\nMessage-ID: <{}>\r\n\r\nbody\r\n", message_id).into_bytes()
    }

    /// Flags must survive both directions of the vault ↔ mirror sync, and
    /// legacy flagless `<uid>.eml` backups must still restore — carrying `A`,
    /// because the restored copy is a vault copy: without it the row never
    /// appears in the list and Clear cached emails deletes the file.
    #[test]
    fn sync_locations_preserves_flags() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        let ext = tmp.path().join("ext");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&ext).unwrap();

        let p = crate::maildir::INFO_PREFIX;
        std::fs::write(app.join(format!("101{p}SF.eml")), b"seen+flagged").unwrap();
        std::fs::write(ext.join(format!("202{p}S.eml")), b"seen").unwrap();
        std::fs::write(ext.join("303.eml"), b"legacy").unwrap();

        assert_eq!(sync_locations(&app, &ext).0, 3);

        assert!(ext.join(format!("101{p}SF.eml")).exists(), "flags lost vault → mirror");
        assert!(app.join(format!("202{p}AS.eml")).exists(), "flags lost mirror → vault");
        assert!(app.join(format!("303{p}A.eml")).exists(), "legacy backup did not restore");

        // Second pass must be a no-op — no duplicates under either naming scheme.
        assert_eq!(sync_locations(&app, &ext).0, 0);
    }

    /// The mirror keeps a message under the uid the PREVIOUS generation gave it.
    /// Once `repair_generation` has set that message aside, the restore
    /// direction must not hand it back — otherwise every backup run undoes the
    /// repair, and `.uidvalidity` already matches so nothing re-checks.
    #[test]
    fn sync_locations_does_not_resurrect_orphans() {
        let tmp = tempfile::tempdir().unwrap();
        let mailbox = tmp.path().join("INBOX");
        let app = mailbox.join("cur");
        let orphaned = mailbox.join(crate::maildir::ORPHAN_DIR);
        let ext = tmp.path().join("ext");
        for dir in [&app, &orphaned, &ext] {
            std::fs::create_dir_all(dir).unwrap();
        }

        // The repair read this message, found no uid for it on the current
        // server, and moved it aside.
        let p = crate::maildir::INFO_PREFIX;
        std::fs::write(orphaned.join(format!("4{p}.eml")), eml("strictseal@old-host.test")).unwrap();
        // The mirror still holds the same message under the same old uid.
        std::fs::write(ext.join(format!("4{p}.eml")), eml("strictseal@old-host.test")).unwrap();
        // ...and a genuinely missing message the restore SHOULD bring back.
        std::fs::write(ext.join(format!("7{p}S.eml")), eml("still-on-this-server@mock.test")).unwrap();

        assert_eq!(sync_locations(&app, &ext).0, 1, "exactly one file should restore");

        assert!(
            crate::vault_eml::find_file_by_uid(&app, 4).is_none(),
            "an orphaned message came back into cur/ under its old uid"
        );
        assert!(crate::vault_eml::find_file_by_uid(&app, 7).is_some(), "a legitimate restore was blocked");
    }

    /// A mirror file with no Message-ID cannot be shown to be an orphan, and
    /// absence of proof is not proof — it still restores.
    #[test]
    fn sync_locations_restores_a_file_with_no_message_id() {
        let tmp = tempfile::tempdir().unwrap();
        let mailbox = tmp.path().join("INBOX");
        let app = mailbox.join("cur");
        let orphaned = mailbox.join(crate::maildir::ORPHAN_DIR);
        let ext = tmp.path().join("ext");
        for dir in [&app, &orphaned, &ext] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let p = crate::maildir::INFO_PREFIX;
        std::fs::write(orphaned.join(format!("4{p}.eml")), eml("set-aside@old-host.test")).unwrap();
        std::fs::write(ext.join(format!("9{p}.eml")), b"From: a@b.test\r\nSubject: no id\r\n\r\nbody".to_vec()).unwrap();

        assert_eq!(sync_locations(&app, &ext).0, 1);
        assert!(crate::vault_eml::find_file_by_uid(&app, 9).is_some());
    }

    /// A vault copy (with its backup copy) and the folder's two message dirs.
    fn removal_fixture(uid: u32, raw: &[u8]) -> (tempfile::TempDir, tempfile::TempDir, VaultRegistry, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let (app, reg) = test_registry(root.path());
        crate::vault_files::store(&reg, root.path(), "acct", "INBOX", uid, raw, &["archived".to_string()], true).unwrap();
        let cur = crate::message_store::maildir_messages_dir(&crate::message_store::mailbox_dir(root.path(), "acct", "INBOX"));
        let ext = root.path().join("ext");
        assert_eq!(sync_locations(&cur, &ext).0, 1, "the backup copy is made");
        (root, app, reg, cur, ext)
    }

    /// The user removed the vault copy (unarchive, a vault-only delete, a
    /// draft cleanup): the backup still holds it, and the next backup run's
    /// restore direction must not bring it back.
    #[test]
    fn sync_locations_does_not_restore_a_message_the_vault_deleted() {
        let (root, _app, reg, cur, ext) = removal_fixture(47784, &eml("deleted@x"));
        assert!(crate::vault_files::delete(&reg, root.path(), "acct", "INBOX", 47784).unwrap());
        sync_locations(&cur, &ext);
        assert!(crate::vault_eml::find_file_by_uid(&cur, 47784).is_none(), "a deleted vault copy came back from the backup");
        assert!(crate::vault_eml::find_file_by_uid(&ext, 47784).is_some(), "the backup copy stays");
    }

    /// Same for the bulk removal (unarchive of a selection).
    #[test]
    fn sync_locations_does_not_restore_messages_a_bulk_removal_deleted() {
        let (root, _app, reg, cur, ext) = removal_fixture(9, &eml("bulk@x"));
        assert_eq!(crate::vault_files::delete_maildir_files(&reg, root.path(), "acct", "INBOX", &HashSet::from([9])).0, 1);
        sync_locations(&cur, &ext);
        assert!(crate::vault_eml::find_file_by_uid(&cur, 9).is_none(), "an unarchived copy came back from the backup");
    }

    /// The record of a removal names the bytes removed: another message the
    /// backup holds under that uid (the folder was renumbered) still restores.
    #[test]
    fn sync_locations_restores_other_bytes_under_a_deleted_uid() {
        let (root, _app, reg, cur, ext) = removal_fixture(5, &eml("old@x"));
        assert!(crate::vault_files::delete(&reg, root.path(), "acct", "INBOX", 5).unwrap());
        for entry in std::fs::read_dir(&ext).unwrap().flatten() { std::fs::remove_file(entry.path()).unwrap(); }
        std::fs::write(ext.join(format!("5{}S.eml", crate::maildir::INFO_PREFIX)), eml("renumbered@x")).unwrap();
        assert_eq!(sync_locations(&cur, &ext).0, 1);
        assert!(crate::vault_eml::find_file_by_uid(&cur, 5).is_some(), "a different message under the uid was blocked");
    }

    /// Stored again after a removal (put back, an undo): a later loss of the
    /// file is a loss, not a removal, and the backup restores it.
    #[test]
    fn sync_locations_restores_a_message_stored_again_after_its_removal() {
        let raw = eml("again@x");
        let (root, _app, reg, cur, ext) = removal_fixture(6, &raw);
        assert!(crate::vault_files::delete(&reg, root.path(), "acct", "INBOX", 6).unwrap());
        crate::vault_files::store(&reg, root.path(), "acct", "INBOX", 6, &raw, &["archived".to_string()], true).unwrap();
        let path = crate::vault_eml::find_file_by_uid(&cur, 6).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(sync_locations(&cur, &ext).0, 1);
        assert!(crate::vault_eml::find_file_by_uid(&cur, 6).is_some(), "a lost copy did not restore");
    }

    /// With no `orphaned/` dir at all — a vault that has never been repaired —
    /// the guard costs nothing and blocks nothing.
    #[test]
    fn sync_locations_restores_when_nothing_was_ever_orphaned() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("INBOX").join("cur");
        let ext = tmp.path().join("ext");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&ext).unwrap();

        std::fs::write(ext.join(format!("11{}S.eml", crate::maildir::INFO_PREFIX)), eml("fresh@mock.test")).unwrap();

        assert_eq!(sync_locations(&app, &ext).0, 1);
        assert!(crate::vault_eml::find_file_by_uid(&app, 11).is_some());
    }

    /// The mirror scanner must recognise every filename shape the mirror has
    /// carried — `<uid>:2,<flags>.eml`, `<uid>.eml`, `<uid>_<flags>.eml` —
    /// or a backed-up message renders as "not backed up".
    #[test]
    fn scan_external_uids_reads_every_filename_shape() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("luke@mock.test").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(format!("11{}S.eml", crate::maildir::INFO_PREFIX)), b"a").unwrap();
        std::fs::write(cur.join("12.eml"), b"b").unwrap();
        std::fs::write(cur.join("13_S.eml"), b"c").unwrap();
        std::fs::write(cur.join("not-a-uid.eml"), b"d").unwrap();

        let uids = scan_external_uids(tmp.path(), "luke@mock.test", "INBOX").unwrap();
        assert_eq!(uids.len(), 3);
        for uid in [11u32, 12, 13] {
            assert!(uids.contains(&uid), "missing uid {}", uid);
        }

        // A mailbox with no mirror directory is empty, not an error.
        assert!(scan_external_uids(tmp.path(), "luke@mock.test", "Sent").unwrap().is_empty());
    }

    /// `sync_locations` before its one-pass listings, verbatim but for paths:
    /// a directory rescan per file in both directions. Kept as a reference for
    /// the UID RULES, not for the flags — it carries the same `archived` push
    /// the restore does, so the equivalence below still says something about
    /// which files move rather than what they are called.
    fn sync_locations_per_uid(vault_cur_dir: &Path, backup_dir: &Path) -> usize {
        use std::fs;
        // The per-uid mirror lookup the one-pass listings replaced (was
        // `src-tauri/src/main.rs`'s test-only `find_msg_file_by_uid`): one
        // directory rescan per call, either naming scheme.
        fn find_msg_file_by_uid(dir: &Path, uid: u32) -> Option<PathBuf> {
            for entry in fs::read_dir(dir).ok()?.flatten() {
                if crate::maildir::mirror_filename_uid(&entry.file_name().to_string_lossy()) == Some(uid) {
                    return Some(entry.path());
                }
            }
            None
        }
        let mut synced = 0;
        let _ = fs::create_dir_all(vault_cur_dir);
        if fs::create_dir_all(backup_dir).is_err() {
            return 0;
        }
        if let Ok(entries) = fs::read_dir(vault_cur_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() { continue; }
                let name = entry.file_name().to_string_lossy().to_string();
                let uid_str = name.split(|c: char| c == crate::maildir::INFO_SEP || c == '.' || c == '_').next().unwrap_or(&name);
                let uid: u32 = match uid_str.parse() { Ok(u) => u, Err(_) => continue };
                if find_msg_file_by_uid(backup_dir, uid).is_some() { continue; }
                let dst_name = if name.ends_with(".eml") { name.clone() } else { format!("{}.eml", name) };
                if fs::copy(entry.path(), backup_dir.join(&dst_name)).is_ok() { synced += 1; }
            }
        }
        let mut orphaned_ids: Option<HashSet<String>> = None;
        if let Ok(entries) = fs::read_dir(backup_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() { continue; }
                let name = entry.file_name().to_string_lossy().to_string();
                if !name.ends_with(".eml") { continue; }
                let uid_str = name.split(|c: char| c == crate::maildir::INFO_SEP || c == '.' || c == '_').next().unwrap_or(&name);
                let uid: u32 = match uid_str.parse() { Ok(u) => u, Err(_) => continue };
                if crate::vault_eml::find_file_by_uid(vault_cur_dir, uid).is_some() { continue; }
                let ids = orphaned_ids.get_or_insert_with(|| orphaned_message_ids(vault_cur_dir));
                if !ids.is_empty() {
                    if let Some(id) = crate::maildir::read_message_id(&entry.path()) {
                        if ids.contains(&id) { continue; }
                    }
                }
                let mut flags = crate::vault_eml::parse_flags_from_filename(&name);
                flags.push("archived".to_string());
                let dst = vault_cur_dir.join(crate::vault_files::build_maildir_filename(uid, &flags));
                if fs::copy(entry.path(), &dst).is_ok() { synced += 1; }
            }
        }
        synced
    }

    /// Every name shape either side has held, and the edges each direction's
    /// uid rule draws: the vault side matches `<uid>:` exactly, the mirror
    /// side takes whatever precedes the first ':', '.' or '_'.
    fn seed_presync(base: &Path) -> (PathBuf, PathBuf) {
        use std::fs;
        let mailbox = base.join("INBOX");
        let app = mailbox.join("cur");
        let orphaned = mailbox.join(crate::maildir::ORPHAN_DIR);
        let ext = base.join("ext");
        for dir in [&app, &orphaned, &ext] {
            fs::create_dir_all(dir).unwrap();
        }
        let p = crate::maildir::INFO_PREFIX;
        for name in [
            format!("101{p}SF.eml"), // vault only: mirrored under its own name
            format!("102{p}S"),      // vault only, no extension: mirrored as .eml
            "103_S.eml".to_string(), // legacy name in the vault: mirrored, then restored as 103:2,A.eml
            format!("104{p}S.eml"),  // mirror holds 104.eml: nothing moves
            format!("105{p}F.eml"),  // mirror holds 105_S.eml: nothing moves
            format!("07{p}S.eml"),   // mirror side reads 7, vault side does not
            format!("300{p}S.eml"),  // the mirror's directory named 300.eml counts as a copy
            "notes.txt".to_string(),
            "_meta.json".to_string(),
        ] {
            fs::write(app.join(&name), format!("app {}", name)).unwrap();
        }
        fs::create_dir_all(app.join("400")).unwrap();
        for name in [
            format!("202{p}S.eml"), // mirror only: restored with its flags, plus archived
            "203.eml".to_string(),  // legacy flagless: restored as 203:2,A.eml
            "204_S.eml".to_string(), // legacy underscore: restored, flags not parsed
            format!("205{p}F"),     // no .eml: never restored
            "08.eml".to_string(),   // restored as 8:2,A.eml
            "104.eml".to_string(),
            "105_S.eml".to_string(),
            format!("7{p}S.eml"), // the vault's 07:2,S.eml is not uid 7: restored
            format!(".4711{p}S.eml.tmp-1"),
        ] {
            fs::write(ext.join(&name), format!("ext {}", name)).unwrap();
        }
        fs::create_dir_all(ext.join("300.eml")).unwrap();
        fs::write(ext.join("206.eml"), eml("set-aside@old-host.test")).unwrap();
        fs::write(orphaned.join(format!("206{p}.eml")), eml("set-aside@old-host.test")).unwrap();
        fs::write(ext.join("207.eml"), b"From: a@b.test\r\nSubject: no id\r\n\r\nbody".to_vec()).unwrap();
        (app, ext)
    }

    fn listing(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut out: Vec<(String, Vec<u8>)> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| {
                let bytes = if e.path().is_dir() { b"<dir>".to_vec() } else { std::fs::read(e.path()).unwrap() };
                (e.file_name().to_string_lossy().to_string(), bytes)
            })
            .collect();
        out.sort();
        out
    }

    #[test]
    fn sync_locations_matches_the_per_uid_version_on_every_name_shape() {
        let tmp = tempfile::tempdir().unwrap();
        let (old_app, old_ext) = seed_presync(&tmp.path().join("old"));
        let (new_app, new_ext) = seed_presync(&tmp.path().join("new"));

        for pass in ["first", "second"] {
            let old = sync_locations_per_uid(&old_app, &old_ext);
            let new = sync_locations(&new_app, &new_ext).0;
            assert_eq!(new, old, "{pass} pass synced a different count");
            assert_eq!(listing(&new_app), listing(&old_app), "{pass} pass: vault side differs");
            assert_eq!(listing(&new_ext), listing(&old_ext), "{pass} pass: mirror side differs");
        }

        // The fixture has to reach the paths it claims to, or agreement is vacuous.
        let app_names: Vec<String> = listing(&new_app).into_iter().map(|(n, _)| n).collect();
        let ext_names: Vec<String> = listing(&new_ext).into_iter().map(|(n, _)| n).collect();
        let p = crate::maildir::INFO_PREFIX;
        for name in [
            format!("202{p}AS.eml"), format!("203{p}A.eml"), format!("204{p}A.eml"), format!("8{p}A.eml"),
            format!("7{p}AS.eml"), format!("103{p}A.eml"), format!("207{p}A.eml"),
        ] {
            assert!(app_names.contains(&name), "not restored: {name} in {app_names:?}");
        }
        for name in [
            format!("206{p}.eml"), format!("205{p}F.eml"), format!("205{p}.eml"), format!("104{p}.eml"), format!("105{p}.eml"),
            format!("206{p}A.eml"), format!("205{p}AF.eml"), format!("104{p}A.eml"), format!("105{p}A.eml"),
        ] {
            assert!(!app_names.contains(&name), "restored but should not be: {name}");
        }
        for name in [format!("101{p}SF.eml"), format!("102{p}S.eml"), "103_S.eml".to_string()] {
            assert!(ext_names.contains(&name), "not mirrored: {name} in {ext_names:?}");
        }
        for name in [format!("104{p}S.eml"), format!("105{p}F.eml"), format!("07{p}S.eml"), format!("300{p}S.eml")] {
            assert!(!ext_names.contains(&name), "mirrored but should not be: {name}");
        }
    }

    /// Two files for one uid on one side: the first copy has to count for the
    /// second, as the per-uid rescan found the file it had just copied.
    #[test]
    fn sync_locations_copies_one_file_per_uid_when_a_side_holds_two() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("INBOX").join("cur");
        let ext = tmp.path().join("ext");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&ext).unwrap();
        let p = crate::maildir::INFO_PREFIX;
        std::fs::write(app.join(format!("209{p}S.eml")), b"a").unwrap();
        std::fs::write(app.join("209_S.eml"), b"b").unwrap();
        std::fs::write(ext.join("208.eml"), b"c").unwrap();
        std::fs::write(ext.join(format!("208{p}S.eml")), b"d").unwrap();

        assert_eq!(sync_locations(&app, &ext).0, 2);

        let count = |dir: &Path, uid: u32| {
            std::fs::read_dir(dir)
                .unwrap()
                .flatten()
                .filter(|e| crate::maildir::mirror_filename_uid(&e.file_name().to_string_lossy()) == Some(uid))
                .count()
        };
        assert_eq!(count(&ext, 209), 1, "both vault files for uid 209 were mirrored");
        assert_eq!(count(&app, 208), 1, "both mirror files for uid 208 were restored");
        assert_eq!(sync_locations(&app, &ext).0, 0);
    }

    /// No mirror, nothing to pre-sync: the vault as it stands, and a folder
    /// nothing was ever stored into is empty rather than an error.
    #[test]
    fn vault_uids_after_presync_without_a_mirror_reads_the_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("INBOX").join("cur");
        let (_app, reg) = test_registry(tmp.path());
        assert!(vault_uids_after_presync_at(&reg, "acct", "INBOX", &app, None, None, &Steps::UNWATCHED).unwrap().is_empty());

        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(app.join(format!("5{}S.eml", crate::maildir::INFO_PREFIX)), eml("in-the-vault@mock.test")).unwrap();
        assert_eq!(vault_uids_after_presync_at(&reg, "acct", "INBOX", &app, None, None, &Steps::UNWATCHED).unwrap(), HashSet::from([5]));
    }

    /// A registry for the vault at `root`, its file in a tempdir of its own.
    fn test_registry(root: &Path) -> (tempfile::TempDir, VaultRegistry) {
        let app = tempfile::tempdir().unwrap();
        let reg = VaultRegistry::open(app.path(), root);
        (app, reg)
    }

    /// The pre-sync's restore into the vault is a raw copy outside the
    /// registry's lock: it invalidates the folder, so the next read lists the
    /// restored uid. Copies the other way touch only the mirror and leave the
    /// folder verified.
    #[test]
    fn a_presync_restore_makes_the_registry_list_the_folder_again_and_a_mirror_copy_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = test_registry(root);
        let cur = crate::vault_files::cur_path(root, "acct", "INBOX");
        let mirror = root.join("mirror").join("me@mock.test").join("INBOX").join("cur");
        std::fs::create_dir_all(&mirror).unwrap();
        write_vault_file(&mirror, 42, &[]);
        assert_eq!(reg.uid_sets(root, "acct", "INBOX"), Some((vec![], vec![])));

        vault_uids_after_presync_at(&reg, "acct", "INBOX", &cur, Some(&root.join("mirror")), Some(&mirror), &Steps::UNWATCHED).unwrap();
        assert_eq!(reg.uid_sets(root, "acct", "INBOX"), Some((vec![42], vec![42])), "restored copies carry `A`");
        assert_eq!(reg.listing_count(), 2);

        crate::vault_files::store(&reg, root, "acct", "INBOX", 7, b"seven", &[], true).unwrap();
        vault_uids_after_presync_at(&reg, "acct", "INBOX", &cur, Some(&root.join("mirror")), Some(&mirror), &Steps::UNWATCHED).unwrap();
        assert!(mirror.join(format!("7{}.eml", crate::maildir::INFO_PREFIX)).exists(), "the vault-only uid went to the mirror");
        assert_eq!(reg.uid_sets(root, "acct", "INBOX"), Some((vec![7, 42], vec![42])));
        assert_eq!(reg.listing_count(), 2, "a mirror-only copy leaves the folder verified");
    }

    fn seed_mirror(root: &Path, email: &str, mailbox: &str, names: &[String]) {
        let cur = root.join(email).join(mailbox).join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        for n in names {
            std::fs::write(cur.join(n), b"x").unwrap();
        }
    }

    #[test]
    fn purge_backup_files_removes_every_legacy_filename_shape() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let p = crate::maildir::INFO_PREFIX;
        // The three shapes the mirror has carried over its lifetime.
        seed_mirror(root, "me@x.test", "INBOX.Spam", &[
            format!("101{p}S.eml"), "102.eml".to_string(), "103_S.eml".to_string(), format!("104{p}S.eml"), format!("1010{p}S.eml"),
        ]);

        let uids: HashSet<u32> = [101u32, 102, 103].into_iter().collect();
        let removed = purge_backup_files(root, "me@x.test", "INBOX.Spam", &uids).unwrap();

        let cur = root.join("me@x.test").join("INBOX.Spam").join("cur");
        assert_eq!(removed, 3);
        assert!(!cur.join(format!("101{p}S.eml")).exists());
        assert!(!cur.join("102.eml").exists());
        assert!(!cur.join("103_S.eml").exists());
        assert!(cur.join(format!("104{p}S.eml")).exists());
        assert!(cur.join(format!("1010{p}S.eml")).exists(), "1010 must survive a purge of 101");
    }

    #[test]
    fn purge_backup_files_on_a_missing_mirror_dir_removes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let uids: HashSet<u32> = [1u32].into_iter().collect();
        assert_eq!(purge_backup_files(tmp.path(), "me@x.test", "INBOX", &uids).unwrap(), 0);
    }

    #[test]
    fn queue_purge_appends_and_dedupes() {
        let tmp = tempfile::tempdir().unwrap();
        let dd = tmp.path();

        queue_purge(dd, "me@x.test", "INBOX.Spam", &[1, 2]).unwrap();
        queue_purge(dd, "me@x.test", "INBOX.Spam", &[2, 3]).unwrap();
        queue_purge(dd, "me@x.test", "INBOX", &[9]).unwrap();

        let q = read_purge_queue(dd);
        assert_eq!(q.get("me@x.test|INBOX.Spam").unwrap(), &vec![1, 2, 3]);
        assert_eq!(q.get("me@x.test|INBOX").unwrap(), &vec![9]);
    }

    #[test]
    fn a_corrupt_legacy_queue_file_reads_as_empty() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("pending_backup_purge.json"), b"{ not json").unwrap();
        assert!(read_purge_queue(tmp.path()).is_empty());
    }

    #[test]
    fn drain_of_empty_queue_is_a_noop() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(drain_purge_queue(tmp.path(), tmp.path()), 0);
    }

    #[test]
    fn drain_retains_malformed_key_but_still_drains_valid_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let dd = tmp.path().join("data");
        let root = tmp.path().join("mirror");
        std::fs::create_dir_all(&dd).unwrap();
        seed_mirror(&root, "me@x.test", "INBOX", &[format!("4{}S.eml", crate::maildir::INFO_PREFIX)]);

        let mut q: std::collections::BTreeMap<String, Vec<u32>> = Default::default();
        q.insert("malformed-no-pipe".to_string(), vec![1, 2]);
        q.insert("me@x.test|INBOX".to_string(), vec![4]);
        write_purge_queue(&dd, &q).unwrap();

        let removed = drain_purge_queue(&dd, &root);

        assert_eq!(removed, 1, "the well-formed entry must still drain");
        assert!(!root.join("me@x.test").join("INBOX").join("cur").join(format!("4{}S.eml", crate::maildir::INFO_PREFIX)).exists());
        assert_eq!(
            read_purge_queue(&dd),
            std::collections::BTreeMap::from([("malformed-no-pipe".to_string(), vec![1, 2])]),
            "unresolved evidence stays exact while the valid queue entry is removed"
        );
    }

    // ── partial_error_message ────────────────────────────────────────────────

    #[test]
    fn partial_error_message_with_no_errors_says_nothing() {
        assert_eq!(partial_error_message(0, 788, None), None);
    }

    /// The 2026-08-27 report: 788 of 789 saved, and the notification said
    /// "Backup failed - Unknown error" because this string was `None`.
    #[test]
    fn partial_error_message_names_the_count_and_the_server() {
        let msg = partial_error_message(1, 788, Some("IMAP fetch failed: UID FETCH 799 failed"))
            .expect("a run with errors must explain itself");
        assert!(msg.contains("1 of 789 messages"), "got {msg}");
        assert!(msg.contains("UID FETCH 799 failed"), "got {msg}");
    }

    #[test]
    fn partial_error_message_falls_back_to_the_count_when_the_error_is_blank() {
        assert_eq!(partial_error_message(2, 0, Some("   ")).unwrap(), "2 of 2 messages could not be fetched.");
    }

    #[test]
    fn partial_error_message_is_singular_when_one_message_was_attempted() {
        assert_eq!(partial_error_message(1, 0, None).unwrap(), "1 of 1 message could not be fetched.");
    }

    // ── copy_uids_to_mirror ──────────────────────────────────────────────────

    const ACCT: &str = "acct-1";
    const MAIL: &str = "me@x.test";
    const BOX: &str = "INBOX";

    struct CopyFx {
        vault: tempfile::TempDir,
        mirror: tempfile::TempDir,
    }

    impl CopyFx {
        fn new() -> Self {
            Self { vault: tempfile::tempdir().unwrap(), mirror: tempfile::tempdir().unwrap() }
        }
        fn vault_cur(&self) -> PathBuf {
            crate::vault_files::cur_path(self.vault.path(), ACCT, BOX)
        }
        fn mirror_cur(&self) -> PathBuf {
            self.mirror.path().join(MAIL).join(BOX).join("cur")
        }
        /// An archived vault copy (`A` in its name), named the way the archive names it.
        fn vault_msg(&self, uid: u32, id: &str, body: &str) -> PathBuf {
            self.vault_file(uid, &["archived", "seen"], id, body)
        }
        fn vault_file(&self, uid: u32, flags: &[&str], id: &str, body: &str) -> PathBuf {
            let cur = self.vault_cur();
            std::fs::create_dir_all(&cur).unwrap();
            let flags: Vec<String> = flags.iter().map(|f| f.to_string()).collect();
            let path = cur.join(crate::vault_files::build_maildir_filename(uid, &flags));
            std::fs::write(&path, mail_bytes(id, body)).unwrap();
            path
        }
        fn mirror_file(&self, name: &str, id: &str, body: &str) -> PathBuf {
            let cur = self.mirror_cur();
            std::fs::create_dir_all(&cur).unwrap();
            let path = cur.join(name);
            std::fs::write(&path, mail_bytes(id, body)).unwrap();
            path
        }
        fn copy(&self, uids: &[u32]) -> Result<MirrorCopyOutcome, String> {
            copy_uids_to_mirror(self.vault.path(), self.mirror.path(), ACCT, MAIL, BOX, uids)
        }
        fn mirror_names(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(self.mirror_cur())
                .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
                .unwrap_or_default();
            names.sort();
            names
        }
    }

    fn mail_bytes(id: &str, body: &str) -> Vec<u8> {
        format!("Message-ID: <{id}>\r\nSubject: t\r\n\r\n{body}").into_bytes()
    }

    #[test]
    fn copy_uids_to_mirror_copies_each_vault_file_under_its_own_name_and_verifies_it() {
        let fx = CopyFx::new();
        let a = fx.vault_msg(1, "a@x", "first body");
        let b = fx.vault_msg(2, "b@x", "second body");

        let out = fx.copy(&[1, 2]).unwrap();

        assert_eq!(out.copied, vec![1, 2]);
        assert_eq!(out.verified, vec![1, 2]);
        assert!(out.missing.is_empty() && out.mismatched.is_empty() && out.failed.is_empty(), "{out:?}");
        for src in [&a, &b] {
            let dst = fx.mirror_cur().join(src.file_name().unwrap());
            assert_eq!(std::fs::read(&dst).unwrap(), std::fs::read(src).unwrap(), "same bytes, same Maildir name");
        }
        assert_eq!(fx.mirror_names().len(), 2, "no temp file is left beside the copies: {:?}", fx.mirror_names());
        assert!(
            fx.mirror_names().iter().all(|n| crate::maildir::mirror_filename_uid(n).is_some()),
            "every name in the mirror parses as a record: {:?}",
            fx.mirror_names()
        );
    }

    #[test]
    fn copy_uids_to_mirror_reports_a_uid_with_no_vault_file_as_missing_and_writes_nothing() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "body");

        let out = fx.copy(&[1, 9]).unwrap();

        assert_eq!(out.verified, vec![1]);
        assert_eq!(out.missing, vec![9]);
        assert_eq!(fx.mirror_names().len(), 1);
    }

    #[test]
    fn copy_uids_to_mirror_never_overwrites_a_different_message_at_the_same_name() {
        let fx = CopyFx::new();
        let src = fx.vault_msg(1, "mine@x", "the vault message");
        let name = src.file_name().unwrap().to_string_lossy().to_string();
        let other = fx.mirror_file(&name, "someone-else@x", "a different message under the same name");
        let before = std::fs::read(&other).unwrap();

        let out = fx.copy(&[1]).unwrap();

        assert_eq!(out.mismatched, vec![1], "{out:?}");
        assert!(out.verified.is_empty() && out.copied.is_empty(), "a mismatch is never verified: {out:?}");
        assert_eq!(std::fs::read(&other).unwrap(), before, "the other message is untouched");
        assert_eq!(fx.mirror_names(), vec![name], "no second file for the uid either");
    }

    #[test]
    fn copy_uids_to_mirror_never_overwrites_a_different_message_held_under_another_name_for_the_uid() {
        let fx = CopyFx::new();
        fx.vault_msg(3, "mine@x", "the vault message");
        let legacy = fx.mirror_file("3.eml", "not-mine@x", "another message that owns uid 3 on the drive");
        let before = std::fs::read(&legacy).unwrap();

        let out = fx.copy(&[3]).unwrap();

        assert_eq!(out.mismatched, vec![3], "{out:?}");
        assert_eq!(std::fs::read(&legacy).unwrap(), before);
        assert_eq!(fx.mirror_names(), vec!["3.eml".to_string()], "the drive gets no second copy of uid 3");
    }

    #[test]
    fn copy_uids_to_mirror_counts_a_copy_already_on_the_drive_as_verified_without_writing() {
        let fx = CopyFx::new();
        fx.vault_msg(4, "same@x", "one message");
        // The same bytes under a legacy mirror name: presence by uid, proof by content.
        fx.mirror_file("4.eml", "same@x", "one message");

        let out = fx.copy(&[4]).unwrap();

        assert_eq!(out.verified, vec![4]);
        assert!(out.copied.is_empty(), "nothing is written for a message the drive already holds: {out:?}");
        assert_eq!(fx.mirror_names(), vec!["4.eml".to_string()]);
    }

    #[test]
    fn copy_uids_to_mirror_does_not_trust_a_copy_with_the_right_id_and_the_wrong_length() {
        let fx = CopyFx::new();
        fx.vault_msg(5, "same@x", "the whole message");
        fx.mirror_file("5.eml", "same@x", "the whole mess");

        let out = fx.copy(&[5]).unwrap();

        assert_eq!(out.mismatched, vec![5], "a truncated drive copy is not a backup: {out:?}");
        assert!(out.verified.is_empty());
    }

    #[test]
    fn copy_uids_to_mirror_is_idempotent() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "first");
        fx.vault_msg(2, "b@x", "second");

        let first = fx.copy(&[1, 2]).unwrap();
        let second = fx.copy(&[1, 2]).unwrap();

        assert_eq!(first.copied, vec![1, 2]);
        assert!(second.copied.is_empty(), "the second call writes nothing: {second:?}");
        assert_eq!(second.verified, vec![1, 2]);
        assert_eq!(fx.mirror_names().len(), 2);
    }

    #[test]
    fn copy_uids_to_mirror_prefers_the_archived_vault_copy_over_a_cache_copy() {
        let fx = CopyFx::new();
        fx.vault_file(6, &["seen"], "cache@x", "the working cache copy");
        let archived = fx.vault_file(6, &["seen", "archived"], "arch@x", "the archived copy");

        let out = fx.copy(&[6]).unwrap();

        assert_eq!(out.verified, vec![6]);
        let dst = fx.mirror_cur().join(archived.file_name().unwrap());
        assert_eq!(std::fs::read(dst).unwrap(), std::fs::read(archived).unwrap());
        assert_eq!(fx.mirror_names().len(), 1);
    }

    #[test]
    fn copy_uids_to_mirror_ignores_a_repeated_uid_in_the_request() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "first");

        let out = fx.copy(&[1, 1, 1]).unwrap();

        assert_eq!(out.copied, vec![1]);
        assert_eq!(out.verified, vec![1]);
    }

    #[test]
    fn copy_uids_to_mirror_refuses_a_backup_folder_that_is_not_there_and_does_not_create_it() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "first");
        let gone = fx.mirror.path().join("unplugged-drive");

        let err = copy_uids_to_mirror(fx.vault.path(), &gone, ACCT, MAIL, BOX, &[1]).unwrap_err();

        assert!(err.to_lowercase().contains("backup"), "{err}");
        assert!(!gone.exists(), "a missing drive must not be replaced by a folder on the wrong disk");
    }

    #[test]
    fn copy_uids_to_mirror_with_no_uids_touches_nothing() {
        let fx = CopyFx::new();
        let out = fx.copy(&[]).unwrap();
        assert_eq!(out, MirrorCopyOutcome::default());
        assert!(!fx.mirror_cur().exists());
    }

    #[test]
    fn copy_uids_to_mirror_listed_reads_the_drive_folder_once_across_calls() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "first");
        fx.vault_msg(2, "b@x", "second");
        fx.vault_msg(3, "c@x", "third");
        let mut listing = MirrorListing::new();

        let one = copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing).unwrap();
        let two = copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[2, 3], &mut listing).unwrap();

        assert_eq!(one.copied, vec![1]);
        assert_eq!(two.copied, vec![2, 3]);
        assert_eq!(listing.loads(), 1, "the caller's listing is reused, not re-read per batch");
        assert!(listing.contains(1) && listing.contains(2) && listing.contains(3), "copies land in the listing");
        assert_eq!(fx.mirror_names().len(), 3);
    }

    #[test]
    fn mirror_exclusion_native_writer_invalidates_a_cached_listing() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "first@test", "first");
        fx.vault_msg(2, "mine@test", "mine");
        let mut listing = MirrorListing::new();
        copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing).unwrap();
        write_direct_mirror(Some(fx.mirror.path().to_str().unwrap()), &fx.mirror_cur(), "2.eml", &mail_bytes("other@test", "replacement")).unwrap();
        let out = copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[2], &mut listing).unwrap();
        assert_eq!(out.mismatched, vec![2]);
        assert!(out.copied.is_empty());
        assert_eq!(listing.loads(), 2);
        assert_eq!(std::fs::read(fx.mirror_cur().join("2.eml")).unwrap(), mail_bytes("other@test", "replacement"));
    }

    #[test]
    fn a_listing_for_another_folder_is_read_again() {
        let fx = CopyFx::new();
        fx.vault_msg(1, "a@x", "first");
        let mut listing = MirrorListing::new();
        copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing).unwrap();

        // Another folder of the same account on the same drive.
        let other_cur = crate::vault_files::cur_path(fx.vault.path(), ACCT, "Sent");
        std::fs::create_dir_all(&other_cur).unwrap();
        std::fs::write(other_cur.join(crate::vault_files::build_maildir_filename(1, &["archived".to_string()])), mail_bytes("s@x", "sent")).unwrap();
        let out = copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, "Sent", &[1], &mut listing).unwrap();

        assert_eq!(out.copied, vec![1]);
        assert_eq!(listing.loads(), 2);
        assert!(!listing.contains(99));
    }

    /// A caller that already holds the vault folder's listing (the Archive &
    /// delete job) passes it: no batch lists the vault folder again, and only
    /// what that listing names is a source.
    #[test]
    fn copy_uids_to_mirror_from_takes_the_callers_vault_listing() {
        let fx = CopyFx::new();
        let one = fx.vault_msg(1, "a@x", "first");
        fx.vault_msg(2, "b@x", "second");
        let sources: std::collections::HashMap<u32, PathBuf> = std::collections::HashMap::from([(1, one)]);
        let mut listing = MirrorListing::new();

        let out = copy_uids_to_mirror_from(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1, 2], &mut listing, &sources)
            .unwrap();

        assert_eq!(out.copied, vec![1]);
        assert_eq!(out.missing, vec![2], "uid 2 is not in the caller's listing, so the vault folder was not read for it");
        assert_eq!(fx.mirror_names().len(), 1);
    }

    #[test]
    fn a_listed_vault_path_renamed_since_is_resolved_by_uid() {
        let fx = CopyFx::new();
        let stale = fx.vault_msg(1, "a@x", "first");
        let renamed = fx.vault_file(1, &["archived", "flagged", "seen"], "a@x", "first");
        std::fs::remove_file(&stale).unwrap();
        let sources: std::collections::HashMap<u32, PathBuf> = std::collections::HashMap::from([(1, stale)]);
        let mut listing = MirrorListing::new();

        let out = copy_uids_to_mirror_from(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing, &sources)
            .unwrap();

        assert_eq!(out.copied, vec![1]);
        assert_eq!(fx.mirror_names(), vec![renamed.file_name().unwrap().to_string_lossy().to_string()]);
    }

    #[test]
    fn a_sync_the_filesystem_does_not_support_is_not_a_failed_copy() {
        assert!(sync_unsupported(&std::io::Error::from(std::io::ErrorKind::Unsupported)));
        assert!(sync_unsupported(&std::io::Error::from(std::io::ErrorKind::InvalidInput)));
        assert!(sync_unsupported(&std::io::Error::from_raw_os_error(25)));
        assert!(!sync_unsupported(&std::io::Error::from_raw_os_error(5)), "EIO is a real failure");
    }

    /// The drive copy is what the server delete rests on: it is written to a
    /// temp dotfile, synced, renamed, and leaves nothing else behind.
    #[test]
    fn write_durable_lands_the_bytes_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let name = format!("7{}AS.eml", crate::maildir::INFO_PREFIX);
        let dst = dir.path().join(&name);
        write_durable(&dst, b"Message-ID: <d@x>\r\n\r\nbody").unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"Message-ID: <d@x>\r\n\r\nbody");
        let names: Vec<String> =
            std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![name]);
        // A folder that is not there fails, and leaves nothing either.
        assert!(write_durable(&dir.path().join("gone").join("x.eml"), b"x").is_err());
    }

    #[test]
    fn a_listed_mirror_file_that_has_since_gone_is_copied_again() {
        let fx = CopyFx::new();
        let src = fx.vault_msg(1, "a@x", "first");
        let mut listing = MirrorListing::new();
        copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing).unwrap();
        // A purge (or the person) removed the drive copy behind the listing's back.
        std::fs::remove_file(fx.mirror_cur().join(src.file_name().unwrap())).unwrap();

        let out = copy_uids_to_mirror_listed(fx.vault.path(), fx.mirror.path(), ACCT, MAIL, BOX, &[1], &mut listing).unwrap();

        assert_eq!(out.copied, vec![1], "a stale listing entry is not proof the drive holds the message");
        assert_eq!(out.verified, vec![1]);
        assert_eq!(listing.loads(), 1);
    }

    // ── Task 7b: a JMAP vault's mirror stays `.eml` ──

    #[test]
    fn mirror_stays_eml_in_jmap_vault() {
        let fx = CopyFx::new();
        crate::message_store::set_vault_format(fx.vault.path(), crate::message_store::Format::Jmap).unwrap();
        let archived = ["archived".to_string(), "seen".to_string()];
        crate::message_store::write(fx.vault.path(), ACCT, BOX, 1, &mail_bytes("a@x", "first body"), &archived).unwrap();
        crate::message_store::write(fx.vault.path(), ACCT, BOX, 2, &mail_bytes("b@x", "second body"), &["flagged".to_string()]).unwrap();
        assert!(!fx.vault_cur().exists(), "the vault holds records only");

        let out = fx.copy(&[1, 2]).unwrap();
        assert_eq!((out.copied.clone(), out.verified.clone()), (vec![1, 2], vec![1, 2]), "{out:?}");
        let names = fx.mirror_names();
        assert_eq!(names, vec![format!("1{}AS.eml", crate::maildir::INFO_PREFIX), format!("2{}F.eml", crate::maildir::INFO_PREFIX)]);
        assert_eq!(std::fs::read(fx.mirror_cur().join(&names[0])).unwrap(), mail_bytes("a@x", "first body"), "identical bytes");
        assert_eq!(std::fs::read(fx.mirror_cur().join(&names[1])).unwrap(), mail_bytes("b@x", "second body"));
        assert!(!names.iter().any(|n| n.ends_with(".json")));
        assert_eq!(fx.copy(&[1, 2]).unwrap().verified, vec![1, 2], "already there: verified, not copied");
    }

    /// The pre-sync in a JMAP vault: a record goes to the mirror as an `.eml`
    /// under its flags, a mirror-only file comes into the vault as a record.
    #[test]
    fn a_presync_in_a_jmap_vault_copies_records_out_as_eml_and_files_in_as_records() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, crate::message_store::Format::Jmap).unwrap();
        let (_app, reg) = test_registry(root);
        let cur = crate::vault_files::cur_path(root, "acct", "INBOX");
        let mirror = root.join("mirror").join("me@mock.test").join("INBOX").join("cur");
        std::fs::create_dir_all(&mirror).unwrap();
        write_vault_file(&mirror, 42, &[]);
        crate::vault_files::store(&reg, root, "acct", "INBOX", 7, b"Subject: seven\r\n\r\nbody", &["seen".to_string()], true).unwrap();

        let uids = vault_uids_after_presync_at(&reg, "acct", "INBOX", &cur, Some(&root.join("mirror")), Some(&mirror), &Steps::UNWATCHED).unwrap();
        assert_eq!(uids, HashSet::from([7, 42]));
        assert_eq!(std::fs::read(mirror.join(format!("7{}S.eml", crate::maildir::INFO_PREFIX))).unwrap(), b"Subject: seven\r\n\r\nbody");
        let restored = crate::message_store::find(root, "acct", "INBOX", 42).unwrap();
        assert_eq!(restored.name, "42.json", "restored as a record");
        assert!(restored.flags.contains(&"archived".to_string()));
        assert_eq!(reg.uid_sets(root, "acct", "INBOX"), Some((vec![7, 42], vec![42])));
        assert_eq!(scan_cur_uids(&cur).unwrap(), HashSet::from([7, 42]), "the status count holds records");
    }
}

#[cfg(test)]
mod backup_batch_drain_tests {
    use super::*;
    // Err and JoinError must both wait for an already-running blocking mirror
    // unit and preserve its successful folder accounting. Dropping JoinSet
    // aborts its async owner but cannot stop that blocking unit.
    async fn held_sibling(panic: bool) {
        let cancel = Arc::new(AtomicBool::new(false));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let mut tasks = tokio::task::JoinSet::new();
        tasks.spawn(async move {
            tokio::task::spawn_blocking(move || {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })
            .await
            .unwrap();
            Ok(7usize)
        });
        entered_rx.await.unwrap();
        tasks.spawn(async move {
            if panic {
                panic!("deliberate folder failure");
            }
            Err("folder failed".to_string())
        });
        let held = cancel.clone();
        let join = tokio::spawn(async move {
            let mut accounted = 0;
            let result = join_backup_batch(&mut tasks, &held, |n| accounted += n).await;
            (result, accounted)
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let premature = join.is_finished();
        release_tx.send(()).unwrap();
        let (result, accounted) = join.await.unwrap();
        assert!(
            !premature,
            "batch released admission before blocking sibling drained"
        );
        assert!(
            cancel.load(Ordering::SeqCst),
            "error did not cancel owned sibling work"
        );
        assert!(result.is_err());
        assert_eq!(accounted, 7, "successful sibling accounting was discarded");
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn backup_batch_error_waits_for_blocking_sibling() {
        held_sibling(false).await;
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn backup_batch_panic_waits_for_blocking_sibling() {
        held_sibling(true).await;
    }
}
