//! The custody store, daemon side (Task 2.9a). Same core (`db`, `entries`,
//! `import`) and the same open discipline as `src-tauri/src/custody.rs`
//! (busy_timeout 0, EXCLUSIVE + WAL, never deletes a file it cannot read).
//!
//! Two differences from that app version, both because this state lives
//! alongside the search index rather than behind an `AppHandle`:
//! - open/close/reopen go through `mailvault_core::search_index::slot`
//!   (`SwitchGuard`/`install_if_current`), the same close-vs-in-flight-open
//!   mechanism `crate::search_index` already uses, instead of a bare
//!   "drop the old connection" — a `close` racing an in-flight `open_into`
//!   (two RPC calls landing close together) can no longer install a
//!   connection opened on a root this custody store has already left.
//! - `status_json`/`emit` take the `EventBus` on `DaemonState` instead of
//!   `AppHandle::emit`.
//!
//! Opened once at daemon startup, before `server::run` binds the socket
//! (Task 2.9b), and again by `vault_reopen` after a vault switch. Nothing in
//! the app opens `custody.db` any more: the file is EXCLUSIVE, so a second
//! opener would only ever fail BUSY.
//!
//! The legacy JSON import is NOT part of that open any more
//! (`run_legacy_import`, 2026-09-20): it ran inside `open_into`, awaited
//! before the socket existed, and on a vault whose header sidecars are still
//! on disk it took 416 s — no mail, and "Helper Not Running" in settings, for
//! seven minutes. It now runs on its own thread once the socket is up, taking
//! the custody lock one mailbox at a time.

use crate::state::DaemonState;
use mailvault_core::custody::cache;
use mailvault_core::custody::{db, import, lock, Connection, SharedConn};
use mailvault_core::search_index::slot::{install_if_current, SwitchGuard};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tracing::{error, info, warn};

pub struct CustodyState {
    pub db: Arc<SharedConn>,
    pub root: Mutex<Option<PathBuf>>,
    /// Why the store is closed, when an open failed. Cleared by a successful open.
    pub error: Mutex<Option<String>>,
    switch: SwitchGuard,
    /// Task 3.6 Step 4: monotonic, bumped by `with_conn` only when a write
    /// actually changed a row (`Connection::total_changes()` delta before vs
    /// after the closure runs), never by a WAL checkpoint, which touches
    /// `custody.db-wal`'s mtime with no row changed. `insights.rs` captures
    /// this at inventory time instead of stamping `custody.db`/`-wal` as
    /// ordinary files, so a checkpoint-only touch no longer invalidates an
    /// open snapshot mid-page.
    ///
    /// Fix F2: also bumped by `open_into` on a successful open and by
    /// `close`. `import_legacy` and `migrate`'s meta insert write on the raw
    /// connection before it is installed behind `with_conn`, so those writes
    /// would otherwise be invisible to the counter; bumping on open/close
    /// covers them, plus custody.db being replaced wholesale on disk under
    /// the same vault root.
    pub gen: AtomicU64,
    startup_import: Mutex<StartupImport>,
}

#[derive(Default)]
struct StartupImport {
    pending: bool,
    running: bool,
}

impl Default for CustodyState {
    fn default() -> Self {
        Self {
            db: Arc::new(Mutex::new(None)),
            root: Mutex::new(None),
            error: Mutex::new(None),
            switch: SwitchGuard::default(),
            gen: AtomicU64::new(0),
            startup_import: Mutex::new(StartupImport::default()),
        }
    }
}

fn g<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
#[cfg(test)]
static P2_IMPORT_GATES: crate::test_gates::Gates<PathBuf> = crate::test_gates::Gates::new();
#[cfg(test)]
fn p2_import_panics() -> &'static Mutex<std::collections::BTreeSet<PathBuf>> {
    static PATHS: std::sync::OnceLock<Mutex<std::collections::BTreeSet<PathBuf>>> = std::sync::OnceLock::new();
    PATHS.get_or_init(Default::default)
}
#[cfg(test)]
fn p2_before_import(path: &std::path::Path) {
    if p2_import_panics().lock().unwrap().remove(path) {
        panic!("synthetic import thread panic after owner admission");
    }
    P2_IMPORT_GATES.pause(path);
}

/// Open the store for the current vault root. The legacy import is a
/// separate, backgrounded pass (`run_legacy_import`). Gated on `mail_dir_ok` only (never `state.app_dir`: an
/// ungated open there would create a second, divergent custody store —
/// inventory-custody-plumbing headline 4).
pub fn open_into(state: &DaemonState) -> Result<(), String> {
    let st = &state.custody;
    if !state.mail_dir_ok {
        *lock(&st.db) = None;
        *g(&st.root) = None;
        let why = "no vault root: the folder is not reachable".to_string();
        *g(&st.error) = Some(why.clone());
        emit(state);
        return Err(why);
    }
    let root = state.data_dir.clone();
    let gen = st.switch.current();
    *lock(&st.db) = None; // one connection per file: a stale one would make this open BUSY
    // Root BEFORE the open, as the app's own `open_into` did (2.9a review C1):
    // the banner and `connected-custody-corrupt` both name the file that would
    // not open, and a store that failed to open still has a path.
    *g(&st.root) = Some(root.clone());
    let outcome = match db::open(&root) {
        Ok(conn) => {
            if !install_if_current(&st.db, &st.switch, gen, conn) {
                // A close() started while this opened: the connection is
                // dropped, and `close` already cleared root/error.
                return Ok(());
            }
            // Fix F2: `migrate`'s meta insert (inside `db::open`) writes to
            // custody.db on the raw connection, before it is ever installed
            // behind `with_conn`, and does not bump the counter on its own.
            // A successful open bumps
            // it here instead, which also covers custody.db being replaced
            // wholesale on disk while the vault root stays the same: only a
            // fresh open can see that, and now it does.
            st.gen.fetch_add(1, Ordering::Relaxed);
            *g(&st.error) = None;
            Ok(())
        }
        Err(e) => {
            error!("custody store unavailable at {}: {e}", db::db_path(&root).display());
            *g(&st.error) = Some(e.to_string());
            Err(e.to_string())
        }
    };
    emit(state);
    outcome
}

/// The one-time move of legacy JSON records into the store, one custody lock
/// per unit. The scan is filesystem-only and runs before the first lock, then
/// each mailbox is imported under its own `with_conn` — the same
/// per-mailbox-batch rule `handlers::common::with_vault_write` documents, so
/// a `load_email_cache` landing mid-import waits for one mailbox, never for
/// the whole vault. Stops early when the store closes under it (a vault move).
pub fn run_legacy_import(state: &DaemonState) {
    let Ok(owner) = state.account_lifecycle.try_unscoped_operation() else { return };
    let _ = run_legacy_import_owned(state, owner);
}

