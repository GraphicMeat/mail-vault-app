//! Local search: glue between `mobile.db` and core's search index, which lives in its own
//! `<data_dir>/search.db` (`search_index::db::open_at`). Core owns the FTS schema, the writer and
//! the query parser; this file builds index docs from `mobile.db` rows, keeps the index in step
//! with the rows, backfills rows the index has not seen, and answers `mobile.search.local`.
//!
//! `search.db` has exactly one connection (core opens it EXCLUSIVE with no busy wait), held in
//! [`Search::conn`]; every user goes through `search_index::lock`. It is never ATTACHed to a
//! `mobile.db` connection (both have a `messages` table), so the two files never commit together:
//! a row commits in `mobile.db` first and the index follows right after, and a hit is shown only
//! if its `(account, folder, uid)` row still exists with `local_deleted` NULL (the join-back in
//! [`local`]). The `mobile.db` writer is never taken while the search lock is held.
//!
//! An index write that fails is logged as `[search] ...` (no subject, address or query text) and
//! never fails the sync pass, action or body open that triggered it. A tap (an action applied from
//! the UI, a body opened) never writes the index at all: its work goes to the index worker ahead of
//! anything queued, and the worker re-reads the rows when it runs. A search.db commit is a file
//! write; on Windows one took 40 to 70 ms beside the downloader's ingest, the whole of a slow tap.
//!
//! Settings > Search index (`searchIndexBodies`, `searchIndexAttachments`, rebuild, status): the
//! index records the settings it was built for (`meta` [`CONFIG`]). When they change (the worker
//! compares on every wake), a replace pass writes every row again in [`CHUNK`]-row units with the
//! body words or without them; [`REINDEX`] marks it unfinished across restarts. Attachment text
//! (Premium; downloaded parts only) is `search_attach.rs`. A rebuild deletes `search.db` and
//! builds it again; every one of these runs on the index worker, never on the caller's thread.

use crate::db::{lock, Engine, EngineError, Shared};
use crate::rpc::{parse, RpcError};
use mailvault_core::imap::{ServerSearch, SERVER_SEARCH_LIMIT};
use mailvault_core::sync_core::dates::civil_from_days;
use mailvault_core::search_index::{self, db as sdb, query, reconcile::IndexDoc, text, writer, SharedConn};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::ThreadId;

pub(crate) const DB_FILE: &str = "search.db";
/// Most rows one index transaction (and one backfill chunk) writes.
const CHUNK: usize = 200;
/// Index hits per `mobile.search.local` page.
const PAGE: usize = 50;
/// `search.db` `meta` key prefix of a folder's backfill mark: the highest uid of the folder the
/// backfill has looked at, `<prefix><account>\n<folder>` -> uid.
const MARK: &str = "mobile.backfill:";
/// The replace pass's marks, as [`MARK`].
const REINDEX_MARK: &str = "mobile.reindex:";
/// `search.db` `meta`: the settings the index holds (`b1a1`: bodies on, attachments on).
const CONFIG: &str = "mobile.config";
/// `search.db` `meta`: `"1"` while a replace pass has rows left to write.
const REINDEX: &str = "mobile.reindex";

/// What the backfill worker has done since the engine opened. Tests read it
/// ([`Engine::search_backfill`]); nothing else does.
#[doc(hidden)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BackfillStats {
    /// Chunks that indexed at least one row.
    pub chunks: u64,
    /// The most rows one chunk indexed.
    pub max_rows: usize,
    /// Rows indexed in all.
    pub rows: u64,
    /// The thread the chunks ran on.
    pub thread: Option<ThreadId>,
    /// Every folder has been looked at.
    pub done: bool,
}

/// Index work handed to the worker because the search lock was busy.
enum Job {
    /// (Re)index these rows from `mobile.db`.
    Index { account: String, folder: String, uids: Vec<u32> },
    /// Copy these rows' effective flags into the index.
    Reflag { account: String, folder: String, uids: Vec<u32> },
    /// A part finished downloading: index its text (`search_attach.rs`).
    Extract { account: String, folder: String, uid: u32, section: String },
}

#[derive(Default)]
struct Work {
    started: bool,
    stop: bool,
    jobs: VecDeque<Job>,
    /// A job is running on the worker.
    busy: bool,
    /// `mobile.search.rebuild` asked for a new index.
    rebuild: bool,
    /// The download mode changed or Clear ran: `offline::apply_policy`'s clean-up is due.
    policy: bool,
    /// Clear ran: the clean-up discards every copy, whatever lifts the pause before it runs.
    discard: bool,
    /// Settings or Premium changed: compare the settings again and sweep attachments again.
    wake: bool,
}

/// The search half of [`Shared`].
#[derive(Default)]
pub(crate) struct Search {
    /// `None` when `search.db` could not be opened (search answers `SEARCH_UNAVAILABLE`) and after
    /// the engine is dropped.
    pub(crate) conn: SharedConn,
    work: Mutex<Work>,
    cv: Condvar,
    stats: Mutex<BackfillStats>,
    /// The index worker, joined when the engine is dropped.
    handle: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// `<data_dir>/search.db`, for a rebuild and the status' size.
    path: std::sync::OnceLock<std::path::PathBuf>,
    /// `<cache_dir>/att`: downloaded attachments (`attachments.rs`).
    pub(crate) att_dir: std::sync::OnceLock<std::path::PathBuf>,
    /// The server searches running now: the search each belongs to, and its stop.
    asking: Mutex<Vec<(String, Arc<tokio::sync::Notify>)>>,
}

fn log_err(shared: &Shared, what: &str, e: impl std::fmt::Display) {
    shared.log(&format!("[search] {what}: {e}"));
}

// ── Open, worker, close ─────────────────────────────────────────────────────

/// Opens `<data_dir>/search.db` into the shared slot. A file core calls rebuildable (corrupt, a
/// newer index schema) is deleted and created again; the backfill then fills it. Any other failure
/// leaves the slot empty: search is unavailable, the rest of the engine runs.
pub(crate) fn open(shared: &Shared, data_dir: &Path, cache_dir: &Path) {
    let path = data_dir.join(DB_FILE);
    let _ = shared.search.path.set(path.clone());
    let _ = shared.search.att_dir.set(cache_dir.join(crate::attachments::DIR));
    let db = open_file(shared, &path);
    let empty = db.as_ref().is_some_and(|c| c.query_row("SELECT NOT EXISTS(SELECT 1 FROM messages)", [], |r| r.get::<_, bool>(0)).unwrap_or(false));
    *search_index::lock(&shared.search.conn) = db;
    if empty {
        release_markers(shared);
    }
}

fn open_file(shared: &Shared, path: &Path) -> Option<Connection> {
    match sdb::open_at(path) {
        Ok(c) => Some(c),
        Err(sdb::OpenError::Rebuildable(why)) => {
            log_err(shared, "rebuilding search.db", why);
            match crate::db::remove_db_files(path) {
                Ok(()) => sdb::open_at(path).map_err(|e| log_err(shared, "search.db after a rebuild", e)).ok(),
                Err(e) => {
                    log_err(shared, "removing search.db", e);
                    None
                }
            }
        }
        Err(e) => {
            log_err(shared, "opening search.db", e);
            None
        }
    }
}

/// Starts the index worker (once): it runs queued jobs, then backfills, then sleeps until woken.
pub(crate) fn start(shared: &Arc<Shared>) {
    {
        let mut w = lock(&shared.search.work);
        if w.started || w.stop {
            return;
        }
        w.started = true;
    }
    let s = Arc::clone(shared);
    let spawned = std::thread::Builder::new().name("mv-search-index".into()).spawn(move || run(&s));
    match spawned {
        Ok(h) => *lock(&shared.search.handle) = Some(h),
        Err(e) => {
            lock(&shared.search.work).started = false;
            log_err(shared, "starting the index worker", e);
        }
    }
    // A Clear the last run did not finish (suspended, killed) runs now.
    if shared.read(crate::offline::discard_due).unwrap_or(false) {
        request_policy(shared, true);
    }
}

