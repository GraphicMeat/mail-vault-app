//! The sync worker: one background thread per engine that pulls an account's folder list and a
//! folder's headers inside the account's offline window (`offline.rs`, 3 months unless the user
//! chose otherwise) into `mobile.db`, plus the RPCs around it
//! (`mobile.sync.refresh`, `mobile.folders.list`).
//!
//! The worker never degrades the UI: it runs at background QoS, does its network work outside any
//! write transaction, writes at most 200 message rows per transaction, and a page read goes
//! through the reader pool, which never waits on the writer. Events go out after the commit with
//! no engine lock held.
//!
//! Message identity is `(account_id, folder, uid)`, valid inside the folder's `uid_validity` (on
//! the folder row). A UIDVALIDITY change wipes the folder's rows and resyncs it.

use crate::accounts::{map_error, Code};
use crate::backend::{self, has_flag, Backend, FolderInfo, FolderRow, Header};
use crate::db::{lock, Engine, EngineError, Shared};
use crate::events::{FOLDERS_CHANGED, FOLDER_CHANGED, SYNC_STATE};
use crate::rpc::{parse, RpcError};
use mailvault_core::sync_core::dates::{civil_from_days, days_from_civil};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// The default header window (`offline::DEFAULT_WINDOW`), in days.
const WINDOW_DAYS: i64 = 90;
/// Most rows one write transaction touches (and headers one fetch asks for).
const BATCH: usize = 200;
/// Most message rows one write transaction inserts or deletes: each carries its address index
/// rows, kept by triggers in the same transaction (`contacts::v10_to_v11`), so it is an eighth of
/// [`BATCH`] to hold the writer as briefly.
const MESSAGE_ROWS: usize = 25;
const DAY_MS: i64 = 86_400_000;
/// How long a row outside the window that a server search stored (or the user last opened) is kept
/// when the pass does not list it: sync's removals leave it alone until this long after its mark.
pub(crate) const OUT_OF_WINDOW_KEEP_MS: i64 = 30 * DAY_MS;
/// A page pass runs at least this long before it gives way to another page pass waiting behind
/// it (it is queued again and goes on from where it stopped).
const PAGE_SLICE: std::time::Duration = std::time::Duration::from_secs(2);

// ── The worker and its queue ────────────────────────────────────────────────

/// One sync pass to run: the account's folder list and INBOX (`folder: None`), or one folder.
/// A `quick` pass (a background run's) asks only for what arrived since the newest message held
/// ([`Backend::arrivals`]), and stops at its `deadline` (its share of the run's budget).
/// A `download` pass (a background run's download, [`download_pass`]) is a kind of its own: it
/// covers only another download pass of the account, and nothing else covers it, so a page's
/// refresh is never folded into a pass that stops at a background deadline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Job {
    account: String,
    folder: Option<String>,
    quick: bool,
    download: bool,
    /// A download of the foreground downloader (`offline.rs`): it stops when the app leaves the
    /// front or a page pass waits, not when the app is in front.
    front: bool,
    deadline: Option<Instant>,
    /// A pass for the engine's own look (the website sign-in's code mail, `signin_watch.rs`): no
    /// sync-state events (the page's "Checking" line, pull-to-refresh's "Already checking" and
    /// what follows an idle are for the user's checks), and it waits behind every other pass.
    quiet: bool,
    /// The folder list too, after `folder` (the user's refresh of the folder on screen). A pass of
    /// `folder: None` always lists.
    list: bool,
    /// The folders whose flags changed elsewhere ([`due_pass`]): the worker queues one after a
    /// page pass. No sync-state events, and it gives way to any page pass.
    due: bool,
}

impl Job {
    pub(crate) fn new(account: &str, folder: Option<&str>) -> Job {
        Job { account: account.to_string(), folder: folder.map(String::from), quick: false, download: false, front: false, deadline: None, quiet: false, list: false, due: false }
    }

    /// The user's refresh of the folder on screen (`mobile.sync.refresh`): that folder first, the
    /// folder list after it. INBOX is the account's refresh (`folder: None`).
    fn refresh(account: &str, folder: Option<&str>) -> Job {
        match folder {
            Some(f) if !is_inbox(f) => Job { list: true, ..Job::new(account, Some(f)) },
            _ => Job::new(account, None),
        }
    }

    /// Running `self` also does everything `other` asks for. A full pass covers a quick one,
    /// never the other way round.
    fn covers(&self, other: &Job) -> bool {
        self.account == other.account
            // A quiet pass never stands in for one the page hears about.
            && (!self.quiet || other.quiet)
            && self.download == other.download
            && self.due == other.due
            && self.front == other.front
            && (!self.quick || other.quick)
            && (self.list || self.folder.is_none() || !other.list)
            && (self.folder == other.folder || (self.folder.is_none() && other.folder.as_deref().is_some_and(is_inbox)))
    }
}

/// How a queued pass ended, for a caller that waits on it ([`Worker::enqueue_waited`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Ended {
    /// The pass completed (a quick pass that found nothing new counts).
    Done,
    /// The pass stopped: the account is gone or parked, the engine is closing, or a typed failure
    /// (the code).
    Failed(&'static str),
}

/// One waiter on a queued pass: set once by the worker thread when a pass that covers it ends.
/// A background run's ticket also gets what that pass left for it to notify, read on the worker
/// before the next pass starts ([`crate::background::collect`]).
#[derive(Default)]
pub(crate) struct Ticket {
    ended: Mutex<Option<Ended>>,
    cv: Condvar,
    collect: bool,
    collected: Mutex<Option<Result<Vec<crate::background::Collected>, String>>>,
}

impl Ticket {
    /// What the pass left for a background run (set before the ticket ends).
    pub(crate) fn collected(&self) -> Option<Result<Vec<crate::background::Collected>, String>> {
        lock(&self.collected).take()
    }

    fn end(&self, how: Ended) {
        let mut ended = lock(&self.ended);
        if ended.is_none() {
            *ended = Some(how);
        }
        self.cv.notify_all();
    }

    /// How the pass ended, or `None` when it has not by `deadline`.
    pub(crate) fn wait_until(&self, deadline: std::time::Instant) -> Option<Ended> {
        let mut ended = lock(&self.ended);
        loop {
            if let Some(how) = ended.as_ref() {
                return Some(how.clone());
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return None;
            }
            ended = self.cv.wait_timeout(ended, left).unwrap_or_else(|p| p.into_inner()).0;
        }
    }
}

pub(crate) fn is_inbox(path: &str) -> bool {
    path.eq_ignore_ascii_case("INBOX")
}

#[derive(Default)]
struct QueueState {
    /// Jobs not yet started, each with the tickets waiting on it. A job that is running is not
    /// here, so a refresh that arrives during it queues a follow-up pass (mail that landed after
    /// its SEARCH is not lost).
    pending: VecDeque<(Job, Vec<Arc<Ticket>>)>,
    stop: bool,
}

#[derive(Default)]
struct Queue {
    state: Mutex<QueueState>,
    cv: Condvar,
}

/// The engine's sync workers: one thread per account, started with its first job, so every
/// account checks at the same time and a slow server holds back only its own account. An
/// account's passes run one at a time, in queue order. A clone queues on the same workers (the
/// live thread holds one).
#[derive(Clone, Default)]
pub(crate) struct Worker {
    lanes: Arc<Mutex<Lanes>>,
}

#[derive(Default)]
struct Lanes {
    by_account: HashMap<String, Arc<Queue>>,
    stop: bool,
}

impl Worker {
    /// Queues `job` unless a queued job already covers it; returns at once.
    fn enqueue(&self, shared: &Arc<Shared>, job: Job) -> Result<(), String> {
        self.enqueue_with(shared, job, None)
    }

    /// Queues the user's refresh `job` ahead of its account's queued passes (the folder just put on
    /// screen goes first); returns at once.
    fn enqueue_first(&self, shared: &Arc<Shared>, job: Job) -> Result<(), String> {
        self.enqueue_at(shared, job, None, true)
    }

    /// The queue of `account`, its thread started the first time.
    fn lane(&self, shared: &Arc<Shared>, account: &str) -> Result<Arc<Queue>, String> {
        let mut lanes = lock(&self.lanes);
        if lanes.stop {
            return Err("the engine is closing".into());
        }
        if let Some(q) = lanes.by_account.get(account) {
            return Ok(Arc::clone(q));
        }
        let queue = Arc::new(Queue::default());
        let (q, shared, id) = (Arc::clone(&queue), Arc::clone(shared), account.to_string());
        std::thread::Builder::new()
            .name("mv-engine-sync".into())
            .spawn(move || run(q, shared, id))
            .map_err(|e| format!("sync worker: {e}"))?;
        lanes.by_account.insert(account.to_string(), Arc::clone(&queue));
        Ok(queue)
    }

    /// Queues the quick INBOX pass of `account` (a background run's) that stops at `deadline`, and
    /// returns a ticket that ends with the first pass that covers it, run from now on, carrying
    /// what that pass left to notify.
    pub(crate) fn enqueue_waited(&self, shared: &Arc<Shared>, account: &str, deadline: Instant) -> Result<Arc<Ticket>, String> {
        let ticket = Arc::new(Ticket { collect: true, ..Ticket::default() });
        let job = Job { account: account.to_string(), folder: Some("INBOX".into()), quick: true, download: false, front: false, deadline: Some(deadline), quiet: false, list: false, due: false };
        self.enqueue_with(shared, job, Some(Arc::clone(&ticket)))?;
        Ok(ticket)
    }

    /// Queues the background download of `account` ([`download_pass`]) that stops at `deadline`,
    /// and returns a ticket that ends with it.
    pub(crate) fn enqueue_download(&self, shared: &Arc<Shared>, account: &str, deadline: Instant) -> Result<Arc<Ticket>, String> {
        let ticket = Arc::new(Ticket::default());
        let job = Job { account: account.to_string(), folder: Some("INBOX".into()), quick: true, download: true, front: false, deadline: Some(deadline), quiet: false, list: false, due: false };
        self.enqueue_with(shared, job, Some(Arc::clone(&ticket)))?;
        Ok(ticket)
    }

    /// Queues one slice of the foreground downloader's download of `account` (`offline.rs`), which
    /// stops at `deadline`, and returns a ticket that ends with it.
    pub(crate) fn enqueue_front_download(&self, shared: &Arc<Shared>, account: &str, deadline: Instant) -> Result<Arc<Ticket>, String> {
        let ticket = Arc::new(Ticket::default());
        let job = Job { account: account.to_string(), folder: Some("INBOX".into()), quick: true, download: true, front: true, deadline: Some(deadline), quiet: false, list: false, due: false };
        self.enqueue_with(shared, job, Some(Arc::clone(&ticket)))?;
        Ok(ticket)
    }

    /// Queues the normal INBOX pass of `account` and returns a ticket that ends with it (the
    /// user's Retry).
    pub(crate) fn enqueue_inbox_waited(&self, shared: &Arc<Shared>, account: &str) -> Result<Arc<Ticket>, String> {
        let ticket = Arc::new(Ticket::default());
        self.enqueue_with(shared, Job::new(account, Some("INBOX")), Some(Arc::clone(&ticket)))?;
        Ok(ticket)
    }

    /// Queues a quiet pass ([`Job::quiet`]) of `account`'s folder list and INBOX (`folder: None`)
    /// or of one folder, and returns a ticket that ends with it (the website sign-in's look for its
    /// code mail, `signin_watch.rs`).
    pub(crate) fn enqueue_pass_waited(&self, shared: &Arc<Shared>, account: &str, folder: Option<&str>) -> Result<Arc<Ticket>, String> {
        let ticket = Arc::new(Ticket::default());
        let job = Job { quiet: true, ..Job::new(account, folder) };
        self.enqueue_with(shared, job, Some(Arc::clone(&ticket)))?;
        Ok(ticket)
    }

    fn enqueue_with(&self, shared: &Arc<Shared>, job: Job, ticket: Option<Arc<Ticket>>) -> Result<(), String> {
        self.enqueue_at(shared, job, ticket, false)
    }