fn run_legacy_import_owned(state: &DaemonState, _owner: crate::account_lifecycle::OperationPermit) -> bool {
    if !state.mail_dir_ok {
        return true;
    }
    // The authoritative document is read before the filesystem inventory.
    // Each named SQL unit keeps this operation's original epoch, even if a
    // later account document changes while the scan is in flight.
    let listing = match mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)) {
        Ok(listing) => listing,
        Err(e) => {
            warn!("custody import: account listing unavailable: {e:?}");
            return false;
        }
    };
    let stamps: std::collections::BTreeMap<String, crate::account_lifecycle::AccountStamp> =
        mailvault_core::accounts_doc::authoritative_ids(&listing.accounts)
            .into_iter()
            .filter_map(|id| state.account_lifecycle.capture(&id).ok().map(|stamp| (id, stamp)))
            .collect();
    let root = state.data_dir.clone();
    let units = import::legacy_units(&root);
    if units.is_empty() {
        return true;
    }
    let started = std::time::Instant::now();
    let stamp = import::stamp_now();
    let mut report = import::ImportReport::default();
    for unit in &units {
        let target = match unit {
            import::ImportUnit::Index { account, .. }
            | import::ImportUnit::MailboxList { account, .. }
            | import::ImportUnit::Headers { account, .. } => Some(account),
            import::ImportUnit::RetireCache { .. } => None,
        };
        let _target_owner = match target {
            Some(account) => {
                let Some(original) = stamps.get(account) else { continue };
                match state.account_lifecycle.try_commit(&[original.clone()]) {
                    Ok(owner) => Some(owner),
                    Err(_) => continue,
                }
            }
            None => None,
        };
        #[cfg(test)] p2_before_import(&state.app_dir);
        let mut one = import::ImportReport::default();
        if let Err(e) = with_conn(state, |c| {
            import::import_unit(c, &root, unit, stamp, &mut one);
            Ok(())
        }) {
            warn!("custody import: stopped after {:?} — {e}", started.elapsed());
            return false;
        }
        merge(&mut report, one);
    }
    for (path, why) in &report.errors {
        warn!("custody import: {} left in place: {why}", path.display());
    }
    if report.files > 0
        || report.renamed_caches > 0
        || report.imported_header_rows > 0
        || report.imported_mailbox_caches > 0
        || !report.errors.is_empty()
    {
        info!("custody import: {report:?} in {:?}", started.elapsed());
    }
    report.errors.is_empty()
}

fn merge(into: &mut import::ImportReport, from: import::ImportReport) {
    into.files += from.files;
    into.imported += from.imported;
    into.kept_existing += from.kept_existing;
    into.skipped_no_uid += from.skipped_no_uid;
    into.renamed_caches += from.renamed_caches;
    into.imported_header_rows += from.imported_header_rows;
    into.imported_mailbox_caches += from.imported_mailbox_caches;
    into.skipped_imported += from.skipped_imported;
    into.errors.extend(from.errors);
}

/// `run_legacy_import` on its own thread: the daemon must answer RPCs while
/// it runs. Named, like the search index worker, so a sample names it.
pub fn spawn_legacy_import(state: Arc<DaemonState>) {
    g(&state.custody.startup_import).pending = true;
    dispatch_pending_import(&state);
}

/// Called by startup and the successful bootstrap seam after its lease and
/// lifecycle mutex have both been released. An Unready/Closing refusal leaves
/// the request pending for an explicit later bootstrap or start event.
pub(crate) fn dispatch_pending_import(state: &Arc<DaemonState>) {
    let mut pending = g(&state.custody.startup_import);
    if !pending.pending || pending.running {
        return;
    }
    let Ok(owner) = state.account_lifecycle.try_unscoped_operation() else { return };
    pending.pending = false;
    pending.running = true;
    let thread_state = Arc::clone(state);
    match std::thread::Builder::new().name("custody-import".into()).spawn(move || {
        struct Finish<'a> {
            state: &'a DaemonState,
            completed: bool,
        }
        impl Drop for Finish<'_> {
            fn drop(&mut self) {
                let mut status = g(&self.state.custody.startup_import);
                status.running = false;
                if !self.completed { status.pending = true; }
            }
        }
        let mut finish = Finish { state: &thread_state, completed: false };
        finish.completed = run_legacy_import_owned(&thread_state, owner);
    }) {
        Ok(_) => {}
        Err(e) => {
            pending.running = false;
            pending.pending = true;
            warn!("custody import: thread did not start: {e}");
        }
    }
}

/// Before a vault operation: release the file. Drop = checkpoint, so the
/// `-wal` is gone and a copy of `custody.db` alone is complete.
pub fn close(state: &DaemonState) {
    let st = &state.custody;
    st.switch.begin_switch(&st.db);
    *g(&st.root) = None;
    *g(&st.error) = None; // closed is closed; a stale error belongs to a root no longer current
    st.gen.fetch_add(1, Ordering::Relaxed); // Fix F2: a closed store is a changed store too
}

/// After a vault operation, success or not: synchronous, unlike the search
/// index's `reopen`.
///
/// Returns the open failure (2.9a review I1) so `vault_reopen` can answer
/// `Err`: a custody store that will not reopen is otherwise permanent for the
/// daemon's life, and the app's own lifecycle error path — stop the daemon so
/// the channel respawns it against whatever root is current — never fires.
///
/// `handlers::search_index::vault_reopen` clears `vault_closed`
/// unconditionally once this call returns, `Err` included (task-2.9b review
/// M2): on the `Err` path the gate opens deliberately with custody still
/// closed, rather than leaving every route stuck on "the vault is being
/// moved" for callers that never learn of the failure. The app's own
/// lifecycle handler treats that same `Err` as fatal and stops the daemon
/// (`main.rs`'s `daemon_vault_lifecycle_call`), so the respawn — not this
/// gate — is what recovers a custody store that would not reopen.
pub fn reopen(state: &DaemonState) -> Result<(), String> {
    state.custody.switch.end_switch();
    open_into(state)
}

/// Identical shape to `src-tauri/src/custody.rs:82-86`.
pub fn status_json(state: &DaemonState) -> Value {
    let st = &state.custody;
    let available = lock(&st.db).is_some();
    let path = g(&st.root).as_ref().map(|r| db::db_path(r).display().to_string());
    json!({ "available": available, "error": *g(&st.error), "path": path })
}

fn emit(state: &DaemonState) {
    state.events.emit("custody-status", status_json(state));
}

/// `with_conn` logs a lock wait or hold at or past these.
const SLOW_LOCK_WAIT: Duration = Duration::from_millis(100);
const SLOW_LOCK_HOLD: Duration = Duration::from_millis(250);