/// The engine is going away: the worker stops after its current job or chunk and is joined, and
/// `search.db` closes now. Joined, because the worker's `Arc<Shared>` would otherwise keep both
/// files open past the drop: `search.db` is locked EXCLUSIVE (the next engine on this directory
/// could not open it) and `mobile.db` would miss its closing checkpoint.
pub(crate) fn close(shared: &Shared) {
    lock(&shared.search.work).stop = true;
    shared.search.cv.notify_all();
    let handle = lock(&shared.search.handle).take();
    if let Some(h) = handle {
        if h.thread().id() != std::thread::current().id() {
            let _ = h.join();
        }
    }
    *search_index::lock(&shared.search.conn) = None;
}

/// The worker's background work, one unit per step: compare the settings, then the backfill (or
/// a replace pass), then the attachment sweep.
#[derive(Default)]
struct Background {
    checked: bool,
    backfill: Backfill,
    sweep: crate::search_attach::Sweep,
    compacted: bool,
    compact_after: Option<(String, String, u32)>,
    done: bool,
}

impl Background {
    fn step(&mut self, shared: &Shared) {
        if !self.checked {
            self.checked = true;
            match check_config(shared) {
                Ok(replace) => self.backfill = Backfill { replace, ..Backfill::default() },
                Err(e) => log_err(shared, "comparing the settings", e),
            }
        } else if !self.backfill.done {
            if let Err(e) = self.backfill.chunk(shared) {
                log_err(shared, "backfill", e);
                self.backfill.done = true;
            }
        } else if !self.compacted {
            self.compacted = !compact_batch(shared, &mut self.compact_after);
        } else if !self.sweep.done {
            if let Err(e) = self.sweep.step(shared) {
                log_err(shared, "attachment sweep", e);
                self.sweep.done = true;
            }
        } else {
            self.done = true;
        }
    }
}

fn run(shared: &Arc<Shared>) {
    crate::sync::background_qos();
    lock(&shared.search.stats).thread = Some(std::thread::current().id());
    let mut bg = Background::default();
    loop {
        let (job, rebuild, policy) = {
            let mut w = lock(&shared.search.work);
            w.busy = false;
            if w.stop || shared.is_closing() {
                return;
            }
            if w.policy {
                w.policy = false;
                w.busy = true;
                (None, false, Some(std::mem::take(&mut w.discard)))
            } else if w.rebuild {
                w.rebuild = false;
                w.wake = false;
                w.busy = true;
                (None, true, None)
            } else if let Some(j) = w.jobs.pop_front() {
                w.busy = true;
                (Some(j), false, None)
            } else if w.wake {
                w.wake = false;
                bg = Background::default();
                (None, false, None)
            } else if bg.done {
                // Under the work lock, so a wake or a rebuild asked now is never marked done.
                lock(&shared.search.stats).done = true;
                let _w = shared.search.cv.wait(w).unwrap_or_else(|p| p.into_inner());
                continue;
            } else {
                (None, false, None)
            }
        };
        if let Some(discard) = policy {
            crate::offline::apply_policy(shared, discard);
            continue;
        }
        if rebuild {
            rebuild_now(shared);
            bg = Background::default();
            continue;
        }
        match job {
            Some(Job::Index { account, folder, uids }) => index_uids(shared, &account, &folder, &uids),
            Some(Job::Reflag { account, folder, uids }) => reflag(shared, &account, &folder, &uids),
            Some(Job::Extract { account, folder, uid, section }) => crate::search_attach::extract_one(shared, &account, &folder, uid, &section),
            None => bg.step(shared),
        }
    }
}

/// Settings or Premium changed: the worker compares the settings again and sweeps attachments
/// again, after the unit it is on.
pub(crate) fn wake(shared: &Shared) {
    let mut w = lock(&shared.search.work);
    w.wake = true;
    lock(&shared.search.stats).done = false;
    drop(w);
    shared.search.cv.notify_all();
}

/// A part finished downloading (`attachments.rs`): the worker indexes its text when attachment
/// text is on and Premium is.
pub(crate) fn attachment_ready(shared: &Shared, account: &str, folder: &str, uid: u32, section: &str) {
    enqueue(shared, Job::Extract { account: account.into(), folder: folder.into(), uid, section: section.into() });
}

/// The settings as [`CONFIG`] spells them, from `mobile.db`.
fn config_now(shared: &Shared) -> Result<String, String> {
    let (b, a, images) = shared
        .read(|c| Ok((crate::settings::get_in(c, "searchIndexBodies")?, crate::settings::get_in(c, "searchIndexAttachments")?,
                       crate::settings::get_in(c, "searchIndexImageText")?)))
        .map_err(|e| e.to_string())?;
    let on = |v: Option<String>| if v.as_deref() == Some("false") { '0' } else { '1' };
    Ok(format!("b{}a{}i{}", on(b), on(a), on(images)))
}

/// Body words are indexed (`searchIndexBodies`, on unless turned off).
fn bodies_on(c: &Connection) -> rusqlite::Result<bool> {
    Ok(crate::settings::get_in(c, "searchIndexBodies")?.as_deref() != Some("false"))
}

/// One unit: the settings the index holds against the user's. Bodies switched, or attachment
/// or image text switched off (those records go now), starts a replace pass. In Index Only it
/// also asks again for the bodies the new terms need (markers keep their terms meanwhile). Returns whether one is due (also
/// one a restart cut short). A fresh index takes the settings as they are: the backfill builds
/// it so. An index from before the settings existed was built with bodies.
fn check_config(shared: &Shared) -> Result<bool, String> {
    let want = config_now(shared)?;
    let index_only = shared.read(|c| Ok(crate::offline::mode(c)? == "indexOnly")).unwrap_or(false);
    let guard = search_index::lock(&shared.search.conn);
    let Some(c) = guard.as_ref() else { return Ok(false) };
    let pending = sdb::meta_get_checked(c, REINDEX)?.as_deref() == Some("1");
    let held = match sdb::meta_get_checked(c, CONFIG)? {
        Some(v) => v,
        None => {
            let rows: i64 = c.query_row("SELECT count(*) FROM messages", [], |r| r.get(0)).map_err(|e| e.to_string())?;
            if rows == 0 {
                sdb::meta_set(c, CONFIG, &want)?;
                return Ok(pending);
            }
            "b1a1".to_string()
        }
    };
    if held == want {
        return Ok(pending);
    }
    let bodies_changed = held.get(..2) != want.get(..2);
    let bodies_back = index_only && held.starts_with("b0") && want.starts_with("b1");
    let attachments_off = held.contains("a1") && want.contains("a0");
    // Image text off forgets image records only: other parts are not read again.
    let images_off = !attachments_off && held.contains("i1") && want.contains("i0");
    // Index Only: a marker's terms are rewritten only from its body, so the messages whose
    // forgotten text is in their terms fetch it again.
    let refetch: Vec<(String, String, u32)> = if index_only && want.starts_with("b1") && !bodies_back && (attachments_off || images_off) {
        let mut st = c
            .prepare("SELECT DISTINCT m.account_id, m.vault_dir, m.uid FROM attachments a JOIN messages m ON m.id = a.message_row
                      WHERE a.state = 'ok' AND (?1 = 0 OR a.mime LIKE 'image/%')")
            .map_err(|e| e.to_string())?;
        let rows = st.query_map([images_off as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };
    let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
    if attachments_off {
        writer::forget_attachments(&tx)?;
    } else if images_off {
        tx.execute("DELETE FROM attachments WHERE mime LIKE 'image/%'", []).map_err(|e| e.to_string())?;
    }
    let replace = bodies_changed || attachments_off || images_off;
    if replace {
        tx.execute("DELETE FROM meta WHERE substr(key, 1, length(?1)) = ?1", [REINDEX_MARK]).map_err(|e| e.to_string())?;
        sdb::meta_set(&tx, REINDEX, "1")?;
    }
    sdb::meta_set(&tx, CONFIG, &want)?;
    tx.commit().map_err(|e| e.to_string())?;
    // `mobile.db` is written only after the search lock is let go.
    drop(guard);
    if bodies_back {
        // Body words were dropped while off: every marker's body is needed again.
        release_markers(shared);
    } else if !refetch.is_empty() {
        refetch_markers(shared, &refetch);
    }
    Ok(pending || replace)
}

/// SQL (`?1` account, `?2` folder, `?3` uid): an Index Only marker whose terms need its body
/// again. It stays a marker, so its terms are kept meanwhile; `last_access_ms` -1 makes the
/// downloader fetch it (body.rs `prefetch`, `offline::left`), and the copy replaces it.
pub(crate) const REFETCH_MARKER: &str = "UPDATE bodies SET last_access_ms = -1
    WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND bytes = 0 AND parts_json IS NULL AND html IS NULL AND text IS NULL";

/// [`REFETCH_MARKER`] for index rows `(account, vault_dir, uid)`, mapped back to `mobile.db`'s folders.
fn refetch_markers(shared: &Shared, wanted: &[(String, String, u32)]) {
    let wanted: std::collections::HashSet<&(String, String, u32)> = wanted.iter().collect();
    let markers = shared.read(|c| {
        let mut st = c.prepare("SELECT account_id, folder, uid FROM bodies WHERE bytes = 0 AND parts_json IS NULL AND html IS NULL AND text IS NULL")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? as u32)))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    });
    let markers: Vec<(String, String, u32)> = match markers {
        Ok(m) => m.into_iter().filter(|(a, f, u)| wanted.contains(&(a.clone(), text::vault_dir_name(f), *u))).collect(),
        Err(e) => return log_err(shared, "reading body markers", e),
    };
    for chunk in markers.chunks(CHUNK) {
        let out = shared.write(|c| {
            for (a, f, u) in chunk {
                c.execute(REFETCH_MARKER, (a, f, *u as i64))?;
            }
            Ok(())
        });
        if let Err(e) = out {
            return log_err(shared, "marking bodies to fetch again", e);
        }
    }
    crate::offline::wake(shared);
}