    fn enqueue_at(&self, shared: &Arc<Shared>, job: Job, ticket: Option<Arc<Ticket>>, first: bool) -> Result<(), String> {
        let queue = self.lane(shared, &job.account)?;
        let mut st = lock(&queue.state);
        if st.stop {
            return Err("the engine is closing".into());
        }
        if let Some(at) = st.pending.iter().position(|(q, _)| q.covers(&job)) {
            let (q, tickets) = &mut st.pending[at];
            // A queued quick pass taken over by a later run stops at the later deadline.
            if q.quick && job.quick && q.deadline < job.deadline {
                q.deadline = job.deadline;
            }
            tickets.extend(ticket);
            if first && at > 0 {
                let moved = st.pending.remove(at).expect("in the queue");
                st.pending.push_front(moved);
            }
            count_waiting(shared, &job.account, &st);
            return Ok(());
        }
        // Jobs the new one covers go, and their waiters wait on it instead.
        let mut tickets: Vec<Arc<Ticket>> = ticket.into_iter().collect();
        let mut kept = VecDeque::with_capacity(st.pending.len());
        for (q, t) in st.pending.drain(..) {
            if job.covers(&q) {
                tickets.extend(t);
            } else {
                kept.push_back((q, t));
            }
        }
        st.pending = kept;
        let account = job.account.clone();
        if first {
            st.pending.push_front((job, tickets));
        } else {
            st.pending.push_back((job, tickets));
        }
        count_waiting(shared, &account, &st);
        queue.cv.notify_one();
        Ok(())
    }

    /// Queues the pass of the folders of `account` marked as due (`actions::seen_on_server`), if any.
    pub(crate) fn enqueue_marked(&self, shared: &Arc<Shared>, account: &str) {
        let marked = shared.read(|c| {
            c.query_row("SELECT EXISTS (SELECT 1 FROM folders WHERE account_id = ?1 AND flags_due = 1 AND synced_ms IS NOT NULL)", [account], |r| r.get(0))
        });
        if marked.unwrap_or(false) {
            // Fails only while the engine closes: the mark stays for the next pass.
            let _ = self.enqueue(shared, Job { due: true, ..Job::new(account, None) });
        }
    }

    /// Queues the normal INBOX pass of `account` (coalesced with one already queued).
    pub(crate) fn enqueue_inbox(&self, shared: &Arc<Shared>, account: &str) -> Result<(), String> {
        self.enqueue(shared, Job::new(account, Some("INBOX")))
    }

    /// Asks the thread to exit after the pass it is in. Does not wait for it. Every ticket still
    /// queued ends as failed.
    pub(crate) fn stop(&self) {
        let mut lanes = lock(&self.lanes);
        lanes.stop = true;
        for queue in lanes.by_account.values() {
            let mut st = lock(&queue.state);
            st.stop = true;
            for (_, tickets) in st.pending.drain(..) {
                for t in tickets {
                    t.end(Ended::Failed("CLOSING"));
                }
            }
            queue.cv.notify_all();
        }
    }
}

/// Publishes how many page passes (not downloads) wait in the queue: a download in front stops
/// for them ([`crate::offline::stop_download`]), a long page pass gives way to them.
fn count_waiting(shared: &Shared, account: &str, st: &QueueState) {
    let n = st.pending.iter().filter(|(j, _)| !j.download && !j.quiet && !j.due).count();
    crate::offline::set_page_waiting(shared, account, n);
}

/// One account's worker thread.
fn run(queue: Arc<Queue>, shared: Arc<Shared>, account: String) {
    background_qos();
    loop {
        let (job, tickets) = {
            let mut st = lock(&queue.state);
            loop {
                if st.stop {
                    return;
                }
                // A quiet pass goes only when no other waits.
                let at = st.pending.iter().position(|(j, _)| !j.quiet).unwrap_or(0);
                if let Some(next) = st.pending.remove(at) {
                    count_waiting(&shared, &account, &st);
                    break next;
                }
                st = queue.cv.wait(st).unwrap_or_else(|p| p.into_inner());
            }
        };
        // A background run's INBOX news is collected the moment INBOX's part of the pass is done,
        // before its watched folders: a watched folder that stalls past the run's wait then
        // costs only its own news. Collected again once the whole pass ended (below).
        let collect_now = || {
            if tickets.iter().any(|t| t.collect) {
                let got = crate::background::collect(&shared, &job.account).map_err(|e| e.to_string());
                for t in tickets.iter().filter(|t| t.collect) {
                    *lock(&t.collected) = Some(got.clone());
                }
            }
        };
        let (ended, again) = run_job(&shared, &job, &collect_now);
        if again {
            // A page pass that gave way to another: queued again behind it with its waiters, and
            // it goes on from what it committed.
            let mut st = lock(&queue.state);
            if !st.stop {
                match st.pending.iter_mut().find(|(q, _)| q.covers(&job)) {
                    Some((_, t)) => t.extend(tickets),
                    None => st.pending.push_back((job, tickets)),
                }
                count_waiting(&shared, &account, &st);
                queue.cv.notify_one();
                continue;
            }
            drop(st);
        }
        if ended == Ended::Done && !job.download && !job.quick && !job.quiet && !job.due && flags_due(&shared, &account) {
            let due = Job { due: true, ..Job::new(&account, None) };
            let mut st = lock(&queue.state);
            if !st.stop && !st.pending.iter().any(|(q, _)| q.due) {
                st.pending.push_back((due, Vec::new()));
            }
        }
        if !job.download && ended == Ended::Done {
            // New rows may want their bodies.
            crate::offline::wake(&shared);
        }
        // On this thread, before the next pass starts: no other pass is half way through the
        // folder's inserts while a background run reads what is new.
        if ended == Ended::Done && tickets.iter().any(|t| t.collect) {
            let got = crate::background::collect(&shared, &job.account).map_err(|e| e.to_string());
            for t in tickets.iter().filter(|t| t.collect) {
                *lock(&t.collected) = Some(got.clone());
            }
        }
        for t in tickets {
            t.end(ended.clone());
        }
    }
}

/// Lowers the worker thread's priority: QoS utility on iOS, `nice` on Android, nothing elsewhere.
pub(crate) fn background_qos() {
    #[cfg(target_os = "ios")]
    {
        extern "C" {
            fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
        }
        /// `QOS_CLASS_UTILITY` from `<sys/qos.h>`.
        const QOS_CLASS_UTILITY: u32 = 0x11;
        // SAFETY: plain libc call on the current thread with valid arguments.
        unsafe {
            pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
        }
    }
    #[cfg(target_os = "android")]
    {
        extern "C" {
            fn nice(inc: i32) -> i32;
        }
        // SAFETY: plain libc call; on Linux it renices the calling thread only.
        unsafe {
            nice(10);
        }
    }
}

// ── One pass ────────────────────────────────────────────────────────────────

/// Why a pass (or a body fetch) stopped early.
pub(crate) enum Fail {
    /// The account was removed while the pass ran: stop quietly.
    Gone,
    /// The engine was dropped: stop before the next network call or write.
    Closing,
    /// A typed failure; the text is for the log only and never reaches an event.
    Code(Code, String),
}

impl From<String> for Fail {
    fn from(msg: String) -> Self {
        Fail::Code(map_error(&msg), msg)
    }
}

impl From<EngineError> for Fail {
    fn from(e: EngineError) -> Self {
        Fail::Code(Code::Invalid, e.to_string())
    }
}

impl Fail {
    /// What a backend answers for an operation it does not have (yet).
    pub(crate) fn unsupported(what: &str) -> Fail {
        Fail::Code(Code::Invalid, format!("{what} is not supported for this account"))
    }

    /// The account must sign in again (`accounts.needs_auth = 1`). Terminal for that account in
    /// every worker until `mobile.oauth.reauth` clears it: nothing retries, nothing touches the
    /// network.
    pub(crate) fn auth() -> Fail {
        Fail::Code(Code::NeedsAuth, "the account needs to sign in again".into())
    }

    /// The person ended the search this request was for (`mobile.search.cancel`).
    pub(crate) fn cancelled() -> Fail {
        Fail::Code(Code::Cancelled, "the search was cancelled".into())
    }
}

/// Runs one queued pass; the second value is true when a page pass gave way to another waiting
/// behind it and must be queued again.
fn run_job(shared: &Shared, job: &Job, inbox_done: &dyn Fn()) -> (Ended, bool) {
    // A background run's pass whose share of the budget is gone (it waited behind a slow pass):
    // the run has moved on, so no network and no events.
    if job.deadline.is_some_and(|d| Instant::now() >= d) {
        return (Ended::Failed(Code::Timeout.as_str()), false);
    }
    // A background download whose turn came with the app in front (or the task ended), or a
    // foreground one with a page pass waiting: no sign-in, so the passes behind it start at once.
    if job.download && crate::offline::stop_download(shared, &job.account, job.deadline, job.front) {
        return (Ended::Done, false);
    }
    // A parked account never shows a pass starting: only that it needs a new sign-in.
    let parked = shared
        .read(|c| c.query_row("SELECT needs_auth FROM accounts WHERE id = ?1", [&job.account], |r| r.get::<_, i64>(0)).optional())
        .ok()
        .flatten()
        .is_some_and(|n| n != 0);
    if parked {
        if job.quiet || job.due {
            return (Ended::Failed(Code::NeedsAuth.as_str()), false);
        }
        shared.emit(SYNC_STATE, json!({ "accountId": job.account, "state": "error", "code": Code::NeedsAuth.as_str() }));
        return (Ended::Failed(Code::NeedsAuth.as_str()), false);
    }
    // A download pass fetches bodies of mail already listed, not new mail: the page's "Checking"
    // line is for checks only. The foreground downloader runs one per account after every check,
    // which kept the header checking with nothing left to check.
    let announce = !job.download && !job.quiet && !job.due;
    if announce {
        shared.emit(SYNC_STATE, json!({ "accountId": job.account, "state": "syncing" }));
    }
    let gave_way = std::cell::Cell::new(false);
    let out = sync_job_with(shared, job, &gave_way, inbox_done);
    if let Err(Fail::Code(code, why)) = &out {
        crate::hold::note_failure(shared, &job.account, *code, why);
    }
    let (end, ended) = match out {
        Ok(()) => (json!({ "accountId": job.account, "state": "idle" }), Ended::Done),
        Err(Fail::Gone) => (json!({ "accountId": job.account, "state": "idle" }), Ended::Failed("GONE")),
        Err(Fail::Closing) => (json!({ "accountId": job.account, "state": "idle" }), Ended::Failed("CLOSING")),
        Err(Fail::Code(code, why)) => {
            shared.log(&format!("[sync] {} {:?}: {} {}", job.account, job.folder, code.as_str(), why));
            let mut end = json!({ "accountId": job.account, "state": "error", "code": code.as_str() });
            // A refused password: the page offers Retry.
            if code == Code::AuthFailed && crate::hold::is_held(shared, &job.account) {
                end["held"] = json!(true);
            }
            (end, Ended::Failed(code.as_str()))
        }
    };
    if announce {
        shared.emit(SYNC_STATE, end);
    }
    // Data usage: the pass's bytes kept, a limit near warned of (at most every 30 s).
    crate::usage::tick_soon(shared);
    (ended, gave_way.get())
}

#[cfg(test)]
fn sync_job(shared: &Shared, job: &Job, gave_way: &std::cell::Cell<bool>) -> Result<(), Fail> {
    sync_job_with(shared, job, gave_way, &|| {})
}

/// [`sync_job`] that calls `inbox_done` once a notification pass has read INBOX, before its
/// watched folders.
fn sync_job_with(shared: &Shared, job: &Job, gave_way: &std::cell::Cell<bool>, inbox_done: &dyn Fn()) -> Result<(), Fail> {
    let mut backend = backend::open(shared, &job.account)?;
    let out = sync_session(shared, backend.as_mut(), job, gave_way, inbox_done);
    // Signs out.
    drop(backend);
    out
}

/// Unit tests: runs one sync pass on the calling thread and panics unless it ends cleanly.
#[cfg(test)]
pub(crate) fn sync_now_for_test(shared: &Shared, account: &str, folder: Option<&str>) {
    let job = Job::new(account, folder);
    match sync_job(shared, &job, &std::cell::Cell::new(false)) {
        Ok(()) => {}
        Err(Fail::Code(code, why)) => panic!("sync failed: {} {why}", code.as_str()),
        Err(_) => panic!("sync stopped early"),
    }
}

/// Unit tests: runs one download pass (a background run's with no deadline, or the foreground
/// downloader's) on the calling thread.
#[cfg(test)]
pub(crate) fn download_now_for_test(shared: &Shared, account: &str, front: bool) -> Result<(), Fail> {
    let job = Job { account: account.into(), folder: Some("INBOX".into()), quick: true, download: true, front, deadline: None, quiet: false, list: false, due: false };
    sync_job(shared, &job, &std::cell::Cell::new(false))
}

