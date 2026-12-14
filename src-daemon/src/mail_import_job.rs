//! Import from Outlook (PST, OST, OLM) and Thunderbird profiles: the job.
//!
//! `start` checks the request, answers `{jobId}` at once and runs the import
//! on a `mail-import` OS thread of its own at background QoS, one job per
//! account. The source side is `mailvault_core::mail_import` (its PST reader
//! holds `Rc` values, so the whole read happens on that one thread); the
//! writing side is the mbox import's sink (`mbox::ImportSink`), so every
//! message lands under the same per-message lock, uid allocator, dedupe and
//! gate rules as an mbox import. Before each message the job waits for a
//! quiet UI (`search_index::yield_to_foreground`) and checks for a cancel;
//! what landed stays. There is no journal: a run again is safe, because
//! `local` mode skips what the folders already hold and `folders` mode makes
//! a new root.
//!
//! Modes:
//! - `local`: into the account's existing folders. A source folder's role
//!   picks the account folder of that special-use role; else a folder whose
//!   path, or failing that whose last segment, equals the source folder's
//!   (case-insensitive, modified UTF-7 decoded); else the fallback mailbox.
//!   No folder is ever made.
//! - `folders`: a nested tree of vault-only folders (`local_folder`), one
//!   root `<source name> <YYYY-MM-DD>` per run and the source tree under it,
//!   empty source folders included. A folder's key is its whole display
//!   path and its marker names its parent.
//!
//! Progress goes out as `mail-import-progress` at most twice a second; the
//! last event is inactive and carries the result.

use crate::handlers::common;
use crate::job_support::{background_qos, lock, ProgressThrottle};
use crate::mbox::{Dedupe, ImportSink, Put};
use crate::state::DaemonState;
use mailvault_core::local_folder;
use mailvault_core::mail_import::{self, ImportedMessage, Progress, SourceFolder};
use mailvault_core::search_index::text::vault_dir_name;
use mailvault_core::takeout::{FolderRef, Role};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::{info, warn};

pub(crate) const EVENT: &str = "mail-import-progress";
/// The account already has an import running.
pub const E_MAIL_IMPORT_RUNNING: &str = "E_MAIL_IMPORT_RUNNING";
/// No job of that id runs in this daemon.
pub const E_MAIL_IMPORT_NOT_FOUND: &str = "E_MAIL_IMPORT_NOT_FOUND";

/// At most two progress events a second.
const PROGRESS_EVERY: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Local,
    Folders,
}