/// `mobile.search.rebuild`'s work, on the worker: `search.db` deleted and made again (one unit
/// under the search lock: a new file is empty), then the backfill fills it.
fn rebuild_now(shared: &Shared) {
    let Some(path) = shared.search.path.get() else { return };
    let mut guard = search_index::lock(&shared.search.conn);
    *guard = None;
    if let Err(e) = crate::db::remove_db_files(path) {
        log_err(shared, "removing search.db", e);
    }
    *guard = open_file(shared, path);
    drop(guard);
    // FTS is the only copy of indexed terms in Index Only. A new search.db
    // needs fresh input. Release only markers, never good cached bodies.
    release_markers(shared);
}

fn enqueue(shared: &Shared, job: Job) {
    lock(&shared.search.work).jobs.push_back(job);
    shared.search.cv.notify_all();
}

/// A tap's index work: next for the worker, after the unit it is on.
fn enqueue_first(shared: &Shared, job: Job) {
    lock(&shared.search.work).jobs.push_front(job);
    shared.search.cv.notify_all();
}

// ── Building docs ───────────────────────────────────────────────────────────

/// A `mobile.db` message row as the index needs it; `seen`/`flagged` are the effective values (a
/// local override, else the server's).
#[derive(Clone, Debug, Default)]
pub(crate) struct MessageRow {
    pub(crate) uid: u32,
    pub(crate) subject: String,
    pub(crate) from_name: String,
    pub(crate) from_address: String,
    pub(crate) date_ms: i64,
    pub(crate) message_id: String,
    pub(crate) to_json: String,
    pub(crate) has_attachments: bool,
    pub(crate) seen: bool,
    pub(crate) flagged: bool,
    pub(crate) answered: bool,
}

/// An address as core's index spells it: `Name <addr>`, or the bare address.
fn addr_text(v: &Value) -> String {
    let address = v.get("address").and_then(Value::as_str).unwrap_or("");
    match v.get("name").and_then(Value::as_str) {
        Some(name) if !name.is_empty() => format!("{name} <{address}>"),
        _ => address.to_string(),
    }
}

fn addr_list(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(l)) => l.iter().map(addr_text).filter(|a| !a.is_empty()).collect(),
        Some(one @ Value::Object(_)) => Some(addr_text(one)).filter(|a| !a.is_empty()).into_iter().collect(),
        _ => Vec::new(),
    }
}

/// The index doc of one row: subject, sender, recipients (`to_json` plus `thread_json.cc`), the
/// body text when one is cached (else empty: header terms only). `row_json` is `"{}"` (results
/// are read back from `mobile.db`) and no attachment candidates: the phone records attachment
/// text itself, part by part, once a part is downloaded (`search_attach.rs`).
pub(crate) fn doc_of(row: &MessageRow, thread: &Value, body_text: &str) -> IndexDoc {
    let to: Value = serde_json::from_str(&row.to_json).unwrap_or(Value::Null);
    let mut to_addrs = addr_list(Some(&to));
    to_addrs.extend(addr_list(thread.get("cc")));
    let from = json!({ "name": row.from_name, "address": row.from_address });
    let mut addrs: Vec<String> = Some(addr_text(&from)).filter(|a| !a.is_empty()).into_iter().collect();
    addrs.extend(to_addrs.iter().cloned());
    addrs.extend(addr_list(thread.get("replyTo")));
    IndexDoc {
        message_id: Some(row.message_id.clone()).filter(|m| !m.is_empty()),
        // Unix seconds; a row with no date is dated by the writer (now), never 1970.
        date_utc: (row.date_ms > 0).then(|| row.date_ms.div_euclid(1000)),
        from_addr: row.from_address.clone(),
        from_name: row.from_name.clone(),
        addrs,
        to_addrs,
        subject: row.subject.clone(),
        body_text: body_text.to_string(),
        has_attachments: row.has_attachments,
        row_json: "{}".into(),
        attachment_candidates: Vec::new(),
    }
}

/// Index flags from the effective read and starred state and the server's answered flag (`R`,
/// which a saved view's `answered` condition reads).
pub(crate) fn flag_letters(seen: bool, flagged: bool, answered: bool) -> Vec<String> {
    let mut out = Vec::new();
    if seen {
        out.push("S".to_string());
    }
    if flagged {
        out.push("F".to_string());
    }
    if answered {
        out.push("R".to_string());
    }
    out
}

/// The text the index reads of a cached body: the text part, else the html's text.
fn body_text(html: Option<&str>, text_part: Option<&str>) -> String {
    match text_part.filter(|t| !t.trim().is_empty()) {
        Some(t) => t.to_string(),
        None => html.map(text::html_to_text).unwrap_or_default(),
    }
}

pub(crate) struct Doc {
    uid: u32,
    doc: IndexDoc,
    flags: Vec<String>,
    pub(crate) keep_terms: bool,
    has_copy: bool,
}