fn sync_session(shared: &Shared, backend: &mut dyn Backend, job: &Job, gave_way: &std::cell::Cell<bool>, inbox_done: &dyn Fn()) -> Result<(), Fail> {
    // A background run's pass: only what arrived since the newest message held, within its
    // share of the budget. A folder never synced (or a backend with no cheap way) gets the full
    // pass.
    if job.download {
        return download_pass(shared, backend, &job.account, job.deadline, job.front);
    }
    if job.due {
        return due_pass(shared, backend, &job.account);
    }
    if job.quick {
        backend.set_deadline(job.deadline);
        if quick_pass(shared, backend, &job.account, "INBOX", job.deadline, &|| false)? {
            inbox_done();
            watched_pass(shared, backend, &job.account, job.deadline);
            return Ok(());
        }
    }
    // A refresh (`folder: None`) of an account whose INBOX is known reads INBOX first and lists
    // the folders after: the list's STATUS of every folder no longer holds new mail back.
    let mut list_after = false;
    let folder = match &job.folder {
        None => match folder_path(shared, &job.account, "INBOX")? {
            Some(p) => {
                list_after = true;
                p
            }
            None => {
                sync_folder_list(shared, backend, &job.account, &|| false)?;
                match folder_path(shared, &job.account, "INBOX")? {
                    Some(p) => p,
                    None => return Ok(()),
                }
            }
        },
        Some(f) => match folder_path(shared, &job.account, f)? {
            Some(p) => {
                list_after = job.list;
                p
            }
            None => {
                // A folder the list has not seen yet: list first.
                sync_folder_list(shared, backend, &job.account, &|| false)?;
                folder_path(shared, &job.account, f)?.ok_or_else(|| Fail::Code(Code::Invalid, format!("no folder {f}")))?
            }
        },
    };
    // A page pass of a large window gives way to another page pass waiting behind it once it has
    // run a slice: queued again, it goes on from what it committed (`run`).
    let started = Instant::now();
    let give_way = || {
        let yes = started.elapsed() >= PAGE_SLICE && crate::offline::page_waiting(shared, &job.account);
        if yes {
            gave_way.set(true);
        }
        yes
    };
    let out = match sync_folder(shared, backend, &job.account, &folder, &give_way) {
        Err(Fail::Code(Code::Timeout, _)) if gave_way.get() => Ok(()),
        other => {
            gave_way.set(false);
            other
        }
    };
    if job.quick && out.is_ok() && !gave_way.get() {
        inbox_done();
        watched_pass(shared, backend, &job.account, job.deadline);
    }
    // The phone's thread view joins INBOX with Sent: an account's refresh reads Sent's new
    // headers too, so a reply sent from elsewhere joins its conversation without opening Sent.
    // It gives way to a page pass like the list, and a failure there never fails the refresh.
    if job.folder.is_none() && !job.quiet && out.is_ok() && !gave_way.get() {
        if let Some(sent) = crate::followup::sent_folder(shared, &job.account) {
            if let Ok(Some(path)) = folder_path(shared, &job.account, &sent) {
                if !is_inbox(&path) {
                    let _ = sync_folder(shared, backend, &job.account, &path, &|| crate::offline::page_waiting(shared, &job.account));
                }
            }
        }
    }
    // A pass that gave way lists when it goes on. The list's counts give way to a pass waiting
    // behind it (the folder the user just opened); the rest keep the counts they had until the
    // next list.
    if list_after && out.is_ok() && !gave_way.get() {
        sync_folder_list(shared, backend, &job.account, &|| crate::offline::page_waiting(shared, &job.account))?;
    }
    // Kept files a lost `mobile.db` no longer names, once their folders are known.
    if out.is_ok() && !gave_way.get() {
        if let Err(Fail::Code(_, why)) = crate::archive::adopt(shared, &job.account, &|| crate::offline::page_waiting(shared, &job.account)) {
            shared.log(&format!("[archive] {}: listing kept files: {why}", job.account));
        }
    }
    out
}