/// Run `f` on the open store. `Err` with the open failure while it is closed:
/// a caller never mistakes a store it could not read for "no entries".
///
/// Task 3.6 Step 4: also bumps `gen` when `f` actually changed a row.
/// `Connection::total_changes()` is SQLite's own monotonic per-connection
/// counter of rows changed by completed INSERT/UPDATE/DELETE statements: a
/// plain `SELECT` (every read call site) never moves it, and a bump only
/// fires on the delta across THIS call, so a read landing after some
/// earlier write never misreads that write's stale nonzero count as its
/// own. This is the one chokepoint every custody write already goes
/// through (`handlers::archive`, `handlers::custody`, `handlers::vault_flags`
/// all call `with_conn`), so the counter needs no changes anywhere else.
///
/// Every custody.db reader and writer (header cache, sync, archive) shares
/// this one lock, so a slow wait or a long hold is logged with the calling
/// site (`#[track_caller]`: no signature change at the call sites). Under
/// the thresholds the cost is three clock reads.
#[track_caller]
pub fn with_conn<T>(state: &DaemonState, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
    let st = &state.custody;
    let caller = std::panic::Location::caller();
    let asked = Instant::now();
    let guard = lock(&st.db);
    let acquired = Instant::now();
    let result = match guard.as_ref() {
        Some(conn) => {
            let before = conn.total_changes();
            let result = f(conn);
            if conn.total_changes() != before {
                st.gen.fetch_add(1, Ordering::Relaxed);
            }
            result
        }
        None => Err(format!("custody store unavailable: {}", g(&st.error).clone().unwrap_or_else(|| "closed".into()))),
    };
    drop(guard);
    note_lock_timing(caller, asked, acquired);
    result
}

/// Rows read per hold. A log from a vault on an external drive showed 1,000
/// header rows costing 6 s, so a page is about half a second there at worst.
pub(crate) const HEADER_PAGE: usize = 100;
/// Uids per hold when they come from the key index alone, not the rows.
pub(crate) const UID_PAGE: usize = 2000;
/// The longest gap between two pages. The mutex is not fair: taken again at
/// once, the reader that just released it would keep winning over the ones
/// waiting.
const HEADER_PAGE_GAP: Duration = Duration::from_millis(2);

/// The gap after a page: as long as its hold, at most `HEADER_PAGE_GAP`. A
/// slow disk still lets waiters in; a fast one does not pay 2 ms a page (a
/// fixed gap added seconds to opening a 100k folder).
fn page_gap(held: Duration) -> Duration {
    held.min(HEADER_PAGE_GAP)
}

pub(crate) fn pause(held: Duration) {
    std::thread::sleep(page_gap(held));
}

/// `with_conn`, and how long `f` held the lock.
#[track_caller]
pub(crate) fn timed_page<T>(state: &DaemonState, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<(T, Duration), String> {
    with_conn(state, |c| {
        let start = Instant::now();
        Ok((f(c)?, start.elapsed()))
    })
}

/// Every cached header of one folder, newest first (`cache::all_headers`'
/// order), without holding the lock for the folder: a page per hold, parsed
/// after it is released. Not a snapshot: a row written meanwhile may or may not
/// be in it. A caller that moves or deletes mail on the answer must check the
/// folder did not change under it (`read_headers_unchanged`).
pub fn read_headers(state: &DaemonState, account: &str, mailbox: &str) -> Result<Vec<Value>, String> {
    read_headers_between(state, account, mailbox, -1, i64::MAX)
}

/// `read_headers` for the rows with a uid above `after` and below `before`.
pub fn read_headers_between(state: &DaemonState, account: &str, mailbox: &str, after: i64, before: i64) -> Result<Vec<Value>, String> {
    read_headers_paged(state, account, mailbox, (after, before), HEADER_PAGE, pause)
}

fn read_headers_paged(
    state: &DaemonState,
    account: &str,
    mailbox: &str,
    (above, before): (i64, i64),
    page: usize,
    between: impl FnMut(Duration),
) -> Result<Vec<Value>, String> {
    let mut rows = header_rows_paged(state, account, mailbox, (above, before), page, between)?;
    rows.sort_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1)));
    Ok(rows.into_iter().map(|(_, _, header)| header).collect())
}

/// `(sort_ms, uid, header)` of the folder's rows, in uid order, a page per hold.
fn header_rows_paged(
    state: &DaemonState,
    account: &str,
    mailbox: &str,
    (above, before): (i64, i64),
    page: usize,
    mut between: impl FnMut(Duration),
) -> Result<Vec<(i64, i64, Value)>, String> {
    let mut rows = Vec::new();
    let mut after = above;
    loop {
        let (raw, held) = timed_page(state, |c| cache::header_page(c, account, mailbox, after, before, page))?;
        let full = raw.len() == page;
        if let Some(last) = raw.last() {
            after = last.1;
        }
        rows.extend(raw.into_iter().filter_map(|(sort, uid, json)| Some((sort, uid, serde_json::from_str(&json).ok()?))));
        if !full {
            break;
        }
        between(held);
    }
    Ok(rows)
}

/// `cache::load_headers(.., None, order)` as a value: the folder's envelope in
/// one short hold, its rows a page per hold, parsed and ordered after.
pub fn load_headers(state: &DaemonState, account: &str, mailbox: &str, order: cache::HeaderOrder) -> Result<Option<Value>, String> {
    load_headers_paged(state, account, mailbox, order, HEADER_PAGE, pause)
}

fn load_headers_paged(
    state: &DaemonState,
    account: &str,
    mailbox: &str,
    order: cache::HeaderOrder,
    page: usize,
    between: impl FnMut(Duration),
) -> Result<Option<Value>, String> {
    let Some(envelope) = with_conn(state, |c| cache::load_headers(c, account, mailbox, Some(0), order))? else { return Ok(None) };
    let mut out: Value = serde_json::from_str(&envelope).map_err(|e| e.to_string())?;
    let mut rows = header_rows_paged(state, account, mailbox, (-1, i64::MAX), page, between)?;
    match order {
        cache::HeaderOrder::Arrival => rows.sort_by(|a, b| b.1.cmp(&a.1)),
        cache::HeaderOrder::Date => rows.sort_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1))),
    }
    out["emails"] = Value::Array(rows.into_iter().map(|(_, _, header)| header).collect());
    Ok(Some(out))
}

/// `cache::list_uids`, a page of uids per hold.
pub fn list_cached_uids(state: &DaemonState, account: &str, mailbox: &str, since_ms: Option<f64>) -> Result<Value, String> {
    list_uids_paged(state, account, mailbox, since_ms, HEADER_PAGE, pause)
}