/// The docs of `uids` (rows that exist), read fresh from `mobile.db` with their cached body
/// (none with `searchIndexBodies` off).
pub(crate) fn read_docs(shared: &Shared, account: &str, folder: &str, uids: &[u32]) -> Result<Vec<Doc>, EngineError> {
    let mut out = Vec::with_capacity(uids.len());
    for chunk in uids.chunks(CHUNK) {
        let list = crate::sync::uid_list(chunk);
        let (bodies, rows) = shared.read(|c| {
            let bodies = bodies_on(c)?;
            let mut st = c.prepare(&format!(
                "SELECT m.uid, m.subject, m.from_name, m.from_address, m.date_ms, m.message_id, m.to_json, m.thread_json,
                        m.has_attachments, COALESCE(m.local_seen, m.seen), COALESCE(m.local_flagged, m.flagged), b.html, b.text,
                        m.answered, b.bytes = 0 AND b.parts_json IS NULL AND b.html IS NULL AND b.text IS NULL, b.parts_json IS NOT NULL
                 FROM messages m LEFT JOIN bodies b ON b.account_id = m.account_id AND b.folder = m.folder AND b.uid = m.uid
                 WHERE m.account_id = ?1 AND m.folder = ?2 AND m.uid IN ({list})"
            ))?;
            let rows = st
                .query_map((account, folder), |r| {
                    Ok((
                        MessageRow {
                            uid: r.get::<_, i64>(0)? as u32,
                            subject: r.get(1)?,
                            from_name: r.get(2)?,
                            from_address: r.get(3)?,
                            date_ms: r.get(4)?,
                            message_id: r.get(5)?,
                            to_json: r.get(6)?,
                            has_attachments: r.get::<_, i64>(8)? != 0,
                            seen: r.get::<_, i64>(9)? != 0,
                            flagged: r.get::<_, i64>(10)? != 0,
                            answered: r.get::<_, i64>(13)? != 0,
                        },
                        r.get::<_, String>(7)?,
                        r.get::<_, Option<String>>(11)?,
                        r.get::<_, Option<String>>(12)?,
                        r.get::<_, Option<bool>>(14)?.unwrap_or(false),
                        r.get::<_, bool>(15)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((bodies, rows))
        })?;
        for (row, thread, html, text_part, marker, has_copy) in rows {
            let thread: Value = serde_json::from_str(&thread).unwrap_or(Value::Null);
            let body = if bodies { body_text(html.as_deref(), text_part.as_deref()) } else { String::new() };
            out.push(Doc { uid: row.uid, has_copy, keep_terms: bodies && marker, flags: flag_letters(row.seen, row.flagged, row.answered), doc: doc_of(&row, &thread, &body) });
        }
    }
    Ok(out)
}

/// Writes `docs` in transactions of at most [`CHUNK`] rows. With `only_missing`, a uid the index
/// already holds is left as it is (the backfill never replaces a fuller doc). `mark` is a `meta`
/// key and value written in the last transaction (the backfill's progress). Returns how many rows
/// were written.
pub(crate) fn write_docs(c: &Connection, account: &str, folder: &str, docs: &[Doc], only_missing: bool, mark: Option<(&str, &str)>) -> Result<usize, String> {
    let vault_dir = text::vault_dir_name(folder);
    let mut n = 0;
    let chunks: Vec<&[Doc]> = if docs.is_empty() { vec![docs] } else { docs.chunks(CHUNK).collect() };
    let last = chunks.len() - 1;
    for (i, chunk) in chunks.into_iter().enumerate() {
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        for d in chunk {
            if only_missing || d.keep_terms {
                let held = tx
                    .prepare_cached("SELECT 1 FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3")
                    .and_then(|mut st| st.query_row((account, &vault_dir, d.uid), |_| Ok(())).optional())
                    .map_err(|e| e.to_string())?;
                if held.is_some() {
                    if d.keep_terms && !only_missing {
                        writer::set_flags(&tx, account, folder, d.uid, &d.flags)?;
                    }
                    continue;
                }
            }
            writer::index_doc(&tx, account, folder, d.uid, &d.doc, &d.flags)?;
            n += 1;
        }
        if let (true, Some((key, value))) = (i == last, mark) {
            sdb::meta_set(&tx, key, value)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(n)
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/// (Re)indexes the rows of `uids` as `mobile.db` now holds them, cached body included, so a
/// header write never wipes body terms. Waits for the search lock: for the sync worker, the
/// replay worker and the index worker, never a tap.
pub(crate) fn index_uids(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if uids.is_empty() {
        return;
    }
    let docs = match read_docs(shared, account, folder, uids) {
        Ok(d) => d,
        Err(e) => return log_err(shared, "reading rows to index", e),
    };
    {
        let guard = search_index::lock(&shared.search.conn);
        let Some(c) = guard.as_ref() else { return };
        if let Err(e) = write_docs(c, account, folder, &docs, false, None) {
            return log_err(shared, "indexing rows", e);
        }
    }
    // A header can be indexed while the downloader is adding a body. Only
    // compact copies we actually read, leaving later arrivals for their pass.
    let copies: Vec<_> = docs.iter().filter(|d| d.has_copy).map(|d| d.uid).collect();
    if !copies.is_empty() {
        compact_indexed(shared, account, folder, &copies);
    }
}

// Index Only keeps one zero-byte marker per downloaded UID. A marker prevents
// the downloader from fetching the same body forever, but body::cached treats
// it as a miss. Only release the full copy after a successful index commit.
fn compact_indexed(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if !shared.read(|c| Ok(crate::offline::mode(c)? == "indexOnly")).unwrap_or(false) {
        return;
    }
    let out = shared.write(|c| {
        if crate::offline::mode(c)? != "indexOnly" { return Ok(0); }
        c.execute(
            &format!("UPDATE bodies SET html=NULL, text=NULL, parts_json=NULL, bytes=0
                      WHERE account_id=?1 AND folder=?2 AND uid IN ({}) AND parts_json IS NOT NULL", crate::sync::uid_list(uids)),
            (account, folder),
        )
    });
    if let Err(e) = out { log_err(shared, "releasing indexed bodies", e); }
}

fn release_markers(shared: &Shared) {
    if shared.read(crate::offline::mode).ok().as_deref() != Some("indexOnly") { return; }
    match shared.write(|c| c.execute("DELETE FROM bodies WHERE parts_json IS NULL AND html IS NULL AND text IS NULL AND bytes=0", [])) {
        Ok(_) => crate::offline::wake(shared),
        Err(e) => log_err(shared, "releasing body markers", e),
    }
}

// Switching an existing installation to Index Only and resuming a cut-short
// conversion both take the same bounded steps as normal background indexing.
fn compact_batch(shared: &Shared, after: &mut Option<(String, String, u32)>) -> bool {
    let todo = shared.read(|c| {
        if crate::offline::mode(c)? != "indexOnly" { return Ok(Vec::new()); }
        let mut st = c.prepare("SELECT account_id, folder, uid FROM bodies WHERE parts_json IS NOT NULL
            AND (account_id, folder, uid) > (?1,?2,?3) ORDER BY account_id, folder, uid LIMIT 50")?;
        let rows = st.query_map(after.clone().unwrap_or_default(), |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u32>(2)?)))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    });
    let Ok(rows) = todo else { return false };
    if rows.is_empty() || search_index::lock(&shared.search.conn).is_none() {
        return false;
    }
    *after = rows.last().cloned();
    let mut groups = HashMap::<_, Vec<u32>>::new();
    for (account, folder, uid) in rows { groups.entry((account, folder)).or_default().push(uid); }
    for ((account, folder), uids) in groups {
        index_uids(shared, &account, &folder, &uids);
    }
    true
}

/// [`index_uids`] for a tap (a body just opened): the index worker does it next; the tap writes
/// nothing.
pub(crate) fn index_uids_for_tap(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if !uids.is_empty() {
        enqueue_first(shared, Job::Index { account: account.into(), folder: folder.into(), uids: uids.to_vec() });
    }
}

/// [`index_uids`] for a sync pass: now when the lock is free, else the worker does it.
pub(crate) fn index_uids_soon(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    let docs = match read_docs(shared, account, folder, uids) {
        Ok(d) => d,
        Err(e) => return log_err(shared, "reading rows to index", e),
    };
    match shared.search.conn.try_lock() {
        Ok(guard) => write_now(shared, guard.as_ref(), account, folder, &docs),
        Err(std::sync::TryLockError::Poisoned(p)) => write_now(shared, p.into_inner().as_ref(), account, folder, &docs),
        Err(std::sync::TryLockError::WouldBlock) => {
            enqueue(shared, Job::Index { account: account.into(), folder: folder.into(), uids: uids.to_vec() })
        }
    }
}

fn write_now(shared: &Shared, c: Option<&Connection>, account: &str, folder: &str, docs: &[Doc]) {
    if let Some(c) = c {
        if let Err(e) = write_docs(c, account, folder, docs, false, None) {
            log_err(shared, "indexing rows", e);
        }
    }
}

/// The effective flags of `uids` as `mobile.db` now holds them (rows that exist).
fn read_flags(shared: &Shared, account: &str, folder: &str, uids: &[u32]) -> Result<Vec<(u32, Vec<String>)>, EngineError> {
    let mut out = Vec::with_capacity(uids.len());
    for chunk in uids.chunks(CHUNK) {
        let list = crate::sync::uid_list(chunk);
        let rows = shared.read(|c| {
            let mut st = c.prepare(&format!(
                "SELECT uid, COALESCE(local_seen, seen), COALESCE(local_flagged, flagged), answered
                 FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid IN ({list})"
            ))?;
            let rows = st
                .query_map((account, folder), |r| {
                    Ok((r.get::<_, i64>(0)? as u32, r.get::<_, i64>(1)? != 0, r.get::<_, i64>(2)? != 0, r.get::<_, i64>(3)? != 0))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;
        out.extend(rows.into_iter().map(|(uid, seen, flagged, answered)| (uid, flag_letters(seen, flagged, answered))));
    }
    Ok(out)
}

fn write_flags(c: &Connection, account: &str, folder: &str, flags: &[(u32, Vec<String>)]) -> Result<(), String> {
    for chunk in flags.chunks(CHUNK) {
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        for (uid, f) in chunk {
            writer::set_flags(&tx, account, folder, *uid, f)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Copies the effective flags of `uids` into the index, keeping every search term (never
/// `index_doc`, which would drop the body's). Waits for the search lock.
pub(crate) fn reflag(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if uids.is_empty() {
        return;
    }
    let flags = match read_flags(shared, account, folder, uids) {
        Ok(f) => f,
        Err(e) => return log_err(shared, "reading flags", e),
    };
    if let Some(c) = search_index::lock(&shared.search.conn).as_ref() {
        if let Err(e) = write_flags(c, account, folder, &flags) {
            log_err(shared, "writing flags", e);
        }
    }
}

/// [`reflag`] for a tap (an action applied): the index worker does it next; the tap writes
/// nothing.
pub(crate) fn reflag_soon(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if !uids.is_empty() {
        enqueue_first(shared, Job::Reflag { account: account.into(), folder: folder.into(), uids: uids.to_vec() });
    }
}

/// Removes from the index those of `uids` whose `mobile.db` row is gone (a delete that kept a row
/// some journaled action names leaves it indexed).
pub(crate) fn forget_gone(shared: &Shared, account: &str, folder: &str, uids: &[u32]) {
    if uids.is_empty() {
        return;
    }
    let held = match read_flags(shared, account, folder, uids) {
        Ok(f) => f.into_iter().map(|(u, _)| u).collect::<std::collections::HashSet<u32>>(),
        Err(e) => return log_err(shared, "reading removed rows", e),
    };
    let gone: Vec<u32> = uids.iter().copied().filter(|u| !held.contains(u)).collect();
    if let Some(c) = search_index::lock(&shared.search.conn).as_ref() {
        for chunk in gone.chunks(CHUNK) {
            let out = c.unchecked_transaction().map_err(|e| e.to_string()).and_then(|tx| {
                for uid in chunk {
                    writer::forget(&tx, account, folder, *uid)?;
                }
                tx.commit().map_err(|e| e.to_string())
            });
            if let Err(e) = out {
                return log_err(shared, "forgetting rows", e);
            }
        }
    }
}

fn mark_key(account: &str, folder: &str) -> String {
    format!("{MARK}{account}\n{folder}")
}

/// Removes a folder's messages from the index (its rows were wiped: UIDVALIDITY reset, folder
/// gone) and its backfill mark.
pub(crate) fn forget_folder(shared: &Shared, account: &str, folder: &str) {
    if let Some(c) = search_index::lock(&shared.search.conn).as_ref() {
        let out = writer::forget_folder(c, account, folder).and_then(|()| {
            c.execute("DELETE FROM meta WHERE key IN (?1, ?2)", [mark_key(account, folder), format!("{REINDEX_MARK}{account}\n{folder}")])
                .map(|_| ())
                .map_err(|e| e.to_string())
        });
        if let Err(e) = out {
            log_err(shared, "forgetting a folder", e);
        }
    }
}

/// Removes every message of an account from the index, and its backfill marks. Run after its
/// rows left `mobile.db`. Goes by the folders the index itself holds, so a folder only the index
/// still knows goes too.
pub(crate) fn forget_account(shared: &Shared, account: &str) {
    if let Some(c) = search_index::lock(&shared.search.conn).as_ref() {
        let out = (|| -> Result<(), String> {
            let dirs: Vec<String> = {
                let mut st = c.prepare("SELECT DISTINCT vault_dir FROM messages WHERE account_id = ?1").map_err(|e| e.to_string())?;
                let rows = st.query_map([account], |r| r.get(0)).map_err(|e| e.to_string())?;
                rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
            };
            for dir in dirs {
                // `vault_dir_name` of a sanitized name is the name itself.
                writer::forget_folder(c, account, &dir)?;
            }
            for prefix in [MARK, REINDEX_MARK] {
                c.execute("DELETE FROM meta WHERE substr(key, 1, length(?1)) = ?1", [format!("{prefix}{account}\n")]).map_err(|e| e.to_string())?;
            }
            Ok(())
        })();
        if let Err(e) = out {
            log_err(shared, "forgetting an account", e);
        }
    }
}

// ── Backfill ────────────────────────────────────────────────────────────────

/// Indexes rows `mobile.db` holds and the index does not (rows synced before `search.db` existed,
/// or before a rebuild), folder by folder in uid order, [`CHUNK`] rows at a time. Each folder's
/// progress is a mark in `search.db` `meta`, so a run cut short resumes where it stopped. A
/// replace pass (`replace`: the settings changed) writes every row again the same way, with its
/// own marks, and clears [`REINDEX`] at its end.
#[derive(Default)]
struct Backfill {
    /// Folders still to look at; `None` until the first chunk lists them.
    folders: Option<VecDeque<(String, String)>>,
    done: bool,
    replace: bool,
}

impl Backfill {
    /// One chunk of the current folder (the search lock is held for the write only).
    fn chunk(&mut self, shared: &Shared) -> Result<(), String> {
        if self.folders.is_none() {
            let list: Vec<(String, String)> = shared
                .read(|c| {
                    let mut st = c.prepare("SELECT DISTINCT account_id, folder FROM messages ORDER BY account_id, folder")?;
                    let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .map_err(|e| e.to_string())?;
            self.folders = Some(list.into());
        }
        let Some((account, folder)) = self.folders.as_ref().and_then(|f| f.front().cloned()) else {
            self.done = true;
            if self.replace {
                let guard = search_index::lock(&shared.search.conn);
                if let Some(c) = guard.as_ref() {
                    let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
                    tx.execute("DELETE FROM meta WHERE substr(key, 1, length(?1)) = ?1", [REINDEX_MARK]).map_err(|e| e.to_string())?;
                    sdb::meta_set(&tx, REINDEX, "0")?;
                    tx.commit().map_err(|e| e.to_string())?;
                }
            }
            return Ok(());
        };
        let key = if self.replace { format!("{REINDEX_MARK}{account}\n{folder}") } else { mark_key(&account, &folder) };
        let mark: Option<i64> = {
            let guard = search_index::lock(&shared.search.conn);
            let Some(c) = guard.as_ref() else {
                self.done = true;
                return Ok(());
            };
            sdb::meta_get_checked(c, &key)?.and_then(|v| v.parse().ok())
        };
        let uids: Vec<u32> = shared
            .read(|c| {
                let mut st = c.prepare_cached(
                    "SELECT uid FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid > ?3 ORDER BY uid LIMIT ?4",
                )?;
                let rows = st
                    .query_map((&account, &folder, mark.unwrap_or(-1), CHUNK as i64), |r| r.get::<_, i64>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows.into_iter().map(|u| u as u32).collect())
            })
            .map_err(|e| e.to_string())?;
        if uids.len() < CHUNK {
            if let Some(f) = self.folders.as_mut() {
                f.pop_front();
            }
        }
        let Some(top) = uids.last().copied() else {
            return Ok(());
        };
        let docs = read_docs(shared, &account, &folder, &uids).map_err(|e| e.to_string())?;
        let written = {
            let guard = search_index::lock(&shared.search.conn);
            let Some(c) = guard.as_ref() else {
                self.done = true;
                return Ok(());
            };
            write_docs(c, &account, &folder, &docs, !self.replace, Some((&key, &top.to_string())))?
        };
        if written > 0 {
            let mut st = lock(&shared.search.stats);
            st.chunks += 1;
            st.max_rows = st.max_rows.max(written);
            st.rows += written as u64;
        }
        Ok(())
    }
}

// ── mobile.search.local ─────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalParams {
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    folder: Option<String>,
    query: String,
    /// Index hits already read (the previous page's `cursor`).
    #[serde(default)]
    cursor: Option<u64>,
    /// Desktop's search filters (its Search Filters panel): the sender's name or address, a date
    /// range in unix seconds (inclusive), messages with attachments, starred messages.
    #[serde(default)]
    sender: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    unread: bool,
    #[serde(default)]
    exclude: Vec<String>,
    /// Field values are narrowed by the workspace after loading the index rows.
    #[serde(default)]
    field_filter: bool,
    #[serde(default)]
    date_from: Option<i64>,
    #[serde(default)]
    date_to: Option<i64>,
    #[serde(default)]
    has_attachments: bool,
    #[serde(default)]
    starred: bool,
}

impl LocalParams {
    /// Whether a filter is on: then a query without words still searches.
    fn filtered(&self) -> bool {
        self.sender.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.subject.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.to.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.unread
            || !self.exclude.is_empty()
            || self.field_filter
            || self.date_from.is_some()
            || self.date_to.is_some()
            || self.has_attachments
            || self.starred
    }
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// `mobile.search.local {accountId?, folder?, query, cursor?, sender?, dateFrom?, dateTo?,
/// hasAttachments?, starred?}` -> `{rows, cursor}`: list rows (plus
/// `accountId` and `folder`) whose message matches `query` as desktop matches it (core's query
/// parser and index), newest first, across every account unless one is named. `cursor` is null
/// at the end. A page reads [`PAGE`] index hits; a hit whose row is gone or deleted locally is
/// dropped, so a page can hold fewer rows than that with more to come.
///
/// Desktop's `tag:Name` terms narrow the hits to messages carrying every named tag (`tags.rs`); a
/// tag nobody has finds nothing, and a query of tag terms alone lists every message carrying them
/// (from `mobile.db`, without the index), [`PAGE`] rows a page.
pub(crate) fn local(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let mut p: LocalParams = parse(params)?;
    let shared = engine.shared();
    let offset = p.cursor.unwrap_or(0) as usize;
    // A filter alone searches (desktop's panel with the box empty); no words and no filter, nothing.
    if p.query.trim().is_empty() && !p.filtered() {
        return Ok(json!({ "rows": [], "cursor": null }));
    }
    let (rest, tag_ids) = crate::tags::narrow(shared, &p.query)?;
    let Some(tag_ids) = tag_ids else {
        return Ok(json!({ "rows": [], "cursor": null }));
    };
    if !tag_ids.is_empty() {
        p.query = rest;
        if p.query.is_empty() && !p.filtered() {
            return tagged_page(engine, &p, &tag_ids, offset);
        }
    }
    // Every account's folder paths, to map an index folder name back to the folder.
    let folders = folder_paths(engine)?;
    let accounts: Vec<String> = match &p.account_id {
        Some(a) => vec![a.clone()],
        None => {
            let mut all: Vec<String> = folders.iter().map(|(a, _)| a.clone()).collect();
            all.dedup();
            all
        }
    };
    if accounts.is_empty() {
        return Ok(json!({ "rows": [], "cursor": null }));
    }
    let req = query::SearchRequest {
        account_id: accounts[0].clone(),
        account_ids: if accounts.len() > 1 { accounts.clone() } else { Vec::new() },
        query: p.query.clone(),
        mailboxes: p.folder.clone().map(|f| vec![f]),
        limit: Some(PAGE),
        offset,
        sender: p.sender.clone().filter(|s| !s.trim().is_empty()),
        subject: p.subject.clone(),
        // A blank `to` would match every address.
        to_any: p.to.clone().filter(|s| !s.trim().is_empty()).into_iter().collect(),
        unread: p.unread.then_some(true),
        exclude_terms: p.exclude.clone(),
        date_from: p.date_from,
        date_to: p.date_to,
        has_attachments: p.has_attachments,
        starred: p.starred.then_some(true),
        ..Default::default()
    };
    let page = {
        let guard = search_index::lock(&shared.search.conn);
        let Some(c) = guard.as_ref() else {
            return Err(RpcError::SearchUnavailable);
        };
        query::search(c, &req).map_err(internal)?
    };
    let rows = join_back(engine, &folders, &page.hits)?;
    let rows = if tag_ids.is_empty() { rows } else { keep_tagged(engine, rows, &tag_ids)? };
    let next = offset + page.hits.len();
    let cursor = if page.hits.is_empty() || next as u64 >= page.total { Value::Null } else { json!(next) };
    Ok(json!({ "rows": rows, "cursor": cursor }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerParams {
    account_id: String,
    folder: String,
    query: String,
    #[serde(default)]
    sender: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    unread: bool,
    #[serde(default)]
    starred: bool,
    #[serde(default)]
    exclude: Vec<String>,
    /// Seconds, both inclusive, as `mobile.search.local`'s.
    #[serde(default)]
    date_from: Option<i64>,
    #[serde(default)]
    date_to: Option<i64>,
    #[serde(default)]
    has_attachments: bool,
    /// Names the search this folder belongs to, for [`cancel`].
    #[serde(default)]
    search_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelParams {
    search_id: String,
}

/// `mobile.search.cancel {searchId}` -> `{cancelled}`: ends the server searches `searchId` runs
/// now, each giving up its request at once, and answers how many there were.
pub(crate) fn cancel(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CancelParams = parse(params)?;
    let asking = lock(&engine.shared().search.asking);
    let stops: Vec<_> = asking.iter().filter(|(id, _)| *id == p.search_id).collect();
    stops.iter().for_each(|(_, stop)| stop.notify_one());
    Ok(json!({ "cancelled": stops.len() }))
}

/// The UTC day of `secs`, `shift` days on, as `ServerSearch` takes it.
fn utc_day(secs: i64, shift: i64) -> String {
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400) + shift);
    format!("{y:04}-{m:02}-{d:02}")
}

/// `mobile.search.server {accountId, folder, query, searchId?, sender?, subject?, to?, unread?,
/// starred?, exclude?, dateFrom?, dateTo?, hasAttachments?}` -> `{rows}`: asks the account's server to
/// search `folder` (the whole folder, not the sync window), stores the messages it names in
/// `mobile.db` (those older than the window marked `out_of_window_ms`, see `sync::store_found`),
/// indexes them, and answers them as list rows (the shape of `mobile.search.local`'s, newest
/// first). The viewer, actions and attachments work on them like on any row. Blocks the calling
/// thread for the network, as a body open does.
pub(crate) fn server(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ServerParams = parse(params)?;
    let shared = engine.shared();
    // The server compares whole days in a zone of its own: a day wider on each side, and the page
    // keeps the exact range.
    let since = p.date_from.map(|s| utc_day(s, -1));
    let before = p.date_to.map(|s| utc_day(s, 2));
    let search = ServerSearch {
        query: Some(&p.query),
        from: p.sender.as_deref(),
        to: p.to.as_deref(),
        subject: p.subject.as_deref(),
        since: since.as_deref(),
        before: before.as_deref(),
        unseen: p.unread,
        flagged: p.starred,
        has_attachments: p.has_attachments,
        exclude: &p.exclude,
    };
    // Attachments alone: JMAP and Graph can be asked, an IMAP backend answers nothing.
    if search.criteria().is_empty() && !search.has_attachments {
        return Ok(json!({ "rows": [] }));
    }
    let Some(folder) = crate::sync::folder_path(shared, &p.account_id, &p.folder).map_err(internal)? else {
        return Err(RpcError::Invalid("unknown folder".into()));
    };
    let validity: Option<i64> = shared
        .read(|c| c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (&p.account_id, &folder), |r| r.get(0)))
        .map_err(internal)?;
    let stop = Arc::new(tokio::sync::Notify::new());
    lock(&shared.search.asking).push((p.search_id.clone(), Arc::clone(&stop)));
    let found = crate::net::with_stop(Arc::clone(&stop), || {
        let mut backend = crate::backend::open(shared, &p.account_id)?;
        let headers = backend.search(&crate::backend::FolderRow::new(&folder, validity), &search, SERVER_SEARCH_LIMIT);
        // Signs out.
        drop(backend);
        crate::sync::store_found(shared, &p.account_id, &folder, &headers?)
    });
    lock(&shared.search.asking).retain(|(_, s)| !Arc::ptr_eq(s, &stop));
    let uids = match found {
        Ok(u) => u,
        Err(crate::sync::Fail::Gone) => return Err(RpcError::Invalid("unknown account".into())),
        Err(crate::sync::Fail::Closing) => return Err(RpcError::Internal("the engine is closing".into())),
        Err(crate::sync::Fail::Code(code, _)) => {
            // The code only: a server's text (an IMAP BAD) can echo the command, and so the query.
            shared.log(&format!("[search] server search {} {}: {}", p.account_id, folder, code.as_str()));
            return Err(RpcError::Internal(code.as_str().into()));
        }
    };
    let cols = crate::rpc::ROW_COLUMNS;
    let rows: Vec<Value> = engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT {cols} FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND COALESCE(local_deleted, 0) = 0"
            ))?;
            let mut out = Vec::with_capacity(uids.len());
            for uid in &uids {
                if let Some(mut row) = st.query_row((&p.account_id, &folder, *uid as i64), crate::rpc::row_json).optional()? {
                    row["accountId"] = json!(p.account_id);
                    row["folder"] = json!(folder);
                    out.push(row);
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    Ok(json!({ "rows": rows }))
}

/// `mobile.search.status {}` -> `{available, state: "indexing"|"idle", indexed, total,
/// attachments, sizeBytes}`: messages the index holds, messages on the phone, attachment parts
/// with searchable text, and the size of `search.db` with its WAL. `available` false (and zero
/// counts) when `search.db` could not be opened. Waits for the search lock: at most one unit.
pub(crate) fn status(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let total: i64 = engine.read(|c| c.query_row("SELECT count(*) FROM messages", [], |r| r.get(0))).map_err(internal)?;
    let counts = {
        let guard = search_index::lock(&shared.search.conn);
        match guard.as_ref() {
            Some(c) => {
                let indexed: i64 = c.query_row("SELECT count(*) FROM messages", [], |r| r.get(0)).map_err(internal)?;
                Some((indexed, writer::attachment_counts(c).map_err(internal)?))
            }
            None => None,
        }
    };
    let size: u64 = shared
        .search
        .path
        .get()
        .map(|p| {
            ["", "-wal"].iter().filter_map(|s| std::fs::metadata(format!("{}{s}", p.to_string_lossy())).ok()).map(|m| m.len()).sum()
        })
        .unwrap_or(0);
    let busy = {
        let w = lock(&shared.search.work);
        w.busy || w.rebuild || w.policy || w.wake || !w.jobs.is_empty() || !lock(&shared.search.stats).done
    };
    let (available, indexed, attachments) = match counts {
        Some((i, a)) => (true, i, a),
        None => (false, 0, 0),
    };
    Ok(json!({
        "available": available,
        "state": if available && busy { "indexing" } else { "idle" },
        "indexed": indexed,
        "total": total,
        "attachments": attachments,
        "imageTextSupported": crate::search_attach::IMAGE_SUPPORT,
        "sizeBytes": size,
    }))
}

/// `mobile.search.rebuild {}` -> `{ok: true}` at once: the index worker deletes `search.db`,
/// makes it again and indexes every row from `mobile.db` (bodies and attachment text as the
/// settings say), after the unit it is on. Search answers from what is indexed meanwhile.
pub(crate) fn rebuild(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    request_rebuild(engine.shared());
    Ok(json!({ "ok": true }))
}

pub(crate) fn request_rebuild(shared: &Shared) {
    let mut w = lock(&shared.search.work);
    w.rebuild = true;
    lock(&shared.search.stats).done = false;
    drop(w);
    shared.search.cv.notify_all();
}

/// The download mode changed or Clear ran (`discard`): the worker runs `offline::apply_policy`
/// (bulk deletes and directory removal) after the unit it is on, never the caller's thread.
pub(crate) fn request_policy(shared: &Shared, discard: bool) {
    let mut w = lock(&shared.search.work);
    w.policy = true;
    w.discard |= discard;
    lock(&shared.search.stats).done = false;
    drop(w);
    shared.search.cv.notify_all();
}

/// A query of tag terms alone: every row (in the account and folder, when named) carrying every
/// tag, newest first, [`PAGE`] a page from `offset`.
fn tagged_page(engine: &Engine, p: &LocalParams, tag_ids: &[String], offset: usize) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts: Vec<String> = match &p.account_id {
        Some(a) => vec![a.clone()],
        None => engine
            .read(|c| {
                let mut st = c.prepare_cached("SELECT id FROM accounts ORDER BY id")?;
                let rows = st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .map_err(internal)?,
    };
    let all = crate::tags::tagged_rows(shared, &accounts, p.folder.as_deref(), tag_ids)?;
    let page: Vec<&crate::tags::Tagged> = all.iter().skip(offset).take(PAGE).collect();
    let cols = crate::rpc::ROW_COLUMNS;
    let rows: Vec<Value> = engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {cols} FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3"))?;
            let mut out = Vec::with_capacity(page.len());
            for t in &page {
                if let Some(mut row) = st.query_row((&t.account_id, &t.folder, t.uid as i64), crate::rpc::row_json).optional()? {
                    row["accountId"] = json!(t.account_id);
                    row["folder"] = json!(t.folder);
                    out.push(row);
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    let next = offset + page.len();
    let cursor = if next >= all.len() { Value::Null } else { json!(next) };
    Ok(json!({ "rows": rows, "cursor": cursor }))
}

/// The search rows whose message carries every one of `tag_ids`.
fn keep_tagged(engine: &Engine, rows: Vec<Value>, tag_ids: &[String]) -> Result<Vec<Value>, RpcError> {
    let items: Vec<crate::tags::Item> = rows
        .iter()
        .map(|r| crate::tags::Item {
            account_id: r["accountId"].as_str().unwrap_or_default().to_string(),
            folder: r["folder"].as_str().unwrap_or_default().to_string(),
            uid: r["uid"].as_u64().unwrap_or_default() as u32,
        })
        .collect();
    let carried = crate::tags::for_items(engine.shared(), &items)?;
    Ok(rows.into_iter().zip(carried).filter(|(_, ids)| tag_ids.iter().all(|t| ids.contains(t))).map(|(r, _)| r).collect())
}

/// Whether an index hit's Message-ID and a row's can name the same message (a side with none
/// cannot contradict the other).
/// Every account's folder paths `(account, path)`, to map an index folder name back to a folder
/// ([`join_back`]).
pub(crate) fn folder_paths(engine: &Engine) -> Result<Vec<(String, String)>, RpcError> {
    engine
        .read(|c| {
            let mut st = c.prepare_cached("SELECT a.id, f.path FROM accounts a JOIN folders f ON f.account_id = a.id ORDER BY a.id, f.path")?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .map_err(internal)
}

/// The list rows (plus `accountId` and `folder`) of index `hits`, in their order, from `mobile.db`
/// (on a reader; never with the search lock held). A hit whose row is gone or deleted locally is
/// dropped. Index folder names are sanitized (`vault_dir_name`) and many-to-one: every folder of
/// the account with that name (`folders`: [`folder_paths`]) is a candidate, and the Message-ID
/// decides between them.
pub(crate) fn join_back(engine: &Engine, folders: &[(String, String)], hits: &[query::SearchHit]) -> Result<Vec<Value>, RpcError> {
    let mut by_dir: HashMap<(&str, String), Vec<&str>> = HashMap::new();
    for (a, path) in folders {
        by_dir.entry((a.as_str(), text::vault_dir_name(path))).or_default().push(path.as_str());
    }
    let cols = crate::rpc::ROW_COLUMNS;
    engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT {cols} FROM messages
                 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND COALESCE(local_deleted, 0) = 0"
            ))?;
            let mut out = Vec::with_capacity(hits.len());
            for hit in hits {
                let Some(paths) = by_dir.get(&(hit.account_id.as_str(), hit.vault_dir.clone())) else { continue };
                for path in paths {
                    let found = st
                        .query_row((&hit.account_id, path, hit.uid as i64), |r| Ok((crate::rpc::row_json(r)?, r.get::<_, Option<String>>(10)?.unwrap_or_default())))
                        .optional()?;
                    let Some((mut row, message_id)) = found else { continue };
                    if !same_message(hit.message_id.as_deref(), &message_id) {
                        continue;
                    }
                    row["accountId"] = json!(hit.account_id);
                    row["folder"] = json!(path);
                    out.push(row);
                    break;
                }
            }
            Ok(out)
        })
        .map_err(internal)
}

fn same_message(indexed: Option<&str>, row: &str) -> bool {
    let norm = |s: &str| s.trim().trim_matches(|c| c == '<' || c == '>').trim().to_ascii_lowercase();
    match indexed.map(norm).filter(|s| !s.is_empty()) {
        Some(i) => {
            let r = norm(row);
            r.is_empty() || r == i
        }
        None => true,
    }
}

// ── Test seams ──────────────────────────────────────────────────────────────

impl Engine {
    /// Tests: what the index worker's backfill has done.
    #[doc(hidden)]
    pub fn search_backfill(&self) -> BackfillStats {
        lock(&self.shared().search.stats).clone()
    }

    /// Tests: the backfill is done and no index job is queued or running.
    #[doc(hidden)]
    pub fn search_idle(&self) -> bool {
        let w = lock(&self.shared().search.work);
        w.jobs.is_empty() && !w.busy && lock(&self.shared().search.stats).done
    }

    /// Tests: `(uid, flag letters)` of every message the index holds for the folder, by uid.
    /// Empty when search is unavailable.
    #[doc(hidden)]
    pub fn search_index_rows(&self, account: &str, folder: &str) -> Vec<(u32, String)> {
        let guard = search_index::lock(&self.shared().search.conn);
        let Some(c) = guard.as_ref() else { return Vec::new() };
        let read = || -> rusqlite::Result<Vec<(u32, String)>> {
            let mut st = c.prepare("SELECT uid, flags FROM messages WHERE account_id = ?1 AND vault_dir = ?2 ORDER BY uid")?;
            let rows = st.query_map((account, text::vault_dir_name(folder)), |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect()
        };
        read().unwrap_or_default()
    }

    /// Tests: whether `search.db` is open.
    #[doc(hidden)]
    pub fn search_available(&self) -> bool {
        search_index::lock(&self.shared().search.conn).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doc_of_spells_addresses_like_core() {
        let row = MessageRow {
            uid: 4,
            subject: "Hello".into(),
            from_name: "Ada".into(),
            from_address: "ada@example.test".into(),
            date_ms: 1_700_000_000_123,
            message_id: "<m@x>".into(),
            to_json: r#"[{"name":"","address":"bob@example.test"}]"#.into(),
            has_attachments: true,
            seen: true,
            flagged: false,
            answered: false,
        };
        let thread = json!({ "cc": [{ "name": "Cy", "address": "cy@example.test" }], "replyTo": [{ "name": "", "address": "r@example.test" }] });
        let d = doc_of(&row, &thread, "body words");
        assert_eq!(d.addrs, vec!["Ada <ada@example.test>", "bob@example.test", "Cy <cy@example.test>", "r@example.test"]);
        assert_eq!(d.to_addrs, vec!["bob@example.test", "Cy <cy@example.test>"]);
        assert_eq!(d.date_utc, Some(1_700_000_000));
        assert_eq!(d.message_id.as_deref(), Some("<m@x>"));
        assert_eq!(d.row_json, "{}");
        assert!(d.attachment_candidates.is_empty());
        assert_eq!(doc_of(&MessageRow::default(), &Value::Null, "").date_utc, None);
        assert_eq!(flag_letters(true, true, false), vec!["S", "F"]);
        assert_eq!(flag_letters(false, false, true), vec!["R"]);
        assert!(flag_letters(false, false, false).is_empty());
    }

    #[test]
    fn message_ids_compare_without_brackets() {
        assert!(same_message(Some("<A@x>"), "a@x"));
        assert!(same_message(None, "<b@x>"));
        assert!(same_message(Some("<a@x>"), ""));
        assert!(!same_message(Some("<a@x>"), "<b@x>"));
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SuggestParams {
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    accounts: Vec<String>,
    #[serde(default)]
    mailboxes: Vec<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloseParams {
    targets: Vec<CloseTarget>,
    query: String,
    #[serde(default)]
    sender: Option<String>,
}

/// An account and the folders of it that were searched, none named for all.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloseTarget {
    account_id: String,
    folders: Option<Vec<String>>,
}

/// `mobile.search.close {targets: [{accountId, folders}], query, sender?}` -> `{closeMatch: {query, sender, label} |
/// null}`: what to search instead of a search that found nothing (core `close_match`), null when
/// no other words come close.
pub(crate) fn close_words(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CloseParams = parse(params)?;
    let scope: Vec<_> = p.targets.into_iter().map(|t| (t.account_id, t.folders)).collect();
    let guard = search_index::lock(&engine.shared().search.conn);
    let c = guard.as_ref().ok_or(RpcError::SearchUnavailable)?;
    let found = query::close_match(c, &scope, &p.query, p.sender.as_deref()).map_err(internal)?;
    Ok(json!({ "closeMatch": found }))
}

/// `mobile.search.suggest {prefix, accounts?, mailboxes?, limit?}` -> `[{kind: "sender", address,
/// name, count} | {kind: "term", term, count}]`: desktop's search bar typeahead (`search.suggest`,
/// core `suggest_search`), at most `limit` (10, at most 20). No accounts named is every account, no
/// mailboxes (folder paths) every folder. Never an error: an index that cannot answer offers nothing.
pub(crate) fn suggest(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SuggestParams = parse(params)?;
    if p.prefix.trim().is_empty() {
        return Ok(json!([]));
    }
    let guard = search_index::lock(&engine.shared().search.conn);
    let found = guard
        .as_ref()
        .and_then(|c| query::suggest_search(c, &p.accounts, &p.mailboxes, &p.prefix, p.limit.unwrap_or(10).min(20)).ok())
        .unwrap_or_default();
    Ok(serde_json::to_value(found).unwrap_or_else(|_| json!([])))
}