impl Mode {
    pub(crate) fn parse(s: &str) -> Option<Mode> {
        match s {
            "local" => Some(Mode::Local),
            "folders" => Some(Mode::Folders),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Request {
    pub(crate) source_path: PathBuf,
    pub(crate) account_id: String,
    pub(crate) mode: Mode,
    /// `local` mode: the mailbox key of the folder that takes what no folder
    /// of the account matches. `None`: the account's Inbox.
    pub(crate) fallback: Option<String>,
    /// The source accounts to read (Thunderbird servers, OLM accounts);
    /// `None` reads them all.
    pub(crate) source_accounts: Option<Vec<String>>,
}

/// A running import: its cancel flag and its last progress payload.
pub(crate) struct Job {
    pub(crate) id: String,
    pub(crate) account_id: String,
    cancel: AtomicBool,
    view: Mutex<Value>,
    /// Cancels itself once this many messages are handled.
    #[cfg(test)]
    stop_after: Option<u64>,
}

impl Job {
    pub(crate) fn new(id: &str, account_id: &str) -> Self {
        Job {
            id: id.to_string(),
            account_id: account_id.to_string(),
            cancel: AtomicBool::new(false),
            view: Mutex::new(Value::Null),
            #[cfg(test)]
            stop_after: None,
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

/// The running job of each account, and the last finished one's final
/// payload, so the app learns an outcome it missed while away.
#[derive(Default)]
pub(crate) struct MailImports {
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    last: Mutex<HashMap<String, Value>>,
}

/// Takes the job out of the registry however its thread ends.
struct Registered(Arc<DaemonState>, Arc<Job>);

impl Drop for Registered {
    fn drop(&mut self) {
        let mut jobs = lock(&self.0.mail_imports.jobs);
        if jobs.get(&self.1.account_id).is_some_and(|j| Arc::ptr_eq(j, &self.1)) {
            jobs.remove(&self.1.account_id);
        }
    }
}

/// Starts an import and answers `{jobId}` at once. Refused before any job
/// starts: an account id that is not a plain one, a closed vault, a source
/// that cannot be read or is none of the known formats (its
/// `E_MAIL_IMPORT_*` code), an account that is being removed, and an account
/// that already has an import running (`E_MAIL_IMPORT_RUNNING: <jobId>`).
/// Blocking (a few small reads): call it on the blocking pool.
pub(crate) fn start(state: &Arc<DaemonState>, req: Request) -> Result<Value, String> {
    if !mailvault_core::vault_files::is_plain_account_id(&req.account_id) {
        return Err(format!("Invalid accountId: {:?}", req.account_id));
    }
    common::vault_root(state)?;
    mail_import::detect(&req.source_path)?;
    let original = state.account_lifecycle.capture(&req.account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let owner = state.account_lifecycle.try_operation(std::slice::from_ref(&original)).map_err(|_| "errors.keychainBusy".to_owned())?;
    let mut jobs = lock(&state.mail_imports.jobs);
    if let Some(running) = jobs.get(&req.account_id) {
        return Err(format!("{E_MAIL_IMPORT_RUNNING}: {}", running.id));
    }
    let job = Arc::new(Job::new(&uuid::Uuid::new_v4().to_string(), &req.account_id));
    *lock(&job.view) = view(&job, true, &Counts::default());
    let (st, worker) = (Arc::clone(state), Arc::clone(&job));
    std::thread::Builder::new()
        .name("mail-import".into())
        .spawn(move || {
            background_qos();
            let _owner = owner;
            let registered = Registered(Arc::clone(&st), Arc::clone(&worker));
            let last = run(&st, &req, &worker);
            lock(&st.mail_imports.last).insert(worker.account_id.clone(), last.clone());
            drop(registered);
            st.events.emit(EVENT, last);
        })
        .map_err(|e| format!("the import could not start: {e}"))?;
    let id = job.id.clone();
    jobs.insert(job.account_id.clone(), job);
    Ok(json!({"jobId": id}))
}

/// `{jobs: [...]}`: each account's running job (`active: true`), else its
/// last finished one this daemon ran (`active: false`, with `result`), as
/// the progress payloads; only `account`'s when given.
pub(crate) fn status(state: &DaemonState, account: Option<&str>) -> Value {
    let live: Vec<Arc<Job>> = lock(&state.mail_imports.jobs).values().cloned().collect();
    let mut jobs: Vec<Value> = live.iter().filter(|j| account.is_none_or(|a| j.account_id == a)).map(|j| lock(&j.view).clone()).collect();
    let last = lock(&state.mail_imports.last);
    let mut finished: Vec<(&String, &Value)> = last.iter().filter(|(a, _)| account.is_none_or(|x| x == a.as_str()) && !live.iter().any(|j| &j.account_id == *a)).collect();
    finished.sort_by(|a, b| a.0.cmp(b.0));
    jobs.extend(finished.into_iter().map(|(_, v)| v.clone()));
    json!({"jobs": jobs})
}

/// Asks a running job to stop at its next message. `E_MAIL_IMPORT_NOT_FOUND`
/// when no job of that id runs here.
pub(crate) fn cancel(state: &DaemonState, job_id: &str) -> Result<Value, String> {
    let jobs = lock(&state.mail_imports.jobs);
    let job = jobs.values().find(|j| j.id == job_id).ok_or_else(|| format!("{E_MAIL_IMPORT_NOT_FOUND}: {job_id}"))?;
    job.cancel.store(true, Ordering::SeqCst);
    Ok(json!({"jobId": job_id, "cancelled": true}))
}

// ── the run ─────────────────────────────────────────────────────────────────

/// What a run counted so far.
#[derive(Debug, Default, Clone)]
struct Counts {
    imported: u32,
    skipped: u32,
    /// Messages the vault could not take (the sink's, and a tree folder
    /// that could not be made). The source's own failures are in `source`.
    failed: u32,
    source: Progress,
    /// The scan's message count of the selected folders; `None` when any
    /// folder's count is unknown (mbox folders).
    total: Option<u64>,
}

/// The progress payload.
fn view(job: &Job, active: bool, c: &Counts) -> Value {
    json!({
        "jobId": job.id,
        "accountId": job.account_id,
        "active": active,
        "foldersDone": c.source.folders_done,
        "foldersTotal": c.source.folders_total,
        "completed": u64::from(c.imported) + u64::from(c.skipped) + u64::from(c.failed),
        "total": c.total,
        "skippedCount": c.skipped,
        "failedCount": u64::from(c.failed) + c.source.failed,
        "skippedNonMail": c.source.skipped_non_mail,
        "currentFolder": c.source.current_folder.join("/"),
    })
}

/// How a run ended.
#[derive(Default)]
struct Outcome {
    /// `folders` mode: the root's name and dir.
    root: Option<(String, String)>,
    folders: Vec<Value>,
    error: Option<String>,
}

/// Runs the import on the calling thread and answers the final payload:
/// the progress fields with `active: false`, then `result` (`imported`,
/// `skipped`, `failed`, `skippedNonMail`, `expunged`, `folders`, and
/// `rootFolder` in `folders` mode), `cancelled`, and `error` when the run
/// failed (an `E_MAIL_IMPORT_*` code, or the vault's).
pub(crate) fn run(state: &Arc<DaemonState>, req: &Request, job: &Job) -> Value {
    let mut counts = Counts::default();
    let outcome = run_inner(state, req, job, &mut counts);
    let mut last = view(job, false, &counts);
    let failed = u64::from(counts.failed) + counts.source.failed;
    last["result"] = json!({
        "imported": counts.imported,
        "skipped": counts.skipped,
        "failed": failed,
        "skippedNonMail": counts.source.skipped_non_mail,
        "expunged": counts.source.expunged,
        "folders": outcome.folders,
    });
    if let Some((name, dir)) = &outcome.root {
        last["result"]["rootFolder"] = json!({"name": name, "dir": dir});
    }
    last["cancelled"] = json!(job.cancelled());
    if let Some(e) = &outcome.error {
        last["error"] = json!(e);
    }
    info!(
        "[mail_import] {}: {} imported, {} already there, {} failed, {} not mail{}{}",
        job.account_id,
        counts.imported,
        counts.skipped,
        failed,
        counts.source.skipped_non_mail,
        if job.cancelled() { ", cancelled" } else { "" },
        outcome.error.as_deref().map(|e| format!(", error: {e}")).unwrap_or_default()
    );
    last
}

fn publish(state: &DaemonState, job: &Job, counts: &Counts) {
    let v = view(job, true, counts);
    *lock(&job.view) = v.clone();
    state.events.emit(EVENT, v);
}

fn run_inner(state: &Arc<DaemonState>, req: &Request, job: &Job, counts: &mut Counts) -> Outcome {
    let failed = |e: String| Outcome { error: Some(e), ..Outcome::default() };
    // Folder walk and counts first: the totals, and in `folders` mode the
    // whole tree, empty folders included (no message names those).
    let scan = match mail_import::scan(&req.source_path) {
        Ok(scan) => scan,
        Err(e) => return failed(e),
    };
    let selected: Vec<&SourceFolder> = scan.folders.iter().filter(|f| account_selected(req, f.account.as_deref())).collect();
    counts.total = selected.iter().try_fold(0u64, |sum, f| f.count.map(|n| sum + u64::from(n)));
    counts.source.folders_total = u32::try_from(selected.len()).unwrap_or(u32::MAX);
    publish(state, job, counts);

    let mut sink = match ImportSink::new(state, &req.account_id) {
        Ok(sink) => sink,
        Err(e) => return failed(e),
    };
    let mut routing = match req.mode {
        Mode::Local => match LocalRouting::new(state, req) {
            Ok(r) => Routing::Local(r),
            Err(e) => return failed(e),
        },
        Mode::Folders => match FolderTree::build(state, req, &scan, &selected) {
            Ok(tree) => Routing::Folders(tree),
            Err(e) => return failed(e),
        },
    };

    let mut throttle = ProgressThrottle::default();
    let mut tree_failed = 0u32;
    let mut stopped = false;
    let read = mail_import::for_each_message(&req.source_path, req.source_accounts.as_deref(), |msg: ImportedMessage, progress: &Progress| {
        counts.source = progress.clone();
        // Between messages: a cancel ends the run here, what landed stays.
        if job.cancelled() {
            return false;
        }
        crate::search_index::yield_to_foreground(&state.search_index);
        let target = match &mut routing {
            Routing::Local(r) => Ok(r.target(msg.role, &msg.folder)),
            Routing::Folders(tree) => tree.target(state, &msg),
        };
        let put = match target {
            Ok(t) => {
                let dedupe = if msg.converted { Dedupe::Header } else { Dedupe::Body };
                sink.put(&t.mailbox, &t.dir, &msg.raw, &message_flags(&msg), dedupe)
            }
            Err(e) => {
                warn!("[mail_import] a folder of the tree could not be made, its message counts as failed: {e}");
                tree_failed += 1;
                Put::Failed
            }
        };
        let (imported, skipped, sink_failed) = sink.counts();
        (counts.imported, counts.skipped, counts.failed) = (imported, skipped, sink_failed + tree_failed);
        #[cfg(test)]
        if job.stop_after.is_some_and(|n| u64::from(imported + skipped + sink_failed + tree_failed) >= n) {
            job.cancel.store(true, Ordering::SeqCst);
        }
        if throttle.should_emit(false, PROGRESS_EVERY, Instant::now()) {
            publish(state, job, counts);
        }
        if put == Put::Stop {
            stopped = true;
            return false;
        }
        true
    });
    let totals = sink.finish();
    let mut outcome = Outcome {
        root: match &routing {
            Routing::Folders(tree) => Some(tree.root.clone()),
            Routing::Local(_) => None,
        },
        folders: totals.folders.iter().map(|c| json!({"mailbox": c.mailbox, "imported": c.imported, "skipped": c.skipped})).collect(),
        error: None,
    };
    match read {
        Ok(summary) => {
            counts.source.skipped_non_mail = summary.skipped_non_mail;
            counts.source.expunged = summary.expunged;
            counts.source.failed = summary.failed;
            counts.source.folders_done = summary.folders;
            if stopped {
                outcome.error = totals.write_error;
            }
        }
        Err(e) => {
            // The source would not open after its scan did: an empty tree
            // goes with the error, as an mbox folder import's does.
            if counts.imported + counts.skipped == 0 {
                if let Routing::Folders(tree) = &routing {
                    tree.remove_empty(state);
                    outcome.root = None;
                }
            }
            outcome.error = Some(e);
        }
    }
    outcome
}

fn account_selected(req: &Request, account: Option<&str>) -> bool {
    match (&req.source_accounts, account) {
        (Some(ids), Some(a)) => ids.iter().any(|id| id == a),
        _ => true,
    }
}

/// `archived` always (an import is never disposable cache), plus the
/// source's read, starred and draft state.
fn message_flags(msg: &ImportedMessage) -> Vec<String> {
    let mut flags = vec!["archived".to_string()];
    for (on, flag) in [(msg.seen, "seen"), (msg.flagged, "flagged"), (msg.draft, "draft")] {
        if on {
            flags.push(flag.to_string());
        }
    }
    flags
}

/// Where the messages of one source folder land.
#[derive(Debug, Clone)]
struct Target {
    mailbox: String,
    dir: String,
}

enum Routing {
    Local(LocalRouting),
    Folders(FolderTree),
}

// ── local mode ──────────────────────────────────────────────────────────────

/// The account's folders from its cached listing, and the fallback.
struct LocalRouting {
    folders: Vec<FolderRef>,
    fallback: Target,
    /// Source folder (role, path) -> its target, worked out once per folder.
    known: HashMap<(Option<u8>, Vec<String>), Target>,
}

impl LocalRouting {
    fn new(state: &Arc<DaemonState>, req: &Request) -> Result<Self, String> {
        // A list that cannot be read is an error, never "none": everything
        // would go to the fallback.
        let listing = crate::handlers::cache::load_mailbox_listing(state, &req.account_id)?;
        let folders = listing.map(|l| mailvault_core::takeout::folder_refs_from_listing(&l)).unwrap_or_default();
        let fallback = req.fallback.clone().filter(|f| !f.is_empty()).unwrap_or_else(|| {
            folders.iter().find(|f| f.role == Role::Inbox).map_or_else(|| "INBOX".to_string(), |f| f.path.clone())
        });
        let fallback = match folders.iter().find(|f| f.path == fallback) {
            Some(f) => Target { mailbox: f.path.clone(), dir: f.dir.clone() },
            None => Target { dir: vault_dir_name(&fallback), mailbox: fallback },
        };
        Ok(LocalRouting { folders, fallback, known: HashMap::new() })
    }

    fn target(&mut self, role: Option<Role>, path: &[String]) -> Target {
        let (folders, fallback) = (&self.folders, &self.fallback);
        self.known
            .entry((role.map(|r| r as u8), path.to_vec()))
            .or_insert_with(|| route_local(folders, role, path).map_or_else(|| fallback.clone(), |f| Target { mailbox: f.path.clone(), dir: f.dir.clone() }))
            .clone()
    }
}

/// A folder's path as the source spells it: modified UTF-7 decoded, the
/// server's delimiter read as `/`, lowercased.
fn folder_key(f: &FolderRef) -> String {
    let decoded = if f.path.contains('&') { mailvault_core::imap::utf7_decode(&f.path).unwrap_or_else(|| f.path.clone()) } else { f.path.clone() };
    let path = if f.delim == '/' { decoded } else { decoded.replace(f.delim, "/") };
    path.to_lowercase()
}

/// The account folder a source folder's messages go to in `local` mode:
/// the folder of its special-use role, else the folder whose whole path is
/// the source folder's, else the first whose last segment is its last
/// segment (case-insensitive, modified UTF-7 decoded). `None`: the fallback.
pub(crate) fn route_local<'a>(folders: &'a [FolderRef], role: Option<Role>, path: &[String]) -> Option<&'a FolderRef> {
    if let Some(role) = role.filter(|r| *r != Role::Other) {
        if let Some(f) = folders.iter().find(|f| f.role == role) {
            return Some(f);
        }
    }
    let want = path.join("/").to_lowercase();
    let leaf = path.last()?.to_lowercase();
    if want.is_empty() {
        return None;
    }
    let keys: Vec<String> = folders.iter().map(folder_key).collect();
    if let Some(i) = keys.iter().position(|k| *k == want) {
        return Some(&folders[i]);
    }
    keys.iter().position(|k| k.rsplit('/').next() == Some(leaf.as_str())).map(|i| &folders[i])
}

// ── folders mode ────────────────────────────────────────────────────────────

/// A source folder name as one segment of a key: a `/` inside it would read
/// as a level, so it becomes `-`; an empty name becomes `Folder`.
pub(crate) fn folder_segment(name: &str) -> String {
    let segment = name.trim().replace('/', "-");
    if segment.is_empty() {
        "Folder".to_string()
    } else {
        segment
    }
}

/// The vault-only tree of a `folders` run: the root, and each source folder
/// (per source account) mapped to its folder.
struct FolderTree {
    account_id: String,
    root: (String, String),
    source: String,
    /// The account level of each source account, when more than one is read.
    account_levels: HashMap<String, String>,
    /// (source account, source path) -> target. The root is the empty path
    /// of no account.
    made: HashMap<(Option<String>, Vec<String>), Target>,
    /// Every folder made, in the order made (parents first).
    order: Vec<String>,
}

impl FolderTree {
    /// Claims the root and makes every selected source folder, parents first.
    fn build(state: &Arc<DaemonState>, req: &Request, scan: &mail_import::Scan, folders: &[&SourceFolder]) -> Result<Self, String> {
        let source = req.source_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let base = if req.source_path.is_dir() {
            source.clone()
        } else {
            req.source_path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| source.clone())
        };
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        let root_name = format!("{} {today}", folder_segment(&base));
        let (marker, dir) = claim(state, &req.account_id, &root_name, &source, None)?;
        let accounts: Vec<&mail_import::SourceAccount> = scan.accounts.iter().filter(|a| account_selected(req, Some(&a.id))).collect();
        let account_levels = if accounts.len() > 1 { accounts.iter().map(|a| (a.id.clone(), folder_segment(&a.label))).collect() } else { HashMap::new() };
        let mut tree = FolderTree {
            account_id: req.account_id.clone(),
            root: (marker.name, dir.clone()),
            source,
            account_levels,
            made: HashMap::new(),
            order: vec![dir.clone()],
        };
        for f in folders {
            tree.ensure(state, f.account.as_deref(), &f.path)?;
        }
        Ok(tree)
    }

    /// The folder of `account`'s source folder `path`, made with any missing
    /// parent. A key whose directory is taken (two names that sanitize the
    /// same) gets ` 2`, and its children sit under that key.
    fn ensure(&mut self, state: &Arc<DaemonState>, account: Option<&str>, path: &[String]) -> Result<Target, String> {
        let level = account.and_then(|a| self.account_levels.get(a).cloned());
        let account_key = level.as_ref().and(account.map(str::to_string));
        if let Some(t) = self.made.get(&(account_key.clone(), path.to_vec())) {
            return Ok(t.clone());
        }
        let parent = match (path.split_last(), &level) {
            (Some((_, above)), _) if !above.is_empty() => self.ensure(state, account, above)?,
            // A top-level folder sits under its account's level, or the root.
            (Some(_), Some(level)) => {
                let key = (account_key.clone(), Vec::new());
                match self.made.get(&key) {
                    Some(t) => t.clone(),
                    None => {
                        let root = self.root.0.clone();
                        let t = self.make(state, &root, level)?;
                        self.made.insert(key, t.clone());
                        t
                    }
                }
            }
            (Some(_), None) => self.root_target(),
            (None, _) => return Ok(self.root_target()),
        };
        let name = path.last().map(|n| folder_segment(n)).unwrap_or_default();
        let t = self.make(state, &parent.mailbox, &name)?;
        self.made.insert((account_key, path.to_vec()), t.clone());
        Ok(t)
    }

    fn root_target(&self) -> Target {
        Target { mailbox: self.root.0.clone(), dir: self.root.1.clone() }
    }

    fn make(&mut self, state: &Arc<DaemonState>, parent: &str, name: &str) -> Result<Target, String> {
        let (marker, dir) = claim(state, &self.account_id, &format!("{parent}/{name}"), &self.source, Some(parent))?;
        self.order.push(dir.clone());
        Ok(Target { mailbox: marker.name, dir })
    }

    fn target(&mut self, state: &Arc<DaemonState>, msg: &ImportedMessage) -> Result<Target, String> {
        self.ensure(state, msg.account.as_deref(), &msg.folder)
    }

    /// Removes every folder of the tree that holds no mail, children first.
    fn remove_empty(&self, state: &Arc<DaemonState>) {
        let safe = common::sanitize_mailbox_name(&self.account_id);
        for dir in self.order.iter().rev() {
            let removed = common::with_mailbox_write(state, &safe, dir, |root| {
                local_folder::remove_if_no_mail(&mailvault_core::vault_files::account_dir(&root.join("Maildir"), &safe).join(dir))
            });
            if !matches!(removed, Ok(true)) {
                warn!("[mail_import] the empty folder {dir} of a failed import stays: {removed:?}");
            }
        }
    }
}

/// Claims a vault-only folder under the vault gate: one directory and one
/// small file.
fn claim(state: &Arc<DaemonState>, account_id: &str, name: &str, source: &str, parent: Option<&str>) -> Result<(local_folder::Marker, String), String> {
    let safe = common::sanitize_mailbox_name(account_id);
    common::with_vault_write(state, |root| {
        let account_dir = mailvault_core::vault_files::account_dir(&root.join("Maildir"), &safe);
        local_folder::claim_folder(&account_dir, name, source, mailvault_core::clock::now_ms_u64(), parent).map_err(|e| format!("Failed to create the import folder: {e}"))
    })
}

// ── scan and discover ───────────────────────────────────────────────────────

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Inbox => "inbox",
        Role::Sent => "sent",
        Role::Drafts => "drafts",
        Role::Spam => "spam",
        Role::Trash => "trash",
        Role::AllMail => "allMail",
        Role::Archive => "archive",
        Role::Other => "other",
    }
}

/// `mail_import_scan`: `{kind, accounts: [{id, label}], folders: [{path:
/// [..], role, count, account}], total}`. A folder walk with counts, no
/// message bodies. Blocking, and the PST reader is not `Send`: run it whole
/// on one blocking-pool thread.
pub(crate) fn scan(path: &Path) -> Result<Value, String> {
    let scan = mail_import::scan(path)?;
    Ok(json!({
        "kind": scan.kind.as_str(),
        "accounts": scan.accounts.iter().map(|a| json!({"id": a.id, "label": a.label})).collect::<Vec<_>>(),
        "folders": scan.folders.iter().map(|f| json!({"path": f.path, "role": f.role.map(role_name), "count": f.count, "account": f.account})).collect::<Vec<_>>(),
        "total": scan.total,
    }))
}

/// `mail_import_discover`: the Outlook data files and Thunderbird profiles
/// found in their usual places (`candidates: [{path, kind, label}]`), and
/// the places themselves that exist (`thunderbirdRoots`, `outlookDirs`) as
/// picker start folders. Paths only: on the sandboxed Mac build the daemon
/// cannot read them until the user picks them.
pub(crate) fn discover() -> Value {
    use mailvault_core::mail_import::discover as d;
    let base = d::discover_base_from_env();
    let existing = |dirs: Vec<PathBuf>| dirs.into_iter().filter(|p| p.is_dir()).map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>();
    json!({
        "candidates": d::discover(&base).into_iter().map(|c| json!({"path": c.path.to_string_lossy(), "kind": c.kind.as_str(), "label": c.label})).collect::<Vec<_>>(),
        "thunderbirdRoots": existing(d::thunderbird_roots(&base)),
        "outlookDirs": existing(d::outlook_dirs(&base)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job_support::lock;
    use mailvault_core::local_folder;
    use mailvault_core::maildir::{info_flags, IMPORT_UID_BASE};
    use mailvault_core::search_index::text::vault_dir_name;
    use std::time::{Duration, Instant};

    const ACCT: &str = "acct1";

    fn state() -> (tempfile::TempDir, tempfile::TempDir, Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
        s.seed_accounts_for_test(&[ACCT]);
        (vault, app, s)
    }

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../src-core/tests/fixtures/mail_import").join(name)
    }

    fn account_dir(root: &Path) -> PathBuf {
        mailvault_core::vault_files::account_dir(&root.join("Maildir"), ACCT)
    }

    /// `(file name)` of every message in the vault dir `dir`, sorted.
    fn files(root: &Path, dir: &str) -> Vec<String> {
        let mut out: Vec<String> = std::fs::read_dir(account_dir(root).join(dir).join("cur"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| mailvault_core::maildir::vault_filename_uid(n).is_some())
            .collect();
        out.sort();
        out
    }

    fn subjects(root: &Path, dir: &str) -> Vec<String> {
        let mut out: Vec<String> = files(root, dir)
            .iter()
            .map(|f| {
                let raw = std::fs::read(account_dir(root).join(dir).join("cur").join(f)).unwrap();
                mailvault_core::import_rehome::head_of(&raw).subject
            })
            .collect();
        out.sort();
        out
    }

    fn write(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn tb_msg(status: &str, subject: &str) -> String {
        format!("From - Mon Jan  1 00:00:00 2024\r\nX-Mozilla-Status: {status}\r\nFrom: a@example.test\r\nSubject: {subject}\r\nMessage-ID: <{subject}@example.test>\r\nDate: Mon, 1 Jan 2024 00:00:00 +0000\r\n\r\nbody of {subject}\r\n\r\n")
    }

    /// A Thunderbird profile: Local Folders (Inbox with a read and a starred
    /// message and an expunged one, an empty Trash, Archives holding only the
    /// subfolder 2025) and an IMAP account (INBOX, a maildir Sent).
    fn profile(dir: &Path) -> PathBuf {
        let root = dir.join("x1y2.default-release");
        write(
            &root.join("prefs.js"),
            concat!(
                "user_pref(\"mail.server.server1.directory-rel\", \"[ProfD]Mail/Local Folders\");\n",
                "user_pref(\"mail.server.server1.hostname\", \"Local Folders\");\n",
                "user_pref(\"mail.server.server1.name\", \"Local Folders\");\n",
                "user_pref(\"mail.server.server2.directory-rel\", \"[ProfD]ImapMail/imap.example.test\");\n",
                "user_pref(\"mail.server.server2.hostname\", \"imap.example.test\");\n",
                "user_pref(\"mail.server.server2.name\", \"Work Mail\");\n",
            )
            .as_bytes(),
        );
        let local = root.join("Mail/Local Folders");
        write(&local.join("Inbox"), format!("{}{}{}", tb_msg("0001", "seen"), tb_msg("0005", "flagged"), tb_msg("0009", "expunged")).as_bytes());
        write(&local.join("Inbox.msf"), b"// mork");
        write(&local.join("Trash"), b"");
        write(&local.join("Trash.msf"), b"// mork");
        write(&local.join("Archives"), b"");
        write(&local.join("Archives.msf"), b"// mork");
        write(&local.join("Archives.sbd/2025"), tb_msg("0000", "archived").as_bytes());
        write(&local.join("Archives.sbd/2025.msf"), b"// mork");
        let imap = root.join("ImapMail/imap.example.test");
        write(&imap.join("INBOX"), tb_msg("0000", "work").as_bytes());
        write(&imap.join("INBOX.msf"), b"// mork");
        write(&imap.join("Sent/cur/1700000000.M1P1.host"), b"X-Mozilla-Status: 0001\r\nMessage-ID: <sent@example.test>\r\nSubject: sent one\r\nDate: Mon, 1 Jan 2024 00:00:00 +0000\r\n\r\nhi\r\n");
        write(&imap.join("Sent.msf"), b"// mork");
        root
    }

    fn save_listing(s: &Arc<DaemonState>, listing: &Value) {
        crate::custody::with_conn(s, |c| mailvault_core::custody::cache::save_mailboxes(c, ACCT, &listing.to_string())).unwrap();
    }

    fn mb(path: &str, su: Option<&str>) -> Value {
        json!({"name": path, "path": path, "specialUse": su, "flags": [], "delimiter": "/", "noselect": false, "children": []})
    }

    fn req(path: PathBuf, mode: Mode, accounts: Option<&[&str]>) -> Request {
        Request {
            source_path: path,
            account_id: ACCT.into(),
            mode,
            fallback: Some("Imported".into()),
            source_accounts: accounts.map(|a| a.iter().map(|s| s.to_string()).collect()),
        }
    }

    fn run_now(s: &Arc<DaemonState>, r: &Request) -> Value {
        run(s, r, &Job::new("job-1", ACCT))
    }

    fn today() -> String {
        chrono::Local::now().format("%Y-%m-%d").to_string()
    }

    /// The messages a converted source yields, read the way the job reads them.
    fn converted(path: &Path) -> Vec<mailvault_core::mail_import::ImportedMessage> {
        let mut out = Vec::new();
        mailvault_core::mail_import::for_each_message(path, None, |m, _| {
            out.push(m);
            true
        })
        .unwrap();
        out
    }

    fn header(raw: &[u8], name: &str) -> String {
        let (headers, _) = mailparse::parse_headers(raw).unwrap();
        headers.iter().find(|h| h.get_key().eq_ignore_ascii_case(name)).map(|h| h.get_value_raw().to_vec()).map(|v| String::from_utf8_lossy(&v).into_owned()).unwrap()
    }

    // ── local mode ──────────────────────────────────────────────────────────

    /// A source folder's role picks the account folder of that role; without
    /// one, a folder whose path equals the source path; else the fallback.
    /// Every message carries `A` and its own read and starred state; the
    /// expunged one is not imported, and no folder is made.
    #[test]
    fn local_mode_routes_by_role_then_path_then_fallback() {
        let (v, _a, s) = state();
        save_listing(&s, &json!({"mailboxes": [mb("INBOX", Some("\\Inbox")), mb("Sent Items", Some("\\Sent")), mb("archives/2025", None), mb("Imported", None)]}));
        let src = tempfile::tempdir().unwrap();
        let prof = profile(src.path());
        let r = run_now(&s, &req(prof, Mode::Local, None));
        assert_eq!(r["active"], json!(false), "{r}");
        assert_eq!(r["result"]["imported"], json!(5), "{r}");
        assert_eq!(r["result"]["expunged"], json!(1), "{r}");
        assert_eq!(subjects(v.path(), "INBOX"), vec!["flagged", "seen", "work"]);
        assert_eq!(subjects(v.path(), "Sent_Items"), vec!["sent one"]);
        assert_eq!(subjects(v.path(), "archives_2025"), vec!["archived"], "matched by path, case-insensitively");
        let inbox = files(v.path(), "INBOX");
        let mut flags: Vec<&str> = inbox.iter().filter_map(|f| info_flags(f)).collect();
        flags.sort();
        assert_eq!(flags, vec!["A.eml", "AFS.eml", "AS.eml"]);
        let made: Vec<String> = std::fs::read_dir(account_dir(v.path())).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert!(!made.iter().any(|d| d == "Trash" || d == "Archives"), "no folder is made: {made:?}");
        let mut counts: Vec<(String, u64)> = r["result"]["folders"].as_array().unwrap().iter().map(|f| (f["mailbox"].as_str().unwrap().to_string(), f["imported"].as_u64().unwrap())).collect();
        counts.sort();
        assert_eq!(counts, vec![("INBOX".into(), 3), ("Sent Items".into(), 1), ("archives/2025".into(), 1)]);
    }

    #[test]
    fn route_local_matches_role_then_path_then_leaf_through_modified_utf7() {
        let listing = json!({"mailboxes": [
            mb("INBOX", Some("\\Inbox")),
            mb("Gel&APY-schte", Some("\\Trash")),
            mb("Projekte/K&APY-ln", None),
            mb("Rechnungen", None),
            mb("Other/Rechnungen", None),
        ]});
        let folders = mailvault_core::takeout::folder_refs_from_listing(&listing.to_string());
        let p = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let pick = |role, path: &[&str]| route_local(&folders, role, &p(path)).map(|f| f.path.clone());
        assert_eq!(pick(Some(Role::Trash), &["Deleted Items"]), Some("Gel&APY-schte".into()), "role first");
        assert_eq!(pick(Some(Role::Inbox), &["Posteingang"]), Some("INBOX".into()));
        assert_eq!(pick(None, &["projekte", "KÖLN"]), Some("Projekte/K&APY-ln".into()), "path, decoded, any case");
        assert_eq!(pick(None, &["Old", "rechnungen"]), Some("Rechnungen".into()), "leaf: the first folder named so");
        assert_eq!(pick(None, &["Other", "Rechnungen"]), Some("Other/Rechnungen".into()), "a whole-path match beats a leaf match");
        assert_eq!(pick(Some(Role::Sent), &["Sent Items"]), None, "no folder of the role, none of the name: the fallback");
        assert_eq!(pick(Some(Role::Other), &["Nowhere"]), None);
    }

    /// PST messages are rebuilt, and rebuilt the same way each time: a second
    /// run lands nothing. Every Workshop item is unsent, so a draft.
    #[test]
    fn a_second_local_run_of_a_pst_skips_every_message() {
        let (v, _a, s) = state();
        let r = req(fixture("workshop.pst"), Mode::Local, None);
        let first = run_now(&s, &r);
        assert_eq!((first["result"]["imported"].clone(), first["result"]["skipped"].clone()), (json!(8), json!(0)), "{first}");
        assert_eq!(first["result"]["skippedNonMail"], json!(3));
        let names = files(v.path(), "Imported");
        assert_eq!(names.len(), 8);
        assert!(names.iter().all(|f| info_flags(f).is_some_and(|i| i.contains('A') && i.contains('D'))), "{names:?}");
        let again = run_now(&s, &r);
        assert_eq!((again["result"]["imported"].clone(), again["result"]["skipped"].clone()), (json!(0), json!(8)), "{again}");
        assert_eq!(files(v.path(), "Imported").len(), 8);
    }

    /// A rebuilt message never equals the vault's own copy byte for byte: the
    /// copy with the same Message-ID, Subject and Date is the same message.
    #[test]
    fn a_converted_message_whose_vault_copy_has_its_id_subject_and_date_is_skipped() {
        let (v, _a, s) = state();
        let first = &converted(&fixture("workshop.pst"))[0];
        let copy = format!(
            "Message-ID: {}\r\nSubject: {}\r\nDate: {}\r\nFrom: someone@example.test\r\n\r\nThe server's own bytes, nothing like the rebuilt ones.\r\n",
            header(&first.raw, "Message-ID"),
            header(&first.raw, "Subject"),
            header(&first.raw, "Date")
        );
        let cur = mailvault_core::vault_files::cur_path(v.path(), ACCT, "Imported");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(mailvault_core::vault_files::build_maildir_filename(42, &["seen".to_string()])), copy).unwrap();
        let r = run_now(&s, &req(fixture("workshop.pst"), Mode::Local, None));
        assert_eq!((r["result"]["imported"].clone(), r["result"]["skipped"].clone()), (json!(7), json!(1)), "{r}");
    }

    /// The header cache decides too, even when the folder holds another
    /// vault file under the same Message-ID (a different message).
    #[test]
    fn a_converted_message_the_header_cache_lists_is_skipped() {
        let (v, _a, s) = state();
        let first = &converted(&fixture("workshop.pst"))[0];
        let id = header(&first.raw, "Message-ID");
        let other = format!("Message-ID: {id}\r\nSubject: another message\r\n\r\nother\r\n");
        let cur = mailvault_core::vault_files::cur_path(v.path(), ACCT, "Imported");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(mailvault_core::vault_files::build_maildir_filename(41, &["seen".to_string()])), other).unwrap();
        let head = mailvault_core::import_rehome::head_of(&first.raw);
        let headers = json!({"uidValidity": 1, "totalEmails": 1, "emails": [{"uid": 7, "messageId": id, "subject": head.subject, "messageDate": header(&first.raw, "Date")}]});
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, ACCT, "Imported", &headers.to_string())).unwrap();
        let r = run_now(&s, &req(fixture("workshop.pst"), Mode::Local, None));
        assert_eq!((r["result"]["imported"].clone(), r["result"]["skipped"].clone()), (json!(7), json!(1)), "{r}");
    }

    // ── folders mode ────────────────────────────────────────────────────────

    /// One root per import, the source tree under it, every folder marked
    /// with its parent, empty source folders included.
    #[test]
    fn folders_mode_builds_the_source_tree_under_a_new_root_empty_folders_included() {
        let (v, _a, s) = state();
        let src = tempfile::tempdir().unwrap();
        let prof = profile(src.path());
        let r = run_now(&s, &req(prof, Mode::Folders, Some(&["Mail/Local Folders"])));
        let root = format!("x1y2.default-release {}", today());
        assert_eq!(r["result"]["rootFolder"], json!({"name": root, "dir": vault_dir_name(&root)}), "{r}");
        assert_eq!(r["result"]["imported"], json!(3));
        let mut tree: Vec<(String, Option<String>)> =
            local_folder::list(&account_dir(v.path())).unwrap().into_iter().map(|(_, m)| (m.name, m.parent)).collect();
        tree.sort();
        let k = |p: &str| format!("{root}/{p}");
        assert_eq!(
            tree,
            vec![
                (root.clone(), None),
                (k("Archives"), Some(root.clone())),
                (k("Archives/2025"), Some(k("Archives"))),
                (k("Inbox"), Some(root.clone())),
                (k("Trash"), Some(root.clone())),
            ]
        );
        assert_eq!(subjects(v.path(), &vault_dir_name(&k("Inbox"))), vec!["flagged", "seen"]);
        assert_eq!(subjects(v.path(), &vault_dir_name(&k("Archives/2025"))), vec!["archived"]);
        assert!(files(v.path(), &vault_dir_name(&k("Inbox"))).iter().all(|f| mailvault_core::maildir::vault_filename_uid(f).is_some_and(|u| u >= IMPORT_UID_BASE)));
    }

    /// With more than one source account each gets a level of its own, so two
    /// Inboxes never merge.
    #[test]
    fn folders_mode_with_two_source_accounts_adds_an_account_level() {
        let (v, _a, s) = state();
        let src = tempfile::tempdir().unwrap();
        let prof = profile(src.path());
        let r = run_now(&s, &req(prof, Mode::Folders, None));
        let root = r["result"]["rootFolder"]["name"].as_str().expect("a root").to_string();
        let names: Vec<String> = local_folder::list(&account_dir(v.path())).unwrap().into_iter().map(|(_, m)| m.name).collect();
        for want in ["Local Folders", "Local Folders/Inbox", "Work Mail", "Work Mail/INBOX", "Work Mail/Sent"] {
            assert!(names.contains(&format!("{root}/{want}")), "{want} in {names:?}");
        }
        assert_eq!(subjects(v.path(), &vault_dir_name(&format!("{root}/Work Mail/INBOX"))), vec!["work"]);
    }

    /// Every run makes its own root, so the same source imports again in full.
    #[test]
    fn folders_mode_again_makes_a_second_root() {
        let (_v, _a, s) = state();
        let r = req(fixture("workshop.pst"), Mode::Folders, None);
        let first = run_now(&s, &r);
        let again = run_now(&s, &r);
        let root = format!("workshop {}", today());
        assert_eq!(first["result"]["rootFolder"]["name"], json!(root), "{first}");
        assert_eq!(again["result"]["rootFolder"]["name"], json!(format!("{root} 2")));
        assert_eq!(again["result"]["imported"], json!(8));
    }

    #[test]
    fn a_slash_inside_a_source_folder_name_becomes_a_dash() {
        assert_eq!(folder_segment("Q1/Q2 reports"), "Q1-Q2 reports");
        assert_eq!(folder_segment("  "), "Folder");
        assert_eq!(folder_segment("Inbox"), "Inbox");
    }

    // ── the job ─────────────────────────────────────────────────────────────

    /// A cancel acts between messages: what landed stays.
    #[test]
    fn cancel_stops_between_messages_and_keeps_what_landed() {
        let (v, _a, s) = state();
        let mut job = Job::new("job-c", ACCT);
        job.stop_after = Some(2);
        let r = run(&s, &req(fixture("workshop.pst"), Mode::Local, None), &job);
        assert_eq!(r["cancelled"], json!(true), "{r}");
        assert_eq!(r["result"]["imported"], json!(2));
        assert_eq!(files(v.path(), "Imported").len(), 2);
    }

    fn final_event(rx: &mut tokio::sync::broadcast::Receiver<Arc<str>>, job_id: &str) -> (Vec<Value>, Value) {
        let until = Instant::now() + Duration::from_secs(60);
        let mut seen = Vec::new();
        while Instant::now() < until {
            match rx.try_recv() {
                Ok(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    if v["params"]["name"] == json!(EVENT) && v["params"]["payload"]["jobId"] == json!(job_id) {
                        let p = v["params"]["payload"].clone();
                        if p["active"] == json!(false) {
                            return (seen, p);
                        }
                        seen.push(p);
                    }
                }
                Err(_) => std::thread::sleep(Duration::from_millis(20)),
            }
        }
        panic!("no final event for {job_id}");
    }

    /// `start` answers with the job id at once; the work runs on its own
    /// thread and ends with one inactive event carrying the result, which
    /// `status` keeps.
    #[test]
    fn start_answers_at_once_and_the_last_event_carries_the_result() {
        let (_v, _a, s) = state();
        let mut rx = s.events.subscribe();
        let started = start(&s, req(fixture("workshop.pst"), Mode::Local, None)).expect("started");
        let job_id = started["jobId"].as_str().expect("a job id").to_string();
        let (active, last) = final_event(&mut rx, &job_id);
        let first = active.first().expect("an active event first");
        for key in ["jobId", "accountId", "foldersDone", "foldersTotal", "completed", "total", "skippedCount", "failedCount", "skippedNonMail", "currentFolder"] {
            assert!(first.get(key).is_some(), "{key} in {first}");
        }
        assert_eq!(first["total"], json!(8));
        assert_eq!(last["accountId"], json!(ACCT));
        assert_eq!(last["result"]["imported"], json!(8), "{last}");
        let until = Instant::now() + Duration::from_secs(10);
        while lock(&s.mail_imports.jobs).contains_key(ACCT) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        let st = status(&s, Some(ACCT));
        assert_eq!(st["jobs"][0]["jobId"], json!(job_id), "{st}");
        assert_eq!(st["jobs"][0]["active"], json!(false));
    }

    #[test]
    fn a_second_start_on_a_busy_account_is_refused() {
        let (_v, _a, s) = state();
        lock(&s.mail_imports.jobs).insert(ACCT.into(), Arc::new(Job::new("busy-1", ACCT)));
        let err = start(&s, req(fixture("workshop.pst"), Mode::Local, None)).unwrap_err();
        assert_eq!(err, format!("{E_MAIL_IMPORT_RUNNING}: busy-1"));
    }

    #[test]
    fn a_source_that_is_no_known_format_is_refused_before_a_job_starts() {
        let (_v, _a, s) = state();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.pst");
        std::fs::write(&path, b"just some text").unwrap();
        let err = start(&s, req(path, Mode::Local, None)).unwrap_err();
        assert!(err.starts_with(mailvault_core::mail_import::E_MAIL_IMPORT_UNKNOWN_FORMAT), "{err}");
        assert!(lock(&s.mail_imports.jobs).is_empty());
    }

    #[test]
    fn cancelling_a_job_that_is_not_running_is_not_found() {
        let (_v, _a, s) = state();
        let err = cancel(&s, "nope-1").unwrap_err();
        assert!(err.starts_with(E_MAIL_IMPORT_NOT_FOUND), "{err}");
        lock(&s.mail_imports.jobs).insert(ACCT.into(), Arc::new(Job::new("run-1", ACCT)));
        assert_eq!(cancel(&s, "run-1").unwrap(), json!({"jobId": "run-1", "cancelled": true}));
    }

    #[test]
    fn scan_answers_with_kind_folders_and_counts() {
        let v = scan(&fixture("tika-various-body-types.pst")).expect("scanned");
        assert_eq!(v["kind"], json!("pst"));
        let folders = v["folders"].as_array().unwrap();
        let deleted = folders.iter().find(|f| f["path"].as_array().and_then(|p| p.last()) == Some(&json!("Deleted Items"))).expect("Deleted Items");
        assert_eq!(deleted["role"], json!("trash"));
        assert!(v["total"].is_u64(), "{v}");
        assert_eq!(v["accounts"], json!([]));
    }
}