/// A notification pass's other watched folders (`background::notify_folders` past INBOX, the
/// account's `notifyFolders`): each its quick pass, inside half of what is left of the pass's
/// deadline, so the pass ends well before the run stops waiting for it and INBOX's news is always
/// collected. A folder the quick pass cannot read (never synced: desktop's `notifyFolders`,
/// imported) gets no full pass here, only its baseline ([`baseline_watched`]); the quick passes
/// of later runs read what arrives after it. A failure here never fails the pass, so INBOX's news
/// still reaches the run; the folder is read again on the next one. A failure that is not the
/// folder's own (the network, the deadline, a refused sign-in) ends the rest of the folders too.
fn watched_pass(shared: &Shared, backend: &mut dyn Backend, account: &str, deadline: Option<Instant>) {
    let folders = match crate::background::notify_folders(shared, account) {
        Ok(f) => f,
        Err(e) => {
            shared.log(&format!("[background] {account}: watched folders: {e}"));
            return;
        }
    };
    let deadline = deadline.map(|d| {
        let now = Instant::now();
        now + d.saturating_duration_since(now) / 2
    });
    backend.set_deadline(deadline);
    for folder in folders.into_iter().filter(|f| !is_inbox(f)) {
        let out = within(deadline).and_then(|()| not_closing(shared)).and_then(|()| {
            if quick_pass(shared, backend, account, &folder, deadline, &|| false)? {
                Ok(())
            } else {
                baseline_watched(shared, backend, account, &folder)
            }
        });
        match out {
            Ok(()) => {}
            Err(Fail::Code(code, why)) => {
                shared.log(&format!("[background] {account}: {folder}: {} {why}", code.as_str()));
                if !folder_own_failure(code) {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

/// A watched folder's baseline in a background run, in place of its full pass: one SELECT for its
/// generation and next uid, kept as its quick mark ([`quick_mark_key`]: the uid before the next one,
/// now), so the next quick pass lists only what arrives after it, however large the folder is. The
/// generation is stored for a folder that has none; a folder stored under another generation is
/// left to its next full pass. A backend with no next uid (Graph, JMAP list by date) marks uid 0
/// at now.
fn baseline_watched(shared: &Shared, backend: &mut dyn Backend, account: &str, folder: &str) -> Result<(), Fail> {
    let stored: Option<Option<i64>> =
        shared.read(|c| c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (account, folder), |r| r.get(0)).optional())?;
    let Some(stored) = stored else {
        return Ok(());
    };
    let mbox = backend.select(folder)?;
    if stored.is_some_and(|v| v != mbox.uid_validity) {
        shared.log(&format!("[background] {account}: {folder}: a new generation waits for a full pass"));
        return Ok(());
    }
    let mark = (mbox.uid_next.unwrap_or(1) - 1).max(0);
    let key = quick_mark_key(account, folder);
    write_for(shared, account, |c| {
        c.execute(
            "UPDATE folders SET uid_validity = ?3 WHERE account_id = ?1 AND path = ?2 AND uid_validity IS NULL",
            (account, folder, mbox.uid_validity),
        )?;
        c.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (&key, format!("{} {mark} {}", mbox.uid_validity, now_ms())),
        )
    })?;
    shared.log(&format!("[background] {account}: {folder}: never synced; baseline at uid {mark}, no full pass in a background run"));
    Ok(())
}

/// `Fail` once a background pass's share of the budget is spent.
fn within(deadline: Option<Instant>) -> Result<(), Fail> {
    match deadline {
        Some(d) if Instant::now() >= d => Err(Fail::Code(Code::Timeout, "the background run's budget is spent".into())),
        _ => Ok(()),
    }
}

/// Checked before each network request and write chunk of a pass: `Fail` once the engine is
/// closing, or once `stop` says a background download must stop (the app came to the front, the
/// platform ended the task, the budget is spent). A download treats the latter as a clean cut.
fn go_on(shared: &Shared, stop: &dyn Fn() -> bool) -> Result<(), Fail> {
    not_closing(shared)?;
    if stop() {
        return Err(Fail::Code(Code::Timeout, "the background download was stopped".into()));
    }
    Ok(())
}

/// Where a cut quick pass of `account`'s `folder` stopped: `<validity> <uid> <ms>`, the newest uid
/// and arrival time of what it inserted (everything that arrived since its start up to that
/// point is in the table). The next quick pass resumes there rather than at the newest row held.
fn quick_mark_key(account: &str, folder: &str) -> String {
    format!("bg.quickFrom.{account}/{folder}")
}

/// Drops every quick-pass mark of `account` (the account is being removed). Inside its write
/// transaction.
pub(crate) fn forget_quick_marks(c: &Connection, account: &str) -> rusqlite::Result<()> {
    let prefix = format!("bg.quickFrom.{account}/");
    c.execute("DELETE FROM settings WHERE substr(key, 1, length(?1)) = ?1", [&prefix])?;
    Ok(())
}

/// The mark a cut quick pass left in `folder` under generation `validity`, if any.
fn quick_mark(shared: &Shared, account: &str, folder: &str, validity: i64) -> Result<Option<(i64, i64)>, Fail> {
    let value: Option<String> = shared
        .read(|c| c.query_row("SELECT value FROM settings WHERE key = ?1", [quick_mark_key(account, folder)], |r| r.get(0)).optional())?;
    let parsed = value.and_then(|v| {
        let mut it = v.split(' ').map(|p| p.parse::<i64>().ok());
        Some((it.next()??, it.next()??, it.next()??))
    });
    Ok(parsed.and_then(|(v, uid, ms)| (v == validity).then_some((uid, ms))))
}

/// A download of `account`'s offline window (`offline.rs`): a background run's (`background.rs`)
/// inside `deadline`, or a slice of the foreground downloader's (`front`). One sign-in for all of
/// it: the folder list, then INBOX's headers, then the bodies of the window newest first across
/// every folder ([`crate::body::prefetch`]), then every other selectable folder's headers (the
/// full pass for a folder whose last full pass does not cover the window: never synced, a wider
/// window, a pass cut part way; the quick pass for the rest), never synced first, then the least
/// recently synced; then the bodies again, then the attachments up to 10 MB each when the network
/// is not metered ([`crate::attachments::prefetch`]). Mail older than the window the account keeps
/// goes first ([`crate::offline::prune_aged`]).
///
/// It stops between steps, and inside a step between write chunks (headers) or bodies, once its
/// deadline passes, the network turns constrained, or (background) the app comes to the front or
/// (front) the app leaves it or a page pass waits, so the page's own pass never waits long behind
/// it on the sync worker; a step cut that way ends the pass cleanly, keeping what it wrote: a full
/// pass's headers stay and the next one fetches only the rest, a quick pass resumes from its mark,
/// bodies from the first one not cached, on the next pass.
fn download_pass(shared: &Shared, backend: &mut dyn Backend, account: &str, deadline: Option<Instant>, front: bool) -> Result<(), Fail> {
    backend.set_deadline(deadline);
    let stop = || crate::offline::stop_download(shared, account, deadline, front);
    let out = (|| -> Result<(), Fail> {
        if stop() {
            return Ok(());
        }
        crate::offline::prune_aged(shared, account, now_ms())?;
        crate::attachments::sweep_offline(shared, account)?;
        go_on(shared, &stop)?;
        sync_folder_list(shared, backend, account, &stop)?;
        let fetch_from = crate::offline::bounds(shared, account, now_ms()).fetch_from;
        if let Some(inbox) = folder_path(shared, account, "INBOX")? {
            folder_or_wait(shared, backend, account, &inbox, fetch_from, deadline, &stop)?;
        }
        if stop() {
            return Ok(());
        }
        crate::body::prefetch(shared, backend, account, &stop)?;
        let others: Vec<String> = shared.read(|c| {
            let mut st = c.prepare(&format!(
                "SELECT path FROM folders WHERE account_id = ?1 AND noselect = 0 AND NOT (path = 'INBOX' COLLATE NOCASE) AND NOT {}
                 ORDER BY CASE WHEN {} THEN 0 ELSE 1 END, synced_ms IS NOT NULL, synced_ms, path",
                crate::offline::FOLDER_WAITS,
                crate::offline::NEEDS_FULL
            ))?;
            let rows = st.query_map((account, fetch_from, now_ms()), |r| r.get(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;
        for folder in others {
            if stop() {
                return Ok(());
            }
            folder_or_wait(shared, backend, account, &folder, fetch_from, deadline, &stop)?;
        }
        if stop() {
            return Ok(());
        }
        crate::body::prefetch(shared, backend, account, &stop)?;
        if !stop() && crate::offline::attachments_allowed(shared) {
            crate::attachments::prefetch(shared, backend, account, &stop)?;
        }
        Ok(())
    })();
    match out {
        // Cut by the budget or the app coming back: a clean stop, not a failure.
        Err(Fail::Code(code, why)) if stop() => {
            shared.log(&format!("[background] {account}: download stopped ({} {why})", code.as_str()));
            Ok(())
        }
        other => other,
    }
}

/// A download's headers of `folder` ([`folder_headers`]), unless it waits for a retry. A failure
/// of the folder itself (the server refused to open it, a reply that did not read) does not end
/// the pass: the folder waits ([`crate::offline::folder_failed`]) and the next one goes on. The
/// network, a refused sign-in, a timeout, a stop, the engine closing or the account going end it.
fn folder_or_wait(
    shared: &Shared,
    backend: &mut dyn Backend,
    account: &str,
    folder: &str,
    fetch_from: i64,
    deadline: Option<Instant>,
    stop: &dyn Fn() -> bool,
) -> Result<(), Fail> {
    if crate::offline::folder_waits(shared, account, folder, now_ms()) {
        return Ok(());
    }
    match folder_headers(shared, backend, account, folder, fetch_from, deadline, stop) {
        Ok(()) => {
            crate::offline::folder_ok(shared, account, folder);
            Ok(())
        }
        Err(Fail::Code(code, why)) if folder_own_failure(code) && !stop() => {
            shared.log(&format!("[offline] {account}: {folder} waits for a retry ({} {why})", code.as_str()));
            crate::offline::folder_failed(shared, account, folder, now_ms());
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// SQL: a folder of `?1` whose rows wait for the server's flags at `?3` (now): the folder list saw it
/// change since its last full pass, or that pass is a day old (a server without mod-sequences shows
/// no star, and no two changes that cancel out, in its counts). One never synced is the download's.
const FLAGS_DUE: &str = "noselect = 0 AND synced_ms IS NOT NULL AND (flags_due = 1 OR synced_ms < ?3 - 86400000)";

/// The folders [`due_pass`] reads, the ones seen to change first.
fn due_folders(shared: &Shared, account: &str) -> Result<Vec<String>, EngineError> {
    shared.read(|c| {
        let mut st = c.prepare_cached(&format!(
            "SELECT path FROM folders WHERE account_id = ?1 AND ?2 AND {FLAGS_DUE} AND NOT {} ORDER BY flags_due DESC, synced_ms, path",
            crate::offline::FOLDER_WAITS
        ))?;
        let rows = st.query_map((account, true, now_ms()), |r| r.get(0))?.collect();
        rows
    })
}

fn flags_due(shared: &Shared, account: &str) -> bool {
    due_folders(shared, account).is_ok_and(|f| !f.is_empty())
}

/// The full pass of every folder whose flags changed elsewhere: a page pass reads only the folder on
/// screen (and INBOX and Sent), and a download only what arrived, so mail read on the computer in any
/// other folder would stay unread in views, searches and counts until that folder is opened. It stops
/// for a page pass, whose end queues it again; a folder keeps its mark until its pass completes, and
/// one an action settled in meanwhile is read once more.
fn due_pass(shared: &Shared, backend: &mut dyn Backend, account: &str) -> Result<(), Fail> {
    let stop = || crate::offline::page_waiting(shared, account);
    for _ in 0..2 {
        for folder in due_folders(shared, account)? {
            if stop() {
                return Ok(());
            }
            match sync_folder(shared, backend, account, &folder, &stop) {
                Ok(()) => crate::offline::folder_ok(shared, account, &folder),
                Err(Fail::Code(..)) if stop() => return Ok(()),
                Err(Fail::Code(code, why)) if folder_own_failure(code) => {
                    shared.log(&format!("[sync] {account}: flags of {folder} wait for a retry ({} {why})", code.as_str()));
                    crate::offline::folder_failed(shared, account, &folder, now_ms());
                }
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

/// A failure that belongs to one folder, not to the connection or the account.
fn folder_own_failure(code: Code) -> bool {
    matches!(code, Code::Invalid)
}

/// A download's headers of `folder`: its full pass when its last completed full pass does not
/// cover the window starting at `fetch_from` (or the cheap way is not there), else the quick pass.
fn folder_headers(
    shared: &Shared,
    backend: &mut dyn Backend,
    account: &str,
    folder: &str,
    fetch_from: i64,
    deadline: Option<Instant>,
    stop: &dyn Fn() -> bool,
) -> Result<(), Fail> {
    let full: bool = shared.read(|c| {
        c.query_row(
            &format!("SELECT {} FROM folders WHERE account_id = ?1 AND path = ?3", crate::offline::NEEDS_FULL),
            (account, fetch_from, folder),
            |r| r.get(0),
        )
        .optional()
        .map(|o| o.unwrap_or(false))
    })?;
    if full || !quick_pass(shared, backend, account, folder, deadline, stop)? {
        go_on(shared, stop)?;
        sync_folder(shared, backend, account, folder, stop)?;
    }
    Ok(())
}

/// A background run's pass over `folder` (INBOX for notifications; any synced folder for a
/// download): the backend's cheap news check, then every message that
/// arrived since the newest one held, oldest first, inserted in write chunks. Each chunk moves
/// the pass's own mark ([`quick_mark_key`]) in the same transaction, so a pass cut part way (its
/// budget, the network) leaves a mark below which nothing is missing, and the next quick pass
/// resumes there; a pass that completes drops it. A listing that stopped at the deadline (Graph,
/// page by page) is inserted and keeps the mark, so the next pass lists on from it. No flags, no removals, no delta state: the next
/// foreground pass does those. `false` when the folder needs the full pass (never synced, empty,
/// a new generation, or a backend with no cheap way). `stop` (a download's) is asked before each
/// request and chunk, as the deadline is.
fn quick_pass(
    shared: &Shared,
    backend: &mut dyn Backend,
    account: &str,
    folder: &str,
    deadline: Option<Instant>,
    stop: &dyn Fn() -> bool,
) -> Result<bool, Fail> {
    let Some(folder) = folder_path(shared, account, folder)? else {
        return Ok(false);
    };
    let held: Option<(Option<i64>, Option<i64>, Option<i64>, Option<i64>)> = shared.read(|c| {
        c.query_row(
            "SELECT f.uid_validity, f.synced_ms,
                    (SELECT MAX(uid) FROM messages m WHERE m.account_id = f.account_id AND m.folder = f.path AND m.out_of_window_ms IS NULL AND m.uid < 3221225472),
                    (SELECT MAX(date_ms) FROM messages m WHERE m.account_id = f.account_id AND m.folder = f.path AND m.out_of_window_ms IS NULL AND m.uid < 3221225472)
             FROM folders f WHERE f.account_id = ?1 AND f.path = ?2",
            (account, &folder),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
    })?;
    let Some((Some(validity), synced, newest_uid, newest_ms)) = held else {
        return Ok(false);
    };
    let here = FolderRow::new(&folder, Some(validity));
    let mark_key = quick_mark_key(account, &folder);
    let resume = quick_mark(shared, account, &folder, validity)?;
    // A folder never fully synced reads from its baseline mark alone (`baseline_watched`).
    let (from_uid, from_ms) = match (resume, synced, newest_uid, newest_ms) {
        (Some(mark), _, _, _) => mark,
        (None, Some(_), Some(uid), Some(ms)) => (uid, ms),
        _ => return Ok(false),
    };
    within(deadline).and_then(|()| go_on(shared, stop))?;
    // A cut pass left mail below the newest row held: the news check (is the newest listed?)
    // would say there is none.
    if resume.is_none() && !backend.has_news(&here)? {
        return Ok(true);
    }
    within(deadline).and_then(|()| go_on(shared, stop))?;
    let Some(backend::Arrivals { uids: arrived, complete }) = backend.arrivals(&here, from_uid as u32, from_ms)? else {
        return Ok(false);
    };
    let present: HashSet<u32> = shared.read(|c| {
        let mut st = c.prepare_cached("SELECT 1 FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
        let mut out = HashSet::new();
        for u in &arrived {
            if st.query_row((account, &folder, *u as i64), |_| Ok(())).optional()?.is_some() {
                out.insert(*u);
            }
        }
        Ok(out)
    })?;
    // Oldest first, as the backend listed them.
    let mut once = HashSet::new();
    let new: Vec<u32> = arrived.into_iter().filter(|u| !present.contains(u) && once.insert(*u)).collect();
    let gen = shared.list_gen(account, &folder)? + 1;
    let mut added = 0;
    let mut marked = resume.is_some();
    let mut mark = (from_uid, from_ms);
    let mut out = Ok(true);
    for chunk in new.chunks(BATCH) {
        if let Err(f) = within(deadline).and_then(|()| go_on(shared, stop)) {
            out = Err(f);
            break;
        }
        let headers = match backend.headers(&here, chunk) {
            Ok(h) => h,
            Err(f) => {
                out = Err(f);
                break;
            }
        };
        let top = headers.iter().fold(mark, |(u, ms), h| (u.max(h.uid as i64), ms.max(header_date_ms(h))));
        // The mark moves with the batch's last rows: a pass cut before them lists the batch again.
        let parts: Vec<&[Header]> = headers.chunks(MESSAGE_ROWS).collect();
        let mut wrote = Ok(0);
        for (i, part) in parts.iter().enumerate() {
            let w = write_for(shared, account, |c| {
                let added = insert_headers(c, account, &folder, part, gen)?;
                if i + 1 == parts.len() {
                    c.execute(
                        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (&mark_key, format!("{validity} {} {}", top.0, top.1)),
                    )?;
                }
                Ok(added)
            });
            match w {
                Ok(n) => wrote = wrote.map(|t| t + n),
                Err(f) => {
                    // The parts already written are in: they join the index all the same.
                    let done: Vec<u32> = parts[..i].iter().flat_map(|p| header_uids(p)).collect();
                    crate::search::index_uids(shared, account, &folder, &done);
                    added += wrote.unwrap_or(0);
                    wrote = Err(f);
                    break;
                }
            }
        }
        match wrote {
            Ok(n) => {
                crate::search::index_uids(shared, account, &folder, &header_uids(&headers));
                crate::archive::attach(shared, account, &folder)?;
                added += n;
                mark = top;
                marked = true;
            }
            Err(f) => {
                out = Err(f);
                break;
            }
        }
    }
    // A listing that stopped at the deadline: what it listed is in, the mark stays for the rest.
    // A folder never fully synced keeps its mark: it is where its next quick pass starts.
    if out.is_ok() && marked && complete && synced.is_some() {
        // Left behind, the mark only makes the next quick pass list from lower down.
        if let Err(Fail::Code(_, why)) = write_for(shared, account, |c| c.execute("DELETE FROM settings WHERE key = ?1", [&mark_key])) {
            shared.log(&format!("[sync] {account}: dropping the quick mark: {why}"));
        }
    }
    // Published even when the pass stopped part way: what it committed is in the table.
    if added > 0 {
        let gen = shared.publish_list_gen(account, &folder, gen);
        shared.emit(FOLDER_CHANGED, json!({ "accountId": account, "folder": folder, "added": added, "removed": 0, "updated": 0, "listGen": gen }));
    }
    out
}

/// The stored path of `folder` (INBOX matched case-insensitively, as RFC 3501 says).
pub(crate) fn folder_path(shared: &Shared, account: &str, folder: &str) -> Result<Option<String>, EngineError> {
    shared.read(|c| {
        let sql = if is_inbox(folder) {
            "SELECT path FROM folders WHERE account_id = ?1 AND path = ?2 COLLATE NOCASE"
        } else {
            "SELECT path FROM folders WHERE account_id = ?1 AND path = ?2"
        };
        c.query_row(sql, (account, folder), |r| r.get(0)).optional()
    })
}

/// Runs `f` in one write transaction if the account still exists; `Fail::Gone` if it does not.
pub(crate) fn write_for<T>(shared: &Shared, account: &str, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, Fail> {
    not_closing(shared)?;
    let out = shared.write(|c| {
        let exists = c.query_row("SELECT 1 FROM accounts WHERE id = ?1", [account], |_| Ok(())).optional()?.is_some();
        if !exists {
            return Ok(None);
        }
        f(c).map(Some)
    })?;
    // A tap waiting on the writer goes before this pass's next unit (a batch is written in
    // several, the next one ready at once).
    shared.let_writers_in();
    out.ok_or(Fail::Gone)
}

/// `Fail::Closing` once the engine has been dropped. Checked before every write and every batch
/// fetch, so a pass outliving its engine stops within one batch.
pub(crate) fn not_closing(shared: &Shared) -> Result<(), Fail> {
    if shared.is_closing() {
        Err(Fail::Closing)
    } else {
        Ok(())
    }
}

/// `uid IN (...)` for a chunk of uids (integers only, so the text is safe to inline).
pub(crate) fn uid_list(uids: &[u32]) -> String {
    uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
}

/// Deletes the message rows of `uids` and every body, attachment and remote id row they own. Dependents
/// first (a crash then leaves a message without its cached body, never an orphan body), each
/// table in transactions of at most [`BATCH`] rows however many attachments a message has.
/// With `keep_pending`, a uid some journaled action names is kept, checked inside each transaction
/// (an action applied mid-pass is seen). An archived message stays in the folder as the phone's
/// own copy (`archive.rs`). Returns the number of message rows removed.
pub(crate) fn delete_uids(shared: &Shared, account: &str, folder: &str, uids: &[u32], keep_pending: bool) -> Result<usize, Fail> {
    // One the phone alone holds is no server's to take away.
    let uids: Vec<u32> = uids.iter().copied().filter(|u| *u < crate::archive::BASE).collect();
    for chunk in uids.chunks(BATCH) {
        crate::archive::detach(shared, account, folder, Some(chunk), folder, keep_pending)?;
    }
    let mut removed = 0;
    let guard = if keep_pending { format!(" AND uid NOT IN ({})", crate::actions::PENDING_UIDS) } else { String::new() };
    for chunk in uids.chunks(BATCH) {
        let list = uid_list(chunk);
        // `remote_ids` last: a crash before it leaves a mapping without a row, which the next pass
        // finds again under the same uid, never a row without its remote id.
        for (table, key, cols, counts) in [
            ("attachments", "(uid, section)", "uid, section", false),
            ("bodies", "uid", "uid", false),
            ("body_retry", "uid", "uid", false),
            ("messages", "uid", "uid", true),
            ("remote_ids", "uid", "uid", false),
        ] {
            let limit = if counts { MESSAGE_ROWS } else { BATCH };
            // One archived since the detach above keeps its row: the next pass detaches it.
            let guard = if counts { format!("{guard} AND uid NOT IN (SELECT uid FROM archived WHERE account_id = ?1 AND folder = ?2)") } else { guard.clone() };
            let sql = format!(
                "DELETE FROM {table} WHERE account_id = ?1 AND folder = ?2 AND {key} IN
                   (SELECT {cols} FROM {table} WHERE account_id = ?1 AND folder = ?2 AND uid IN ({list}){guard} LIMIT {limit})"
            );
            loop {
                let n = write_for(shared, account, |c| c.execute(&sql, (account, folder)))?;
                if counts {
                    removed += n;
                }
                if n == 0 {
                    break;
                }
            }
        }
        // The index follows the rows: what left `mobile.db` leaves it (a row kept for a pending
        // action stays in both).
        crate::search::forget_gone(shared, account, folder, chunk);
    }
    Ok(removed)
}

// ── Folder list ─────────────────────────────────────────────────────────────

#[derive(Clone, PartialEq, Eq)]
struct StoredFolder {
    name: String,
    special_use: Option<String>,
    delimiter: Option<String>,
    noselect: bool,
    unseen: i64,
    total: i64,
    modseq: Option<i64>,
}

pub(crate) fn sync_folder_list(shared: &Shared, backend: &mut dyn Backend, account: &str, stop: &dyn Fn() -> bool) -> Result<(), Fail> {
    let settled = shared.settled_by_folder(account);
    let infos: Vec<FolderInfo> = backend.folders_until(stop)?;

    let existing: HashMap<String, StoredFolder> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT path, name, special_use, delimiter, noselect, unseen, total, modseq FROM folders WHERE account_id = ?1",
        )?;
        let rows = st
            .query_map([account], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    StoredFolder {
                        name: r.get(1)?,
                        special_use: r.get(2)?,
                        delimiter: r.get(3)?,
                        noselect: r.get::<_, i64>(4)? != 0,
                        unseen: r.get(5)?,
                        total: r.get(6)?,
                        modseq: r.get(7)?,
                    },
                ))
            })?
            .collect::<Result<HashMap<_, _>, _>>()?;
        Ok(rows)
    })?;

    let mut upserts: Vec<(String, StoredFolder)> = Vec::new();
    for m in &infos {
        let old = existing.get(&m.path);
        // A folder STATUS skipped (\Noselect) or refused keeps the counts it had.
        let (unseen, total) = m.counts.or_else(|| old.map(|o| (o.unseen, o.total))).unwrap_or((0, 0));
        let row = StoredFolder {
            name: m.name.clone(),
            special_use: m.special_use.clone(),
            delimiter: m.delimiter.clone(),
            noselect: m.noselect,
            unseen,
            total,
            modseq: m.modseq.or_else(|| old.and_then(|o| o.modseq)),
        };
        if old != Some(&row) {
            upserts.push((m.path.clone(), row));
        }
    }
    let listed: HashSet<&str> = infos.iter().map(|m| m.path.as_str()).collect();
    // Every server lists INBOX. A reply without it is short (a dropped or truncated LIST), not a
    // mailbox whose folders were all deleted: keep what is stored rather than wipe it.
    let mut gone: Vec<&String> = if infos.iter().any(|m| is_inbox(&m.path)) {
        existing.keys().filter(|p| !listed.contains(p.as_str())).collect()
    } else {
        if !existing.is_empty() {
            shared.log(&format!("[sync] {account}: LIST without INBOX ({} names); no folder removed", infos.len()));
        }
        Vec::new()
    };
    gone.sort();

    for chunk in upserts.chunks(BATCH) {
        write_for(shared, account, |c| {
            let mut st = c.prepare_cached(
                "INSERT INTO folders (account_id, path, name, special_use, delimiter, noselect, unseen, total, modseq)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?10)
                 ON CONFLICT (account_id, path) DO UPDATE SET
                   name = excluded.name, special_use = excluded.special_use, delimiter = excluded.delimiter,
                   noselect = excluded.noselect, unseen = CASE WHEN ?9 THEN unseen ELSE excluded.unseen END,
                   total = CASE WHEN ?9 THEN total ELSE excluded.total END, modseq = excluded.modseq,
                   flags_due = CASE WHEN unseen <> excluded.unseen OR total <> excluded.total OR modseq <> excluded.modseq
                     THEN 1 ELSE flags_due END",
            )?;
            let now = shared.settled_by_folder(account);
            for (path, f) in chunk {
                // An action settled since the counts were asked for: they may be from before it, and
                // the stored ones hold it.
                let raced = now.get(path) != settled.get(path);
                st.execute((account, path, &f.name, &f.special_use, &f.delimiter, f.noselect as i64, f.unseen, f.total, raced, f.modseq))?;
            }
            Ok(())
        })?;
    }
    for path in &gone {
        // Its journaled actions can never replay; they drop before the rows go.
        crate::actions::drop_folder_actions(shared, account, path, None, crate::actions::Reason::FolderGone)?;
        let inbox = folder_path(shared, account, "INBOX")?.unwrap_or_else(|| "INBOX".into());
        delete_folder_rows(shared, account, path, &inbox)?;
        // Its remote ids too. Not in `delete_folder_rows`: a Graph or JMAP folder's first pass
        // (no stored generation yet) wipes through it, and must keep the uids a move into the
        // folder already gave.
        loop {
            let n = write_for(shared, account, |c| {
                c.execute(
                    "DELETE FROM remote_ids WHERE account_id = ?1 AND folder = ?2 AND uid IN
                       (SELECT uid FROM remote_ids WHERE account_id = ?1 AND folder = ?2 LIMIT 200)",
                    (account, path),
                )
            })?;
            if n == 0 {
                break;
            }
        }
        write_for(shared, account, |c| c.execute("DELETE FROM folders WHERE account_id = ?1 AND path = ?2", (account, path)))?;
    }
    if !upserts.is_empty() || !gone.is_empty() {
        shared.emit(FOLDERS_CHANGED, json!({ "accountId": account }));
    }
    Ok(())
}

/// Deletes every message, body and attachment row of a folder, at most [`BATCH`] rows per
/// transaction ([`MESSAGE_ROWS`] message rows). The folder's archived messages stay, in `kept_in`,
/// as the phone's own (`archive.rs`). Returns the number of message rows removed.
fn delete_folder_rows(shared: &Shared, account: &str, folder: &str, kept_in: &str) -> Result<usize, Fail> {
    crate::archive::detach(shared, account, folder, None, kept_in, false)?;
    let mut removed = 0;
    for (sql, counts) in [
        (
            "DELETE FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid IN
               (SELECT uid FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472
                AND uid NOT IN (SELECT uid FROM archived WHERE account_id = ?1 AND folder = ?2) LIMIT 25)",
            true,
        ),
        (
            "DELETE FROM bodies WHERE account_id = ?1 AND folder = ?2 AND uid IN
               (SELECT uid FROM bodies WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472 LIMIT 200)",
            false,
        ),
        (
            "DELETE FROM attachments WHERE account_id = ?1 AND folder = ?2 AND (uid, section) IN
               (SELECT uid, section FROM attachments WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472 LIMIT 200)",
            false,
        ),
        (
            "DELETE FROM body_retry WHERE account_id = ?1 AND folder = ?2 AND uid IN
               (SELECT uid FROM body_retry WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472 LIMIT 200)",
            false,
        ),
    ] {
        loop {
            let n = write_for(shared, account, |c| c.execute(sql, (account, folder)))?;
            if counts {
                removed += n;
            }
            if n == 0 {
                break;
            }
        }
    }
    // One archived while the rows went: again, so none is left under the server's numbering.
    if crate::archive::any_on_server(shared, account, folder)? {
        return Ok(removed + delete_folder_rows(shared, account, folder, kept_in)?);
    }
    crate::search::forget_folder(shared, account, folder);
    crate::archive::index_own(shared, account, folder)?;
    Ok(removed)
}

// ── Folder headers ──────────────────────────────────────────────────────────

/// What one folder pass changed since it last published; one `mobile.folder.changed` each time.
struct Pass {
    added: usize,
    removed: usize,
    updated: usize,
    /// The generation this pass stamps on the rows it writes.
    gen: i64,
}

impl Pass {
    /// Tells the page what the pass changed so far. What it changes from here on is stamped with
    /// a later generation and published on its own.
    fn publish(&mut self, shared: &Shared, account: &str, folder: &str) {
        if self.added + self.removed + self.updated == 0 {
            return;
        }
        let gen = shared.publish_list_gen(account, folder, self.gen);
        shared.emit(
            FOLDER_CHANGED,
            json!({
                "accountId": account, "folder": folder,
                "added": self.added, "removed": self.removed, "updated": self.updated, "listGen": gen,
            }),
        );
        *self = Pass { added: 0, removed: 0, updated: 0, gen: gen + 1 };
    }
}

/// One folder's full pass. `stop` (a background download's) is asked before each request and
/// write chunk; the page's passes never stop (`|| false`).
fn sync_folder(shared: &Shared, backend: &mut dyn Backend, account: &str, folder: &str, stop: &dyn Fn() -> bool) -> Result<(), Fail> {
    let stored = shared.read(|c| {
        c.query_row(
            "SELECT uid_validity, noselect, unseen, total FROM folders WHERE account_id = ?1 AND path = ?2",
            (account, folder),
            |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, i64>(1)? != 0, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)),
        )
        .optional()
    })?;
    let Some((stored_validity, noselect, old_unseen, old_total)) = stored else {
        return Err(Fail::Gone);
    };
    if noselect {
        return Ok(());
    }
    let mut pass = Pass { added: 0, removed: 0, updated: 0, gen: shared.list_gen(account, folder)? + 1 };
    let out = sync_folder_pass(shared, backend, account, folder, stored_validity, &mut pass, stop);
    // Published even when the pass failed part-way: what it committed is in the table.
    pass.publish(shared, account, folder);
    let (unseen, total) = out?;
    if (unseen, total) != (old_unseen, old_total) {
        shared.emit(FOLDERS_CHANGED, json!({ "accountId": account }));
    }
    Ok(())
}

/// The pass itself; returns the folder's `(unseen, total)` as the server counts them.
fn sync_folder_pass(
    shared: &Shared,
    backend: &mut dyn Backend,
    account: &str,
    folder: &str,
    stored_validity: Option<i64>,
    pass: &mut Pass,
    stop: &dyn Fn() -> bool,
) -> Result<(i64, i64), Fail> {
    go_on(shared, stop)?;
    // Read before the folder is counted: an action that settles from here on may be missing in the
    // counts and flags this pass reads, and is in the stored ones already.
    let mut counted = shared.settles(account, folder).settled;
    let mbox = backend.select(folder)?;
    let validity = mbox.uid_validity;
    if stored_validity != Some(validity) {
        // The folder's uids now name other messages: a journaled action applied under another
        // generation drops with GONE (it would hit someone else's message), then every row goes.
        crate::actions::drop_folder_actions(shared, account, folder, Some(validity), crate::actions::Reason::Gone)?;
        pass.removed += delete_folder_rows(shared, account, folder, folder)?;
        write_for(shared, account, |c| {
            c.execute(
                "UPDATE folders SET uid_validity = ?3, uid_next = NULL, full_from_ms = NULL WHERE account_id = ?1 AND path = ?2",
                (account, folder, validity),
            )
        })?;
        counted = shared.settles(account, folder).settled;
    }

    let here = FolderRow::new(folder, Some(validity));
    let bounds = crate::offline::bounds(shared, account, now_ms());
    let backend::Window { uids: window, unseen } = backend.window(folder, bounds.fetch_from)?;
    let in_window: HashSet<u32> = window.iter().copied().collect();
    // Read before the flag FETCH: whether this pass may clear a disagreeing override (see
    // `write_flags`) is judged against it.
    let at = shared.settles(account, folder);
    let existing: HashMap<u32, Held> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT uid, seen, flagged, local_seen IS NOT NULL OR local_flagged IS NOT NULL OR local_deleted IS NOT NULL,
                    out_of_window_ms, date_ms, answered,
                    EXISTS (SELECT 1 FROM archived a WHERE a.account_id = ?1 AND a.folder = ?2 AND a.uid = messages.uid)
             FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472",
        )?;
        let rows = st
            .query_map((account, folder), |r| {
                Ok((
                    r.get::<_, i64>(0)? as u32,
                    Held {
                        seen: r.get::<_, i64>(1)? != 0,
                        flagged: r.get::<_, i64>(2)? != 0,
                        overridden: r.get(3)?,
                        out_of_window_ms: r.get(4)?,
                        date_ms: r.get(5)?,
                        answered: r.get::<_, i64>(6)? != 0,
                        archived: r.get(7)?,
                    },
                ))
            })?
            .collect::<Result<HashMap<_, _>, _>>()?;
        Ok(rows)
    })?;

    // New rows, newest uid first so the top of the list fills first. The newest batch is listed
    // before anything else of the pass: the flags of every held row, and the older batches, take
    // long in a large folder.
    let mut new: Vec<u32> = window.iter().copied().filter(|u| !existing.contains_key(u)).collect();
    new.sort_unstable_by(|a, b| b.cmp(a));
    let mut chunks = new.chunks(BATCH);
    if let Some(newest) = chunks.next() {
        add_new(shared, backend, account, &here, newest, pass, stop)?;
        pass.publish(shared, account, folder);
    }

    // Flags of the rows already held in the window. None held (a new or emptied folder): no read,
    // since `UID FETCH n:*` on an empty mailbox is an error on some servers. A row is written when
    // the server's flags changed or it carries a local override that may now clear.
    let held: Vec<u32> = window.iter().copied().filter(|u| existing.contains_key(u)).collect();
    let mut flags = backend.flags(&here, &held)?;
    flags.retain(|(uid, _)| in_window.contains(uid));
    // Rows kept from before the window (a search stored them, the archive keeps them).
    let older: Vec<u32> = existing.iter().filter(|(u, h)| !in_window.contains(u) && h.date_ms < bounds.fetch_from).map(|(u, _)| *u).collect();
    if !older.is_empty() {
        flags.extend(backend.older_flags(&here, &older)?);
    }
    let changes: Vec<(u32, backend::Flags)> = flags
        .iter()
        .filter_map(|(uid, fl)| {
            let held = existing.get(uid)?;
            (fl.seen != held.seen || fl.flagged != held.flagged || fl.answered != held.answered || held.overridden).then_some((*uid, *fl))
        })
        .collect();
    for chunk in changes.chunks(BATCH) {
        pass.updated += write_for(shared, account, |c| write_flags(shared, c, account, folder, chunk, pass.gen, at, counted))?;
        let uids: Vec<u32> = chunk.iter().map(|(uid, _)| *uid).collect();
        crate::search::reflag(shared, account, folder, &uids);
    }

    // Rows no longer in the window: expunged or moved away (dated inside the window the pass
    // listed), or aged out of the window the account keeps. A row dated between the two (Premium's
    // `all` lapsed: listed from 3 months, kept from the start) stays: a lapse never deletes what is
    // on the phone. A row a journaled action names stays until that action settles: replay decides
    // (GONE removes it). A row outside the window that a server search stored, or the user opened,
    // within the last 30 days stays whatever the pass lists (`out_of_window_ms`).
    let now = now_ms();
    let mut gone: Vec<u32> = existing
        .iter()
        .filter(|(u, h)| !in_window.contains(u) && !h.out_of_window_ms.is_some_and(|m| now - m <= OUT_OF_WINDOW_KEEP_MS))
        .filter(|(_, h)| h.date_ms >= bounds.fetch_from || (h.date_ms < bounds.keep_from && !h.archived))
        .map(|(u, _)| *u)
        .collect();
    gone.sort_unstable();
    pass.removed += delete_uids(shared, account, folder, &gone, true)?;

    // Rows a server search stored before sync fetched them: in the window now, so they join the
    // list (see `store_found`).
    let found: Vec<u32> = existing.iter().filter(|(u, h)| in_window.contains(u) && h.out_of_window_ms.is_some()).map(|(u, _)| *u).collect();
    for chunk in found.chunks(BATCH) {
        not_closing(shared)?;
        pass.added += write_for(shared, account, |c| {
            let mut st = c.prepare_cached(
                "UPDATE messages SET out_of_window_ms = NULL, list_gen = ?4 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
            )?;
            let mut n = 0;
            for u in chunk {
                n += st.execute((account, folder, *u as i64, pass.gen))?;
            }
            Ok(n)
        })?;
    }

    // The rest of the new rows.
    for chunk in chunks {
        add_new(shared, backend, account, &here, chunk, pass, stop)?;
    }

    let total = mbox.total;
    write_for(shared, account, |c| {
        // An action settled meanwhile (`?8`): the counts read are not kept, and rows whose flags came
        // after it landed may disagree with the stored ones, so the folder is due once more.
        // A completed pass holds the whole window: a cut quick pass's mark is spent.
        c.execute("DELETE FROM settings WHERE key = ?1", [quick_mark_key(account, folder)])?;
        c.execute(
            "UPDATE folders SET uid_next = ?3, unseen = CASE WHEN ?8 THEN unseen ELSE ?4 END, total = CASE WHEN ?8 THEN total ELSE ?5 END,
               synced_ms = ?6, full_from_ms = ?7, modseq = COALESCE(?9, modseq), flags_due = ?8 WHERE account_id = ?1 AND path = ?2",
            (account, folder, mbox.uid_next, unseen, total, now_ms(), bounds.fetch_from, shared.settles(account, folder).settled != counted, mbox.modseq),
        )
    })?;
    backend.pass_done(folder)?;
    shared.pass_completed(account, folder, at);
    match fill_message_ids(shared, backend, account, &here, stop) {
        // The list is complete without them; the next pass asks again.
        Err(Fail::Code(_, why)) => shared.log(&format!("[sync] {account}: reading message ids: {why}")),
        out => out?,
    }
    Ok((unseen, total))
}

/// Reads the server's own message ids (`Backend::message_ids`) of the held rows that have none
/// yet, last of a pass: no list waits for them.
fn fill_message_ids(shared: &Shared, backend: &mut dyn Backend, account: &str, here: &FolderRow, stop: &dyn Fn() -> bool) -> Result<(), Fail> {
    if !backend.has_message_ids() {
        return Ok(());
    }
    let folder = here.path.as_str();
    let uids: Vec<u32> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT uid FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472 AND gm_msgid IS NULL ORDER BY uid DESC",
        )?;
        let rows = st.query_map((account, folder), |r| r.get(0))?.collect();
        rows
    })?;
    for chunk in uids.chunks(BATCH) {
        go_on(shared, stop)?;
        let ids = backend.message_ids(here, chunk)?;
        for part in ids.chunks(MESSAGE_ROWS) {
            write_for(shared, account, |c| {
                let mut st = c.prepare_cached("UPDATE messages SET gm_msgid = ?4 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
                part.iter().try_for_each(|(uid, id)| st.execute((account, folder, *uid, id)).map(|_| ()))
            })?;
        }
    }
    Ok(())
}

/// Fetches and stores the headers of `chunk`, outside any transaction and then in short ones.
fn add_new(
    shared: &Shared,
    backend: &mut dyn Backend,
    account: &str,
    here: &FolderRow,
    chunk: &[u32],
    pass: &mut Pass,
    stop: &dyn Fn() -> bool,
) -> Result<(), Fail> {
    let folder = here.path.as_str();
    // A long WAL is caught up before the next batch joins it (`db.rs` `Checkpointer`).
    shared.bulk_gate();
    go_on(shared, stop)?;
    let headers = backend.headers(here, chunk)?;
    // Rows in short units, the index once per batch: what was written joins it either way.
    let mut written = 0;
    let mut failed = None;
    for part in headers.chunks(MESSAGE_ROWS) {
        match write_for(shared, account, |c| insert_headers(c, account, folder, part, pass.gen)) {
            Ok(n) => {
                pass.added += n;
                written += part.len();
            }
            Err(f) => {
                failed = Some(f);
                break;
            }
        }
    }
    crate::search::index_uids(shared, account, folder, &header_uids(&headers[..written]));
    crate::archive::attach(shared, account, folder)?;
    failed.map_or(Ok(()), Err)
}

/// A held row as a pass starts: the server's flags, whether any `local_*` override is set and its
/// out-of-window mark.
struct Held {
    seen: bool,
    flagged: bool,
    answered: bool,
    overridden: bool,
    /// When a server search stored the row or the user last opened it, for a row outside the window.
    out_of_window_ms: Option<i64>,
    date_ms: i64,
    /// Kept in the phone's archive: never aged out.
    archived: bool,
}

/// Writes the server's flags of `chunk` (one write transaction) and settles local overrides: an
/// override a journaled action still names is never touched; otherwise it clears when the server
/// agrees with it. One the server disagrees with clears only on the second consecutive pass that
/// started after the folder's last settled action, with none settling during it
/// (`Shared::may_clear_disagreeing`): a server whose replicas lag may report the old flags for a
/// pass or so after it accepted the change. The answered flag has no override: it is the server's,
/// except that a row an `answered` action still names (a reply the phone sent, `actions::
/// journal_answered`) stays answered until the server has it too.
/// `counted`: how many actions had settled when the pass began. With more since, flags that
/// disagree with an override may be from before its action landed: the row keeps its own `seen`.
/// Returns how many rows now list differently.
fn write_flags(
    shared: &Shared,
    c: &Connection,
    account: &str,
    folder: &str,
    chunk: &[(u32, backend::Flags)],
    gen: i64,
    at: crate::db::Settles,
    counted: u64,
) -> rusqlite::Result<usize> {
    let pending: HashSet<u32> = {
        let mut st = c.prepare_cached(crate::actions::PENDING_UIDS)?;
        let rows = st.query_map((account, folder), |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>()?;
        rows.into_iter().map(|u| u as u32).collect()
    };
    let answering: HashSet<u32> = {
        let mut st = c.prepare_cached(&format!("{} AND p.kind = 'answered'", crate::actions::PENDING_UIDS))?;
        let rows = st.query_map((account, folder), |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>()?;
        rows.into_iter().map(|u| u as u32).collect()
    };
    let settled = shared.may_clear_disagreeing(account, folder, at);
    let raced = shared.settles(account, folder).settled != counted;
    let mut listed = c.prepare_cached(
        "SELECT COALESCE(local_seen, seen), COALESCE(local_flagged, flagged), COALESCE(local_deleted, 0)
         FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
    )?;
    let mut update = c.prepare_cached(
        "UPDATE messages SET seen = CASE WHEN ?10 AND NOT ?7 AND local_seen <> ?4 THEN seen ELSE ?4 END, flagged = ?5, list_gen = ?6, answered = ?9,
           local_seen = CASE WHEN ?7 THEN local_seen WHEN local_seen = ?4 OR ?8 THEN NULL ELSE local_seen END,
           local_flagged = CASE WHEN ?7 THEN local_flagged WHEN local_flagged = ?5 OR ?8 THEN NULL ELSE local_flagged END,
           local_deleted = CASE WHEN ?7 OR NOT ?8 THEN local_deleted ELSE NULL END
         WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
    )?;
    let mut n = 0;
    for (uid, fl) in chunk {
        let (seen, flagged) = (&fl.seen, &fl.flagged);
        let read = |st: &mut rusqlite::CachedStatement<'_>| {
            st.query_row((account, folder, *uid as i64), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
                .optional()
        };
        let Some(before) = read(&mut listed)? else { continue };
        let answered = fl.answered || answering.contains(uid);
        update.execute((account, folder, *uid as i64, *seen as i64, *flagged as i64, gen, pending.contains(uid), settled, answered as i64, raced))?;
        if read(&mut listed)? != Some(before) {
            n += 1;
        }
    }
    Ok(n)
}

pub(crate) fn insert_headers(c: &Connection, account: &str, folder: &str, headers: &[Header], gen: i64) -> rusqlite::Result<usize> {
    let mut st = c.prepare_cached(
        "INSERT INTO messages
           (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged,
            has_attachments, message_id, to_json, size, list_gen, thread_json, unsub_json, answered)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '', ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT (account_id, folder, uid) DO UPDATE SET
           subject = excluded.subject, from_name = excluded.from_name, from_address = excluded.from_address,
           date_ms = excluded.date_ms, seen = excluded.seen, flagged = excluded.flagged,
           answered = CASE WHEN messages.uid IN (SELECT j.value FROM pending_actions p, json_each(p.uids_json) j
                                                  WHERE p.account_id = ?1 AND p.folder = ?2 AND p.kind = 'answered')
                           THEN max(messages.answered, excluded.answered) ELSE excluded.answered END,
           has_attachments = excluded.has_attachments, message_id = excluded.message_id,
           to_json = excluded.to_json, size = excluded.size, list_gen = excluded.list_gen,
           thread_json = excluded.thread_json, unsub_json = excluded.unsub_json",
    )?;
    let mut n = 0;
    for h in headers {
        let to: Vec<Value> = h.to.iter().map(|a| json!({ "name": a.name, "address": a.address })).collect();
        let thread = thread_json(h);
        n += st.execute(rusqlite::params![
            account,
            folder,
            h.uid as i64,
            &h.subject,
            h.from.name.as_deref().unwrap_or(""),
            &h.from.address,
            header_date_ms(h),
            has_flag(&h.flags, "\\Seen") as i64,
            has_flag(&h.flags, "\\Flagged") as i64,
            h.has_attachments as i64,
            h.message_id.as_deref().unwrap_or(""),
            Value::Array(to).to_string(),
            h.size.unwrap_or(0) as i64,
            gen,
            thread,
            crate::unsubscribe::unsub_json(h),
            has_flag(&h.flags, "\\Answered") as i64,
        ])?;
    }
    Ok(n)
}

fn header_uids(headers: &[Header]) -> Vec<u32> {
    headers.iter().map(|h| h.uid).collect()
}

/// Stores the headers a server search found (`Backend::search`): the same rows sync writes, 200
/// per transaction, each indexed right after its chunk commits. One older than the sync window is
/// marked `out_of_window_ms = now` (a row already held and aged out is marked again), so sync keeps
/// it for 30 days past this mark. A row in the window that sync has not fetched yet is marked too:
/// it stays out of the folder list and of the quick pass's and the notifications' marks (a hit
/// newer than the list's top would otherwise make the next quick pass skip what lies between, and
/// be announced as new mail the user just saw) until the next full pass of the folder takes it into
/// the list. Nothing in the list changes. Returns the stored uids, in the order given.
pub(crate) fn store_found(shared: &Shared, account: &str, folder: &str, headers: &[Header]) -> Result<Vec<u32>, Fail> {
    let now = now_ms();
    let start = crate::offline::bounds(shared, account, now).fetch_from;
    let held: HashSet<u32> = shared.read(|c| {
        let mut st = c.prepare_cached("SELECT 1 FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
        let mut out = HashSet::new();
        for h in headers {
            if st.query_row((account, folder, h.uid as i64), |_| Ok(())).optional()?.is_some() {
                out.insert(h.uid);
            }
        }
        Ok(out)
    })?;
    let gen = shared.list_gen(account, folder)?;
    for chunk in headers.chunks(MESSAGE_ROWS) {
        not_closing(shared)?;
        write_for(shared, account, |c| {
            insert_headers(c, account, folder, chunk, gen)?;
            let mut mark = c.prepare_cached("UPDATE messages SET out_of_window_ms = ?4 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
            for h in chunk.iter().filter(|h| header_date_ms(h) < start || !held.contains(&h.uid)) {
                mark.execute((account, folder, h.uid as i64, now))?;
            }
            Ok(())
        })?;
        crate::search::index_uids_soon(shared, account, folder, &header_uids(chunk));
    }
    crate::archive::attach(shared, account, folder)?;
    Ok(header_uids(headers))
}

/// What a reply needs beyond the list row (`messages.thread_json`): `{cc, replyTo: [{name,
/// address}], references: [id], inReplyTo, date, automated, listId}`, so preparing a reply needs no
/// server, and the threaded list (`threads.rs`) joins a reply to its conversation. `automated`:
/// the message carries a mailing-list, `Precedence` or auto-reply header (quick replies stay off
/// for it, `ai.rs`); no key when that is not known (a row synced before it, or a Graph or JMAP
/// header without a list header).
fn thread_json(h: &Header) -> String {
    let list = |l: &[mailvault_core::imap::EmailAddress]| -> Vec<Value> {
        l.iter().map(|a| json!({ "name": a.name, "address": a.address })).collect()
    };
    let automated = [&h.list_unsubscribe, &h.list_id, &h.precedence, &h.auto_reply]
        .iter()
        .any(|v| v.as_deref().is_some_and(|s| !s.trim().is_empty()));
    // IMAP's header fetch always asks for those headers, so their absence is an answer. A Graph or
    // JMAP header may simply not carry them: there only a list header found is known.
    let known = automated || !matches!(h.source.as_deref(), Some("graph" | "jmap"));
    let mut v = json!({
        "cc": list(&h.cc),
        "replyTo": h.reply_to.iter().map(|a| json!({ "name": a.name, "address": a.address })).collect::<Vec<_>>(),
        "references": h.references.clone().unwrap_or_default(),
        "inReplyTo": h.in_reply_to.clone(),
        "date": h.date.clone().or_else(|| h.message_date.clone()),
    });
    // The receiving server's Authentication-Results: the BIMI logo's DMARC check (bimi.rs).
    if let Some(auth) = h.authentication_results.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        v["authResults"] = json!(auth);
    }
    if known {
        v["automated"] = json!(automated);
        // An auto-tag rule's "Mailing-list header present" (`auto_tags.rs`): the List-ID, or
        // `null` for none. No key when that is not known, as for `automated`.
        v["listId"] = json!(h.list_id.as_deref().map(str::trim).filter(|s| !s.is_empty()));
    }
    v.to_string()
}

/// When the message arrived (INTERNALDATE, which the window is judged by too), else its `Date:`.
pub(crate) fn header_date_ms(h: &Header) -> i64 {
    h.internal_date
        .as_deref()
        .and_then(rfc3339_ms)
        .or_else(|| h.date.as_deref().and_then(mailvault_core::maildir::header_date_secs).map(|s| s * 1000))
        .unwrap_or(0)
}

// ── Time ────────────────────────────────────────────────────────────────────

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The first instant of the default window's first day (UTC): [`WINDOW_DAYS`] days before today.
/// An account's own window is `offline::bounds`.
pub(crate) fn window_start_ms(now_ms: i64) -> i64 {
    (now_ms.div_euclid(DAY_MS) - WINDOW_DAYS) * DAY_MS
}

/// `SINCE dd-Mon-yyyy` for the day `start_ms` falls on (IMAP dates are whole days).
pub(crate) fn since_criteria(start_ms: i64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (y, m, d) = civil_from_days(start_ms.div_euclid(DAY_MS));
    format!("SINCE {d:02}-{}-{y}", MONTHS[(m - 1) as usize])
}

/// Epoch ms of the RFC 3339 form core writes an INTERNALDATE in (`2026-01-01T12:00:00+02:00`,
/// optional fraction, `Z` accepted).
pub(crate) fn rfc3339_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if !s.is_ascii() {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> {
        let t = s.get(a..b)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok()).flatten()
    };
    if s.len() < 20 || &s[4..5] != "-" || &s[7..8] != "-" || !matches!(&s[10..11], "T" | "t" | " ") || &s[13..14] != ":" || &s[16..17] != ":" {
        return None;
    }
    let (y, mo, d, h, mi, sec) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut rest = &s[19..];
    let mut frac_ms = 0;
    if let Some(r) = rest.strip_prefix('.') {
        let digits = r.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let ms_text: String = r[..digits].chars().chain("000".chars()).take(3).collect();
        frac_ms = ms_text.parse::<i64>().ok()?;
        rest = &r[digits..];
    }
    let offset_min = match rest {
        "Z" | "z" => 0,
        o if o.len() == 6 && (o.starts_with('+') || o.starts_with('-')) && &o[3..4] == ":" => {
            let hh: i64 = o[1..3].parse().ok()?;
            let mm: i64 = o[4..6].parse().ok()?;
            let sign = if o.starts_with('-') { -1 } else { 1 };
            sign * (hh * 60 + mm)
        }
        _ => return None,
    };
    let secs = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec - offset_min * 60;
    Some(secs * 1000 + frac_ms)
}

// ── RPCs ────────────────────────────────────────────────────────────────────

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn account_exists(engine: &Engine, account: &str) -> Result<bool, RpcError> {
    engine
        .read(|c| c.query_row("SELECT 1 FROM accounts WHERE id = ?1", [account], |_| Ok(())).optional().map(|o| o.is_some()))
        .map_err(internal)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshParams {
    account_id: String,
    #[serde(default)]
    folder: Option<String>,
}

/// `mobile.sync.refresh {accountId, folder?}` -> `{queued: true}`. Queues the pass and returns;
/// the worker thread does the network work and reports through events.
pub(crate) fn refresh(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RefreshParams = parse(params)?;
    if !account_exists(engine, &p.account_id)? {
        return Err(RpcError::Invalid("unknown account".into()));
    }
    // A refresh is the user asking for the server now: queued actions go too, backoff forgiven.
    if crate::actions::has_pending(engine.shared(), Some(&p.account_id)) {
        engine.replay().wake(engine.shared(), Some(&p.account_id));
    }
    engine
        .sync_worker()
        .enqueue_first(engine.shared(), Job::refresh(&p.account_id, p.folder.as_deref()))
        .map_err(RpcError::Internal)?;
    Ok(json!({ "queued": true }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FoldersParams {
    account_id: String,
}

struct ListedFolder {
    path: String,
    name: String,
    special_use: Option<String>,
    delimiter: Option<String>,
    noselect: bool,
    unseen: i64,
    total: i64,
}

/// Sort rank among siblings: Inbox, Drafts, Sent, Archive, Junk, Trash, then the rest.
fn rank(f: &ListedFolder) -> u8 {
    if is_inbox(&f.path) {
        return 0;
    }
    match f.special_use.as_deref().map(str::to_ascii_lowercase).as_deref() {
        Some("\\inbox") => 0,
        Some("\\drafts") => 1,
        Some("\\sent") => 2,
        Some("\\archive") => 3,
        Some("\\junk") => 4,
        Some("\\trash") => 5,
        _ => 6,
    }
}

/// The rows (`m`) a folder's stored unread count is corrected by: every one the server counts, so
/// one from beyond the synced window too, but not a row the server has not (a staged one).
pub(crate) const COUNTED: &str = "m.uid < 3221225472";

/// Named index: SQLite would walk every row of the folder by its key instead.
const FOLDERS_SQL: &str = "
SELECT path, name, special_use, delimiter, noselect,
       MAX(0, unseen + COALESCE((
         SELECT SUM((m.local_deleted IS NULL AND COALESCE(m.local_seen, m.seen) = 0) - (m.seen = 0))
         FROM messages m INDEXED BY messages_overridden
         WHERE m.account_id = f.account_id AND m.folder = f.path
           AND (m.local_seen IS NOT NULL OR m.local_deleted IS NOT NULL)
           AND m.uid < 3221225472), 0)),
       total
FROM folders f WHERE account_id = ?1";

/// The unread count the folder list shows for `folder`.
pub(crate) fn shown_unseen(c: &Connection, account: &str, folder: &str) -> rusqlite::Result<Option<i64>> {
    c.prepare_cached(&format!("{FOLDERS_SQL} AND path = ?2"))?.query_row((account, folder), |r| r.get(5)).optional()
}

/// `mobile.folders.list {accountId}` -> `{folders: [{path, name, specialUse, delimiter, unseen, total, depth,
/// noselect}]}`: the folder tree flattened depth first, each level sorted by [`rank`] and then by
/// name. A folder sits under its parent when the parent is listed; a special-use folder is never
/// hoisted out of its parent. `unseen` is the server's count at the last pass, corrected by what was
/// read, marked unread or deleted here since: only rows that pass listed, whose flags the next one
/// reads again.
pub(crate) fn folders_list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: FoldersParams = parse(params)?;
    let folders: Vec<ListedFolder> = engine
        .read(|c| {
            let mut st = c.prepare_cached(FOLDERS_SQL)?;
            let rows = st
                .query_map([&p.account_id], |r| {
                    Ok(ListedFolder {
                        path: r.get(0)?,
                        name: r.get(1)?,
                        special_use: r.get(2)?,
                        delimiter: r.get(3)?,
                        noselect: r.get::<_, i64>(4)? != 0,
                        unseen: r.get(5)?,
                        total: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .map_err(internal)?;

    let index: HashMap<&str, usize> = folders.iter().enumerate().map(|(i, f)| (f.path.as_str(), i)).collect();
    let parent_of = |f: &ListedFolder| -> Option<usize> {
        let d = f.delimiter.as_deref().filter(|d| !d.is_empty())?;
        let (parent, _) = f.path.rsplit_once(d)?;
        index.get(parent).copied()
    };
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); folders.len()];
    let mut roots: Vec<usize> = Vec::new();
    for (i, f) in folders.iter().enumerate() {
        match parent_of(f) {
            Some(pi) if pi != i => children[pi].push(i),
            _ => roots.push(i),
        }
    }
    let order = |v: &mut Vec<usize>| {
        v.sort_by(|&a, &b| {
            let (fa, fb) = (&folders[a], &folders[b]);
            (rank(fa), fa.name.to_lowercase(), &fa.path).cmp(&(rank(fb), fb.name.to_lowercase(), &fb.path))
        })
    };
    order(&mut roots);
    for c in children.iter_mut() {
        order(c);
    }
    let mut out = Vec::with_capacity(folders.len());
    let mut stack: Vec<(usize, usize)> = roots.iter().rev().map(|&i| (i, 0)).collect();
    while let Some((i, depth)) = stack.pop() {
        let f = &folders[i];
        out.push(json!({
            "path": f.path, "name": f.name, "specialUse": f.special_use, "delimiter": f.delimiter,
            "unseen": f.unseen, "total": f.total, "depth": depth, "noselect": f.noselect,
        }));
        stack.extend(children[i].iter().rev().map(|&c| (c, depth + 1)));
    }
    Ok(json!({ "folders": out }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The unread correction reads the few overridden rows, never the folder's whole mail.
    #[test]
    fn the_folder_list_reads_only_the_overridden_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let plan: Vec<String> = e
            .read(|c| c.prepare(&format!("EXPLAIN QUERY PLAN {FOLDERS_SQL}"))?.query_map(["a"], |r| r.get(3))?.collect())
            .unwrap();
        assert!(plan.iter().any(|l| l.contains("messages_overridden")), "{plan:?}");
    }

    #[test]
    fn since_is_90_days_back() {
        // 2026-11-06T10:00:00Z -> 2026-08-08.
        let now = days_from_civil(2026, 11, 6) * DAY_MS + 10 * 3_600_000;
        assert_eq!(since_criteria(window_start_ms(now)), "SINCE 08-Aug-2026");
    }

    #[test]
    fn rfc3339_reads_core_internaldate() {
        let base = days_from_civil(2026, 1, 1) * 86_400_000 + 12 * 3_600_000;
        assert_eq!(rfc3339_ms("2026-01-01T12:00:00+00:00"), Some(base));
        assert_eq!(rfc3339_ms("2026-01-01T14:00:00+02:00"), Some(base));
        assert_eq!(rfc3339_ms("2026-01-01T12:00:00.250Z"), Some(base + 250));
        assert_eq!(rfc3339_ms("Thu, 01 Jan 2026 12:00:00 +0000"), None);
        assert_eq!(rfc3339_ms(""), None);
    }

    fn count(e: &Engine, table: &str) -> i64 {
        e.read(|c| c.query_row(&format!("SELECT count(*) FROM {table} WHERE folder = 'INBOX'"), [], |r| r.get(0))).unwrap()
    }

    fn sync_ok(e: &Engine, account: &str, folder: Option<&str>) {
        let job = Job::new(account, folder);
        match sync_job(e.shared(), &job, &std::cell::Cell::new(false)) {
            Ok(()) => {}
            Err(Fail::Code(code, why)) => panic!("sync failed: {} {why}", code.as_str()),
            Err(_) => panic!("sync stopped early"),
        }
    }

    /// A download pass fetches bodies of mail already listed: it is not a check for new mail, so
    /// it tells the page nothing. The foreground downloader runs one per account after every
    /// check, and each one used to put "Checking N accounts" back in the list header.
    #[test]
    fn a_download_pass_reports_no_sync_state() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut mb = Mailbox::new("INBOX");
        for uid in 1..=3u32 {
            mb.add(
                Message::new(uid, format!("From: a <a@example.com>\nSubject: s{uid}\nMessage-ID: <d{uid}@x>\n\nbody {uid}\n"))
                    .with_internal_ms(now_ms() - DAY_MS + uid as i64),
            );
        }
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        e.set_front_downloads_for_tests(false);
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        sync_ok(&e, &account, Some("INBOX"));

        // Only what this thread's pass says: the worker's own passes run on another thread.
        let here = std::thread::current().id();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        e.set_event_sink(move |name, payload| {
            if name == SYNC_STATE && std::thread::current().id() == here {
                sink.lock().unwrap().push(payload);
            }
        });
        crate::background::set_in_front(e.shared(), true);
        let job = Job { account: account.clone(), folder: Some("INBOX".into()), quick: true, download: true, front: true, deadline: Some(Instant::now() + std::time::Duration::from_secs(30)), quiet: false, list: false, due: false };
        let (ended, _) = run_job(e.shared(), &job, &|| {});
        assert!(matches!(ended, Ended::Done));
        assert_eq!(*seen.lock().unwrap(), Vec::<Value>::new());

        // A check still reports its start and end.
        run_job(e.shared(), &Job::new(&account, Some("INBOX")), &|| {});
        let states: Vec<String> = seen.lock().unwrap().iter().map(|v| v["state"].as_str().unwrap_or("").to_string()).collect();
        assert_eq!(states, ["syncing", "idle"]);
    }

    /// A refresh (the folder list and INBOX) of an account whose INBOX is known reads INBOX before
    /// it lists every folder: the STATUS of each folder used to come first, so new mail waited for
    /// a round trip per folder, once per account in All Inboxes or a group's inbox.
    #[test]
    fn a_refresh_reads_inbox_before_the_folder_list() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, "From: a <a@example.com>\nSubject: s1\nMessage-ID: <o1@x>\n\nbody\n".to_string()).with_internal_ms(now_ms() - DAY_MS));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb).mailbox(Mailbox::new("Later")));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        e.set_front_downloads_for_tests(false);
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        // A never synced account lists first: INBOX is not known yet.
        sync_ok(&e, &account, None);

        let before = server.commands().len();
        sync_ok(&e, &account, None);
        let pass: Vec<String> = server.commands()[before..].iter().map(|c| c.to_uppercase()).collect();
        let at = |f: &dyn Fn(&str) -> bool| pass.iter().position(|c| f(c)).unwrap_or_else(|| panic!("not in the pass: {pass:?}"));
        let inbox = at(&|c| (c.contains("SELECT") || c.contains("EXAMINE")) && c.contains("INBOX"));
        let list = at(&|c| c.contains(" LIST ") || c.contains(" XLIST "));
        assert!(inbox < list, "INBOX after the folder list: {pass:?}");
        // The list still runs, after INBOX.
        assert!(pass.iter().any(|c| c.contains("STATUS") && c.contains("LATER")), "{pass:?}");
    }

    /// Removing a window whose messages own more than 200 body and attachment rows stays inside
    /// 200 rows per write transaction, and leaves nothing behind.
    #[test]
    fn removal_with_many_dependents_keeps_transactions_small() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let recent = now_ms() - 2 * DAY_MS;
        let mut mb = Mailbox::new("INBOX");
        for uid in 1..=250u32 {
            mb.add(
                Message::new(uid, format!("From: a{uid} <a{uid}@example.com>\nSubject: s{uid}\nMessage-ID: <r{uid}@x>\n\nbody\n"))
                    .with_internal_ms(recent + uid as i64),
            );
        }
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();

        e.shared().max_txn_rows(true);
        sync_ok(&e, &account, None);
        assert_eq!(count(&e, "messages"), 250);
        let first = e.shared().max_txn_rows(false);
        assert!(first <= 200, "the first sync wrote {first} rows in one transaction");

        // A cached body and three attachments for every message: 1000 dependent rows.
        e.write(|c| {
            for uid in 1..=250i64 {
                c.execute("INSERT INTO bodies (account_id, folder, uid, text) VALUES (?1, 'INBOX', ?2, 'b')", (&account, uid))?;
                for section in ["2", "3", "4"] {
                    c.execute(
                        "INSERT INTO attachments (account_id, folder, uid, section, filename, mime) VALUES (?1, 'INBOX', ?2, ?3, 'f', 'x/y')",
                        (&account, uid, section),
                    )?;
                }
            }
            Ok(())
        })
        .unwrap();
        server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&(1..=250).collect::<Vec<_>>(), false));

        e.shared().max_txn_rows(true);
        sync_ok(&e, &account, Some("INBOX"));
        let max = e.shared().max_txn_rows(false);
        assert!(max > 0 && max <= 200, "a removal transaction changed {max} rows");
        for t in ["messages", "bodies", "attachments"] {
            assert_eq!(count(&e, t), 0, "{t}");
        }
    }

    #[test]
    fn coalescing() {
        let a = |f: Option<&str>| Job::new("a", f);
        assert!(a(None).covers(&a(Some("INBOX"))));
        assert!(a(None).covers(&a(Some("inbox"))));
        assert!(!a(None).covers(&a(Some("Sent"))));
        assert!(!a(Some("INBOX")).covers(&a(None)));
        assert!(a(Some("Sent")).covers(&a(Some("Sent"))));
        assert!(!a(None).covers(&Job::new("b", None)));
        // A full pass covers a background run's quick one, not the other way round.
        let quick = Job { quick: true, ..a(Some("INBOX")) };
        assert!(a(None).covers(&quick));
        assert!(a(Some("INBOX")).covers(&quick));
        assert!(!quick.covers(&a(Some("INBOX"))));
        assert!(quick.covers(&quick.clone()));
        // The user's refresh of a folder lists after it: a plain pass of the folder does not cover it.
        let sent = Job::refresh("a", Some("Sent"));
        assert!(sent.covers(&a(Some("Sent"))));
        assert!(!a(Some("Sent")).covers(&sent));
        assert_eq!(Job::refresh("a", Some("INBOX")), a(None));
    }
}