/// `cache::uid_set`, a page of uids per hold.
pub fn cached_uid_set(state: &DaemonState, account: &str, mailbox: &str) -> Result<std::collections::HashSet<u32>, String> {
    cached_uid_set_checked(state, account, mailbox, |_| Ok(()))
}

/// `cached_uid_set` with `check` run in every hold before its page: a caller
/// that needs the folder's owner unchanged across the read fails it there.
pub fn cached_uid_set_checked(state: &DaemonState, account: &str, mailbox: &str,
    check: impl Fn(&Connection) -> Result<(), String>) -> Result<std::collections::HashSet<u32>, String> {
    uid_set_paged(state, account, mailbox, UID_PAGE, pause, check)
}

fn uid_set_paged(state: &DaemonState, account: &str, mailbox: &str, page: usize, mut between: impl FnMut(Duration),
    check: impl Fn(&Connection) -> Result<(), String>) -> Result<std::collections::HashSet<u32>, String> {
    let (mut out, mut after) = (std::collections::HashSet::new(), -1);
    loop {
        let (raw, held) = timed_page(state, |c| {
            check(c)?;
            cache::held_uid_page(c, account, mailbox, after, page)
        })?;
        let full = raw.len() == page;
        after = raw.last().map_or(after, |uid| i64::from(*uid));
        out.extend(raw);
        if !full {
            break;
        }
        between(held);
    }
    Ok(out)
}

fn list_uids_paged(state: &DaemonState, account: &str, mailbox: &str, since_ms: Option<f64>, page: usize, between: impl FnMut(Duration)) -> Result<Value, String> {
    Ok(cache::uids_reply(&uid_rows_paged(state, account, mailbox, page, between)?, since_ms))
}

fn uid_rows_paged(state: &DaemonState, account: &str, mailbox: &str, page: usize, mut between: impl FnMut(Duration)) -> Result<Vec<(u32, i64)>, String> {
    let mut rows = Vec::new();
    loop {
        let after = rows.last().map_or(-1, |(uid, _): &(u32, i64)| i64::from(*uid));
        let (raw, held) = timed_page(state, |c| cache::uid_page(c, account, mailbox, after, page))?;
        let full = raw.len() == page;
        rows.extend(raw);
        if !full {
            break;
        }
        between(held);
    }
    Ok(rows)
}

/// Every custody entry of the account as `(mailbox, entry)`, in
/// `entries::entries_for_account`'s order, a page per hold, parsed after it is
/// released. Not a snapshot, as `read_headers`.
pub fn read_account_entries(state: &DaemonState, account: &str) -> Result<Vec<(String, Value)>, String> {
    let rows = read_entries_paged(state, account, None, HEADER_PAGE, pause)?;
    Ok(rows.into_iter().map(|(mailbox, _, entry)| (mailbox, entry)).collect())
}

/// `read_account_entries` of one folder, as `(uid, entry)` in uid order.
pub fn read_folder_entries(state: &DaemonState, account: &str, mailbox: &str) -> Result<Vec<(i64, Value)>, String> {
    let rows = read_entries_paged(state, account, Some(mailbox), HEADER_PAGE, pause)?;
    Ok(rows.into_iter().map(|(_, uid, entry)| (uid, entry)).collect())
}

/// `(mailbox, uid, entry)` of the account, or of its folder `only`.
fn read_entries_paged(state: &DaemonState, account: &str, only: Option<&str>, page: usize, mut between: impl FnMut(Duration)) -> Result<Vec<(String, i64, Value)>, String> {
    let mut out = Vec::new();
    let mut after = (only.unwrap_or_default().to_string(), i64::MIN);
    loop {
        let (mut raw, held) = timed_page(state, |c| mailvault_core::custody::entries::entry_page(c, account, (&after.0, after.1), page))?;
        let full = raw.len() == page;
        if let Some((mailbox, uid, _)) = raw.last() {
            after = (mailbox.clone(), *uid);
        }
        let past = only.and_then(|folder| raw.iter().position(|(mailbox, _, _)| mailbox != folder));
        if let Some(at) = past {
            raw.truncate(at);
        }
        out.extend(raw.into_iter().filter_map(|(mailbox, uid, json)| Some((mailbox, uid, serde_json::from_str(&json).ok()?))));
        if !full || past.is_some() {
            break;
        }
        between(held);
    }
    Ok(out)
}

/// The folder's generation, server total and row count: what
/// `read_headers_unchanged` compares, for a caller that checks it again later.
pub type FolderStamp = ((Option<u32>, Option<u64>), usize);

pub fn folder_stamp(state: &DaemonState, account: &str, mailbox: &str) -> Result<FolderStamp, String> {
    with_conn(state, |c| Ok((cache::sync_meta(c, account, mailbox)?, cache::count(c, account, mailbox)?)))
}

/// `read_headers`, or `None` when the folder's generation, server total or row
/// count changed while it was read. For the callers that rename or set aside
/// vault files on what they read: a half-replaced cache must not decide that.
pub fn read_headers_unchanged(state: &DaemonState, account: &str, mailbox: &str) -> Result<Option<Vec<Value>>, String> {
    let stamp = || folder_stamp(state, account, mailbox);
    let before = stamp()?;
    let headers = read_headers(state, account, mailbox)?;
    Ok((stamp()? == before).then_some(headers))
}

/// The slow-lock log line, shared with the two holders that lock the same
/// connection directly instead of through `with_conn` (sync's `CacheCtx`,
/// the contacts index). Call after the guard is dropped.
pub fn note_lock_timing(caller: &std::panic::Location<'_>, asked: Instant, acquired: Instant) {
    let (wait, hold) = (acquired - asked, acquired.elapsed());
    if wait >= SLOW_LOCK_WAIT || hold >= SLOW_LOCK_HOLD {
        warn!("[custody] lock slow at {caller}: waited {} ms, held {} ms", wait.as_millis(), hold.as_millis());
    }
}

/// The live write counter (Task 3.6 Step 4). `insights.rs` reads this fresh
/// at `begin`/`read` time instead of stamping `custody.db`/`-wal` as files.
pub fn generation(state: &DaemonState) -> u64 {
    state.custody.gen.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::custody::entries;

    /// Two distinct real tempdirs, same reasoning as `handlers::common`'s I2
    /// fix: a shared vault/app_dir tempdir can't fail on "touched app_dir
    /// instead of the vault root".
    fn state(mail_dir_ok: bool) -> (tempfile::TempDir, tempfile::TempDir, std::sync::Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), mail_dir_ok);
        std::fs::write(app_dir.path().join("accounts.json"), r#"[{"id":"acct"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (vault, app_dir, s)
    }

    #[test]
    fn p2_legacy_import_waits_for_authoritative_bootstrap_before_named_sql() {
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
        let a = vault.path().join("maildir/a/INBOX/local-index.json");
        let b = vault.path().join("maildir/b/INBOX/local-index.json");
        for path in [&a, &b] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, r#"[{"uid":7,"source":"local_draft","flags":["draft"]}]"#).unwrap();
        }
        std::fs::write(app.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        run_legacy_import(&state);
        let early_a = with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap();
        let early_b = with_conn(&state, |c| entries::read(c, "b", "INBOX")).unwrap();
        let early_paths = (a.exists(), b.exists());
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap());
        run_legacy_import(&state);
        let ready_b = with_conn(&state, |c| entries::read(c, "b", "INBOX")).unwrap();
        assert!(early_a.is_none() && early_b.is_none() && early_paths == (true, true), "legacy import published before bootstrap: A={early_a:?}, B={early_b:?}, files={early_paths:?}");
        assert!(ready_b.is_some() && !b.exists(), "ready independent B imports once");
    }

    fn p2_import_state() -> (tempfile::TempDir, tempfile::TempDir, Arc<DaemonState>, PathBuf, PathBuf) {
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
        std::fs::write(app.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap());
        let a = vault.path().join("maildir/a/INBOX/local-index.json");
        let b = vault.path().join("maildir/b/INBOX/local-index.json");
        for path in [&a, &b] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, r#"[{"uid":7,"source":"local_draft","flags":["draft"]}]"#).unwrap();
        }
        (vault, app, state, a, b)
    }

    #[test]
    fn p2_legacy_import_real_thread_blocks_close_until_completion() {
        let (_vault, _app, state, a, b) = p2_import_state();
        let (entered_rx, release_tx) = P2_IMPORT_GATES.hold(state.app_dir.clone());
        spawn_legacy_import(Arc::clone(&state));
        entered_rx.recv_timeout(Duration::from_secs(5)).expect("actual import unit entered with its finite owner");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let close_while_owned = state.account_lifecycle.try_close(lease, "a");
        let blocked = matches!(close_while_owned, Err(crate::account_lifecycle::LifecycleError::Busy));
        release_tx.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while g(&state.custody.startup_import).running {
            assert!(Instant::now() < deadline, "real import thread never completed");
            std::thread::sleep(Duration::from_millis(10));
        }
        let a_row = with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap();
        let b_row = with_conn(&state, |c| entries::read(c, "b", "INBOX")).unwrap();
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let close_after = state.account_lifecycle.try_close(lease, "a");
        assert!(blocked && close_after.is_ok(), "close did not wait for real import: blocked={blocked}, after={:?}, A={a_row:?}, B={b_row:?}", close_after.err());
        assert!(a_row.is_some() && b_row.is_some() && !a.exists() && !b.exists());
    }

    #[test]
    fn p2_import_panic_and_error_release_actual_thread_owner() {
        for panic_thread in [true, false] {
            let (_vault, _app, state, a, _b) = p2_import_state();
            if panic_thread {
                p2_import_panics().lock().unwrap().insert(state.app_dir.clone());
            } else {
                std::fs::write(&a, b"[").unwrap();
            }
            spawn_legacy_import(Arc::clone(&state));
            let deadline = Instant::now() + Duration::from_secs(5);
            while g(&state.custody.startup_import).running {
                assert!(Instant::now() < deadline, "import thread did not release after panic/error");
                std::thread::sleep(Duration::from_millis(10));
            }
            let lease = crate::account_workflows::AccountLease::detached_for_test(
                crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
            );
            let close = state.account_lifecycle.try_close(lease, "a");
            assert!(close.is_ok() && g(&state.custody.startup_import).pending,
                "panic/error left a false completed state or live owner: panic={panic_thread}, close={:?}", close.err());
        }
    }

    #[test]
    fn p2_close_first_refuses_legacy_import_without_retiring_cache() {
        let (vault, _app, state, a, b) = p2_import_state();
        let unknown = vault.path().join("Maildir/unknown/INBOX/archived_headers.json");
        std::fs::create_dir_all(unknown.parent().unwrap()).unwrap();
        std::fs::write(&unknown, b"old cache").unwrap();
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        let refused_while_closing = state.account_lifecycle.try_unscoped_operation().is_err();
        run_legacy_import(&state);
        let during = with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap();
        let drained = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
            .block_on(claim.wait_local_until(tokio::time::Instant::now() + Duration::from_secs(5))).unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
        run_legacy_import(&state);
        let after = with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap();
        let b_row = with_conn(&state, |c| entries::read(c, "b", "INBOX")).unwrap();
        let renamed_unknown = !unknown.exists() && std::fs::read_dir(unknown.parent().unwrap()).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().starts_with("archived_headers.json.pre-db-"));
        assert!(refused_while_closing && during.is_none() && after.is_none() && a.exists(), "closed A legacy SQL/file changed: during={during:?}, after={after:?}, a_exists={}", a.exists());
        assert!(b_row.is_some() && !b.exists() && renamed_unknown, "open B import and unknown rename remain available: B={b_row:?}, rename={renamed_unknown}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_startup_import_runs_once_after_bootstrap_success_in_both_orders() {
        for request_first in [true, false] {
            let vault = tempfile::tempdir().unwrap();
            let app = tempfile::tempdir().unwrap();
            let state = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
            std::fs::write(app.path().join("accounts.json"), r#"[{"id":"a"}]"#).unwrap();
            let source = vault.path().join("maildir/a/INBOX/local-index.json");
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            std::fs::write(&source, r#"[{"uid":7,"source":"local_draft","flags":["draft"]}]"#).unwrap();
            let (entered, release, done) = crate::account_lifecycle::pause_bootstrap_for_test(&state.app_dir);
            crate::account_lifecycle::start_bootstrap(Arc::clone(&state));
            entered.recv_timeout(Duration::from_secs(5)).expect("real bootstrap lease acquired");
            if request_first {
                spawn_legacy_import(Arc::clone(&state));
                assert!(source.exists(), "startup request ran before bootstrap");
            }
            release.send(()).unwrap();
            done.recv_timeout(Duration::from_secs(5)).expect("bootstrap released its lease");
            let deadline = Instant::now() + Duration::from_secs(5);
            while !state.account_lifecycle.is_ready() {
                assert!(Instant::now() < deadline, "bootstrap never seeded authority");
                std::thread::sleep(Duration::from_millis(10));
            }
            if !request_first { spawn_legacy_import(Arc::clone(&state)); }
            while source.exists() || g(&state.custody.startup_import).running {
                assert!(Instant::now() < deadline, "pending startup import never completed in request_first={request_first}");
                std::thread::sleep(Duration::from_millis(10));
            }
            let row = with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap();
            assert!(row.is_some(), "bootstrap order lost named SQL import: request_first={request_first}");
            assert!(!g(&state.custody.startup_import).pending, "completed import still pending");
            let generation_before = generation(&state);
            crate::custody::dispatch_pending_import(&state);
            assert_eq!(generation(&state), generation_before, "completion dispatched the same startup request twice");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_failed_bootstrap_keeps_startup_import_pending_until_explicit_retry() {
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
        let doc = app.path().join("accounts.json");
        // A directory is an actual unreadable document. Malformed JSON is
        // recovered as an empty listing by JsonDoc, not a bootstrap error.
        std::fs::create_dir(&doc).unwrap();
        assert!(mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).is_err(), "fixture must cause a real bootstrap read error");
        let source = vault.path().join("maildir/a/INBOX/local-index.json");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, r#"[{"uid":7,"source":"local_draft","flags":["draft"]}]"#).unwrap();
        let (entered, release, done) = crate::account_lifecycle::pause_bootstrap_for_test(&state.app_dir);
        spawn_legacy_import(Arc::clone(&state));
        crate::account_lifecycle::start_bootstrap(Arc::clone(&state));
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        release.send(()).unwrap();
        done.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!state.account_lifecycle.is_ready() && source.exists() && g(&state.custody.startup_import).pending);
        std::fs::remove_dir(&doc).unwrap();
        std::fs::write(&doc, r#"[{"id":"a"}]"#).unwrap();
        crate::account_lifecycle::start_bootstrap(Arc::clone(&state));
        let deadline = Instant::now() + Duration::from_secs(5);
        while source.exists() || g(&state.custody.startup_import).running {
            assert!(Instant::now() < deadline, "explicit bootstrap retry did not deliver pending import");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(state.account_lifecycle.is_ready());
        assert!(with_conn(&state, |c| entries::read(c, "a", "INBOX")).unwrap().is_some());
    }

    #[test]
    fn a_folder_is_read_a_page_per_hold_and_in_the_whole_read_order() {
        let (_vault, _app, s) = state(true);
        open_into(&s).unwrap();
        // Dates against uid order, so the answer's order is not the page walk's.
        let emails: Vec<_> = (1..=5)
            .map(|uid| serde_json::json!({"uid": uid, "subject": format!("m{uid}"), "date": format!("2026-01-0{}T00:00:00Z", 6 - uid)}))
            .collect();
        with_conn(&s, |c| cache::save_headers(c, "a", "INBOX", &serde_json::json!({"emails": emails}).to_string())).unwrap();
        let whole = with_conn(&s, |c| cache::all_headers(c, "a", "INBOX")).unwrap();

        let mut gaps = 0;
        let paged = read_headers_paged(&s, "a", "INBOX", (-1, i64::MAX), 2, |_| {
            gaps += 1;
            // Between pages the lock is free for whoever is waiting.
            assert!(s.custody.db.try_lock().is_ok(), "the lock is held across pages");
        })
        .unwrap();

        assert_eq!(gaps, 2, "five rows by pages of two");
        assert_eq!(paged, whole);
        assert_eq!(read_headers(&s, "a", "INBOX").unwrap(), whole);
        assert_eq!(read_headers_unchanged(&s, "a", "INBOX").unwrap(), Some(whole));
    }

    #[test]
    fn a_folder_cache_loads_a_page_per_hold_as_the_one_hold_read_did() {
        let (_vault, _app, s) = state(true);
        open_into(&s).unwrap();
        // Dates against uid order, so the two orders differ.
        let emails: Vec<_> = (1..=5)
            .map(|uid| serde_json::json!({"uid": uid, "subject": format!("m{uid}"), "date": format!("2026-01-0{}T00:00:00Z", (uid % 3) + 1)}))
            .collect();
        with_conn(&s, |c| cache::save_headers(c, "a", "INBOX", &serde_json::json!({"uidValidity": 7, "emails": emails}).to_string())).unwrap();
        for order in [cache::HeaderOrder::Arrival, cache::HeaderOrder::Date] {
            let whole = with_conn(&s, |c| cache::load_headers(c, "a", "INBOX", None, order)).unwrap().unwrap();

            let mut gaps = 0;
            let paged = load_headers_paged(&s, "a", "INBOX", order, 2, |_| {
                gaps += 1;
                assert!(s.custody.db.try_lock().is_ok(), "the lock is held across pages");
            })
            .unwrap()
            .unwrap();

            assert_eq!(gaps, 2, "five rows by pages of two");
            assert_eq!(serde_json::to_string(&paged).unwrap(), whole, "the same bytes");
            assert_eq!(load_headers(&s, "a", "INBOX", order).unwrap(), Some(paged));
        }
        assert_eq!(load_headers(&s, "a", "Empty", cache::HeaderOrder::Date).unwrap(), None);
    }

    #[test]
    fn a_folder_lists_its_cached_uids_a_page_per_hold() {
        let (_vault, _app, s) = state(true);
        open_into(&s).unwrap();
        let emails: Vec<_> = [9, 2, 5, 1, 7].iter().map(|uid| serde_json::json!({"uid": uid})).collect();
        with_conn(&s, |c| cache::save_headers_at(c, "a", "INBOX", &serde_json::json!({"emails": emails}).to_string(), 500)).unwrap();
        with_conn(&s, |c| cache::save_headers_at(c, "a", "INBOX", &serde_json::json!({"emails": [{"uid": 5}]}).to_string(), 900)).unwrap();
        let whole = with_conn(&s, |c| cache::list_uids(c, "a", "INBOX", Some(700.0))).unwrap();

        let mut gaps = 0;
        let paged = list_uids_paged(&s, "a", "INBOX", Some(700.0), 2, |_| {
            gaps += 1;
            assert!(s.custody.db.try_lock().is_ok(), "the lock is held across pages");
        })
        .unwrap();

        assert_eq!(gaps, 2, "five rows by pages of two");
        assert_eq!(paged, whole);
        assert_eq!(paged, serde_json::json!({"uids": [1, 2, 5, 7, 9], "changed": [5]}));
        assert_eq!(list_cached_uids(&s, "a", "INBOX", None).unwrap(), serde_json::json!({"uids": [1, 2, 5, 7, 9], "changed": []}));
    }

    #[test]
    fn an_account_is_read_a_page_per_hold_in_mailbox_then_uid_order() {
        let (_vault, _app, s) = state(true);
        open_into(&s).unwrap();
        let rows = |uids: &[u32]| uids.iter().map(|uid| serde_json::json!({"uid": uid, "source": "local"})).collect::<Vec<_>>();
        with_conn(&s, |c| {
            entries::upsert(c, "a", "Sent", &rows(&[2, 9]))?;
            entries::upsert(c, "a", "INBOX", &rows(&[5, 1, 3]))?;
            entries::upsert(c, "b", "INBOX", &rows(&[4]))
        })
        .unwrap();
        let whole = with_conn(&s, |c| entries::entries_for_account(c, "a")).unwrap();

        let mut gaps = 0;
        let paged = read_entries_paged(&s, "a", None, 2, |_| {
            gaps += 1;
            assert!(s.custody.db.try_lock().is_ok(), "the lock is held across pages");
        })
        .unwrap();

        assert_eq!(gaps, 2, "five rows by pages of two");
        assert_eq!(paged.into_iter().map(|(m, _, e)| (m, e)).collect::<Vec<_>>(), whole);
        assert_eq!(read_account_entries(&s, "a").unwrap(), whole);
        let inbox: Vec<i64> = read_entries_paged(&s, "a", Some("INBOX"), 2, |_| {}).unwrap().into_iter().map(|(_, uid, _)| uid).collect();
        assert_eq!(inbox, vec![1, 3, 5], "one folder, and it stops at the next");
        assert_eq!(read_folder_entries(&s, "a", "Sent").unwrap().len(), 2);
        assert!(read_folder_entries(&s, "a", "Drafts").unwrap().is_empty());
    }

    /// A fast disk must not pay a fixed 2 ms a page: 1,000 pages of a 100k
    /// folder were 2 s of sleep. A slow one still lets a waiter in.
    #[test]
    fn the_gap_after_a_page_is_its_hold_at_most_two_ms() {
        assert_eq!(page_gap(Duration::from_micros(300)), Duration::from_micros(300));
        assert_eq!(page_gap(Duration::ZERO), Duration::ZERO);
        assert_eq!(page_gap(Duration::from_millis(400)), HEADER_PAGE_GAP);
        assert_eq!(HEADER_PAGE_GAP, Duration::from_millis(2));
    }

    #[test]
    fn a_folder_uid_set_is_read_a_page_per_hold() {
        let (_vault, _app, s) = state(true);
        open_into(&s).unwrap();
        let emails: Vec<_> = [9, 2, 5, 1, 7].iter().map(|uid| serde_json::json!({"uid": uid})).collect();
        with_conn(&s, |c| cache::save_headers(c, "a", "INBOX", &serde_json::json!({"emails": emails}).to_string())).unwrap();
        let whole = with_conn(&s, |c| cache::uid_set(c, "a", "INBOX")).unwrap();

        let mut gaps = 0;
        let checks = std::cell::Cell::new(0);
        let paged = uid_set_paged(&s, "a", "INBOX", 2, |_| {
            gaps += 1;
            assert!(s.custody.db.try_lock().is_ok(), "the lock is held across pages");
        }, |_| {
            checks.set(checks.get() + 1);
            Ok(())
        })
        .unwrap();

        assert_eq!(gaps, 2, "five uids by pages of two");
        assert_eq!(checks.get(), 3, "the caller's check runs in every hold");
        assert_eq!(paged, whole);
        let refused = uid_set_paged(&s, "a", "INBOX", 2, |_| {}, |_| {
            checks.set(checks.get() + 1);
            if checks.get() > 4 { Err("errors.bulkIdentityChanged".into()) } else { Ok(()) }
        });
        assert_eq!(refused, Err("errors.bulkIdentityChanged".into()), "a check failing mid-read fails the read, never part of it");
        assert_eq!(cached_uid_set(&s, "a", "INBOX").unwrap(), whole);
        assert_eq!(UID_PAGE, 2000, "index-only pages are larger");
    }

    #[test]
    fn open_into_opens_and_reports_available_when_the_folder_is_ok() {
        let (vault, _app, s) = state(true);
        let _ = open_into(&s);
        let status = status_json(&s);
        assert_eq!(status["available"], true);
        assert_eq!(status["path"], db::db_path(vault.path()).display().to_string());
        assert!(status["error"].is_null());
        assert!(db::db_path(vault.path()).exists());
    }

    /// 2026-09-20: the import used to run inside `open_into`, which the
    /// daemon awaited before binding its socket — 416 s of no mail and no
    /// helper on a real vault. The open must be fast and legacy-free; the
    /// rows arrive from the backgrounded pass.
    #[test]
    fn the_open_imports_nothing_and_the_background_pass_does() {
        let (vault, _app, s) = state(true);
        let root = vault.path();
        std::fs::create_dir_all(root.join("mailboxes/acct")).unwrap();
        std::fs::write(
            root.join("mailboxes/acct/mailboxes.json"),
            serde_json::json!({"mailboxes": [{"path": "INBOX"}]}).to_string(),
        )
        .unwrap();
        let sidecar = mailvault_core::header_cache::sidecar_dir(root, "acct", "INBOX");
        std::fs::create_dir_all(&sidecar).unwrap();
        std::fs::write(sidecar.join("1.json"), serde_json::json!({"uid": 1, "subject": "one"}).to_string()).unwrap();

        open_into(&s).unwrap();
        let before = with_conn(&s, |c| mailvault_core::custody::cache::load_by_uids(c, "acct", "INBOX", &[1])).unwrap();
        assert!(before.is_empty(), "the open must not import");

        run_legacy_import(&s);
        let after = with_conn(&s, |c| mailvault_core::custody::cache::load_by_uids(c, "acct", "INBOX", &[1])).unwrap();
        assert_eq!(after.len(), 1, "the background pass imports the legacy rows");

        // And a second pass reads nothing: the marker row, not the files.
        run_legacy_import(&s);
        let again = with_conn(&s, |c| mailvault_core::custody::cache::load_by_uids(c, "acct", "INBOX", &[1])).unwrap();
        assert_eq!(again.len(), 1);
    }

    #[test]
    fn open_into_refuses_and_touches_nothing_under_app_dir_when_the_folder_is_not_ok() {
        let (_vault, app, s) = state(false);
        let _ = open_into(&s);
        let status = status_json(&s);
        assert_eq!(status["available"], false);
        assert_eq!(status["error"], "no vault root: the folder is not reachable");
        assert!(status["path"].is_null());
        assert!(!app.path().join("custody").exists(), "no custody dir must appear under app_dir");
    }

    /// 2.9a review C1: the banner (`VaultAlertBanner.jsx`) and
    /// `connected-custody-corrupt.test.js` both name the file that would not
    /// open, so a failed open still reports its path — only "no vault root"
    /// has nothing to name. `open_into` returns the failure (I1) as well.
    #[test]
    fn a_store_that_will_not_open_still_reports_the_file_it_could_not_open() {
        let (vault, _app, s) = state(true);
        // `DaemonState::for_test` opens custody the way startup does; drop
        // that connection before replacing the file underneath it.
        *lock(&s.custody.db) = None;
        let file = db::db_path(vault.path());
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"this is not a database").unwrap();

        let err = open_into(&s).unwrap_err();
        assert!(!err.is_empty());
        let status = status_json(&s);
        assert_eq!(status["available"], false);
        assert_eq!(status["path"], file.display().to_string(), "the banner names the file");
        assert!(!status["error"].is_null());
    }

    #[test]
    fn closed_store_with_conn_reports_the_open_error_text() {
        let (_vault, _app, s) = state(false);
        let _ = open_into(&s); // fails: mail_dir_ok is false
        let err = with_conn(&s, |c| entries::read(c, "acct", "INBOX")).unwrap_err();
        assert_eq!(err, "custody store unavailable: no vault root: the folder is not reachable");
    }

    #[test]
    fn a_default_state_before_any_open_reports_closed_with_no_error() {
        let (_vault, _app, s) = state(true);
        // The state under test is the one before startup's open lands.
        *lock(&s.custody.db) = None;
        *g(&s.custody.root) = None;
        let status = status_json(&s);
        assert_eq!((status["available"].as_bool(), status["error"].is_null(), status["path"].is_null()), (Some(false), true, true));
        let err = with_conn(&s, |c| entries::read(c, "acct", "INBOX")).unwrap_err();
        assert_eq!(err, "custody store unavailable: closed");
    }

    /// Inventory-custody-plumbing headline 3 / plan Step 1 said a read must
    /// never answer before the legacy `local-index.json` import has run. That
    /// invariant cost 416 s of blocked socket on a real vault (2026-09-20)
    /// and is deliberately gone: the import is a background pass, and a
    /// mailbox it has not reached yet reads as empty, never as wrong.
    #[test]
    fn the_legacy_index_import_runs_in_the_background_pass() {
        let (vault, _app, s) = state(true);
        let index_dir = vault.path().join("maildir").join("acct").join("INBOX");
        std::fs::create_dir_all(&index_dir).unwrap();
        std::fs::write(
            index_dir.join("local-index.json"),
            r#"[{"uid":7,"source":"local_draft","flags":["draft"]}]"#,
        )
        .unwrap();

        let _ = open_into(&s);
        assert!(with_conn(&s, |c| entries::read(c, "acct", "INBOX")).unwrap().is_none(), "the open imports nothing");
        assert!(index_dir.join("local-index.json").exists(), "and retires nothing");

        run_legacy_import(&s);

        let text = with_conn(&s, |c| entries::read(c, "acct", "INBOX")).unwrap().expect("imported row");
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed[0]["uid"], 7);
        assert!(!index_dir.join("local-index.json").exists(), "the legacy file is retired after import");
    }

    #[test]
    fn append_read_remove_round_trip() {
        let (_vault, _app, s) = state(true);
        let _ = open_into(&s);
        let entry = json!({"uid": 3, "source": "local_sent", "flags": ["seen"]});
        with_conn(&s, |c| entries::upsert(c, "acct", "Sent", &[entry.clone()]).map(|_| ())).unwrap();
        let text = with_conn(&s, |c| entries::read(c, "acct", "Sent")).unwrap().unwrap();
        // The entry as handed over, plus the fields that name its message.
        let mut stored = entry.clone();
        stored["accountId"] = json!("acct");
        stored["mailbox"] = json!("Sent");
        stored["messageId"] = Value::Null;
        assert_eq!(serde_json::from_str::<Vec<Value>>(&text).unwrap(), vec![stored]);
        with_conn(&s, |c| entries::remove(c, "acct", "Sent", &[3]).map(|_| ())).unwrap();
        assert_eq!(with_conn(&s, |c| entries::read(c, "acct", "Sent")).unwrap(), None);
    }

    /// Task 3.6 Step 4: the counter `insights.rs` now compares against
    /// instead of stamping `custody.db`/`-wal` as ordinary files. Baselined
    /// right after `open_into` (Fix F2 bumps the counter on a successful
    /// open, covered separately below), so this test's own assertions stay
    /// about `with_conn`'s behavior only.
    #[test]
    fn with_conn_bumps_the_generation_only_when_a_write_actually_changes_a_row() {
        let (_vault, _app, s) = state(true);
        let _ = open_into(&s);
        let base = generation(&s);

        // A read must not bump it.
        let _ = with_conn(&s, |c| entries::read(c, "acc", "INBOX"));
        assert_eq!(generation(&s), base, "a read must not bump the write counter");

        // A real write bumps it.
        with_conn(&s, |c| entries::upsert(c, "acc", "INBOX", &[json!({"uid": 1, "flags": []})]).map(|_| ())).unwrap();
        assert_eq!(generation(&s), base + 1);

        // Deleting a uid that was never there executes a statement that
        // changes no row: this is the "checkpoint-only touch" case, the
        // counter must not move for a no-op write attempt either.
        with_conn(&s, |c| entries::remove(c, "acc", "INBOX", &[999]).map(|_| ())).unwrap();
        assert_eq!(generation(&s), base + 1, "a no-op delete must not bump the write counter");

        // Removing the uid that IS there is a second real write.
        with_conn(&s, |c| entries::remove(c, "acc", "INBOX", &[1]).map(|_| ())).unwrap();
        assert_eq!(generation(&s), base + 2);
    }

    /// Fix F2 (review follow-up on Task 3.6 Step 4): `import_legacy` and
    /// `migrate`'s meta insert write to custody.db directly on the raw
    /// connection inside `db::open`, before it is ever installed behind
    /// `with_conn`, and those writes bump nothing on their own. `open_into` and
    /// `close` must bump the generation themselves so a fresh open
    /// (including one that would replace custody.db wholesale on disk) is
    /// visible to a snapshot that captured the counter beforehand, even with
    /// no `with_conn` write in between.
    #[test]
    fn open_into_bumps_the_generation_even_with_no_with_conn_write() {
        let (_vault, _app, s) = state(true);
        assert_eq!(generation(&s), 0);
        let _ = open_into(&s);
        assert_eq!(generation(&s), 1, "a successful open must bump the generation");

        close(&s);
        assert_eq!(generation(&s), 2, "close must bump the generation too");

        let _ = reopen(&s);
        assert_eq!(generation(&s), 3, "reopen bumps again, on top of close's bump");
    }

    #[test]
    fn close_then_reopen_reinstalls_a_working_connection() {
        let (_vault, _app, s) = state(true);
        let _ = open_into(&s);
        assert_eq!(status_json(&s)["available"], true);
        close(&s);
        let status = status_json(&s);
        assert_eq!((status["available"].as_bool(), status["error"].is_null(), status["path"].is_null()), (Some(false), true, true));
        let _ = reopen(&s);
        assert_eq!(status_json(&s)["available"], true);
    }
}
