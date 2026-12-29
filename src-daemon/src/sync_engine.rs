//! Sync Engine — background email synchronization.
//!
//! Owns all IMAP connections and writes to local Maildir + cache.
//! The app never calls IMAP directly — it reads from local storage
//! and listens for sync events.

use crate::contacts_index::ContactsState;
use crate::netgate::NetGate;
use crate::imap::{self, ImapConfig, EmailHeader as ImapEmailHeader};
use crate::imap::pool::{retry_once_on_dead_socket, ImapPool, PooledSessionGuard};
use mailvault_core::net::{self, ConnectionFailure};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::Mutex;
use tracing::{info, warn};

/// Result of a single account sync.
#[derive(Debug, Clone, Serialize)]
pub struct SyncResult {
    pub account_id: String,
    pub mailbox: String,
    pub new_emails: usize,
    /// Of `new_emails`, the ones that actually *arrived* since the last sync.
    /// A cold cache and a UID gap too wide to range-fetch both resolve with a
    /// whole page of headers, most of them years old — writing them is a
    /// backfill, and announcing them as new mail is how a 1600-message INBOX
    /// produced a "500 new emails" banner. Only this number is announceable.
    pub arrivals: usize,
    pub updated_flags: usize,
    pub total_emails: u32,
    pub success: bool,
    pub error: Option<String>,
    /// The daemon never dialled: its connectivity gate is shut. Distinct from
    /// `success:false`, which the app renders as a *server* error — the wrong
    /// story, and the wrong remedy, when the Wi-Fi is simply off.
    pub offline: bool,
    /// What a failed sync ran into, as `net::ConnectionFailure::code()`: the
    /// app words the notice and its remedy by this, never by `error`'s text.
    /// `"offline"` whenever `offline` is. None on success.
    #[serde(rename = "errorCode")]
    pub error_code: Option<&'static str>,
    /// The uids `arrivals` counts, for the IDLE watcher to fetch bodies of.
    #[serde(skip)]
    pub arrival_uids: Vec<u32>,
    /// The arrivals were already published mid-sync, before slow reconcile.
    /// The daemon's announcing path binds that record to the original source.
    #[serde(skip)]
    pub announced: bool,
}

/// One "something changed on the server" event, as the app reads it.
///
/// `gen` is a process-wide counter: the app long-polls with the last one it
/// saw, so a client that was away — or asleep — collects everything it missed
/// in one answer instead of racing a broadcast it was not listening for.
#[derive(Debug, Clone, Serialize)]
pub struct ChangeRecord {
    pub gen: u64,
    #[serde(rename = "accountId")]
    pub account_id: String,
    pub mailbox: String,
    #[serde(rename = "newEmails")]
    pub new_emails: usize,
    #[serde(rename = "updatedFlags")]
    pub updated_flags: usize,
    #[serde(rename = "arrivalUids", skip_serializing_if = "Vec::is_empty")]
    pub arrival_uids: Vec<u32>,
    /// Internal ownership proof for native refresh publications.
    #[serde(skip)]
    pub(crate) source: Option<crate::sync_observation::SourceKey>,
    pub at: u64,
}

/// Account configuration for sync (loaded from keychain/settings).
#[derive(Debug, Clone, Deserialize)]
pub struct SyncAccount {
    pub id: String,
    pub email: String,
    #[serde(rename = "imapConfig")]
    pub imap_config: ImapConfig,
}

/// Current sync state for an account.
#[derive(Debug, Clone, Serialize)]
pub struct SyncState {
    pub account_id: String,
    pub status: SyncStatus,
    pub last_sync: Option<u64>, // unix timestamp
    pub last_error: Option<String>,
    pub new_emails: usize,
    pub total_emails: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub enum SyncStatus {
    Idle,
    Syncing,
    Error,
}

/// A completed attempt can suppress only its requested origin and observed owner.
/// `None` is a known unbound cache; an unreadable owner never creates a marker.
#[derive(Clone, PartialEq, Eq)]
struct BackfillCompletion {
    requested_origin: String,
    cache_owner: Option<imap::NativeHeaderIdentity>,
}

/// What a strict Complete fill last proved whole: the same origin and cache
/// owner, under the UIDVALIDITY, UIDNEXT and EXISTS the delta sync recorded.
/// While the next delta sync records the same three and the cache still holds
/// EXISTS rows, the mailbox has not changed and listing every UID again
/// (`UID FETCH 1:*`, over a second on a 4,000-message inbox) proves nothing new.
/// An expunge moves EXISTS (or fails the delta's count gate, which withholds
/// the recorded total), an arrival moves UIDNEXT: either one lists again.
#[derive(Clone, PartialEq, Eq)]
struct VerifiedComplete {
    completion: BackfillCompletion,
    uid_validity: Option<u32>,
    uid_next: Option<u32>,
    total: u32,
}

/// One `sync.now { complete: true }` fill in flight (`SyncEngine::begin_fill`).
/// Dropping it lowers the flag; `owner` is false for a second request that
/// found the folder already being filled, which then leaves the walk to the
/// first.
pub(crate) struct FillGuard {
    fills: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    key: String,
    owner: bool,
}

impl FillGuard {
    pub(crate) fn owner(&self) -> bool { self.owner }
}

impl Drop for FillGuard {
    fn drop(&mut self) {
        let mut fills = self.fills.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = fills.get_mut(&self.key) {
            *count -= 1;
            if *count == 0 { fills.remove(&self.key); }
        }
    }
}

struct TicketEntry {
    sender: tokio::sync::watch::Sender<Option<SyncResult>>,
    observation: Option<crate::sync_observation::TicketEvidence>,
}

/// The sync engine manages background email sync for all accounts.
pub struct SyncEngine {
    lifecycle: crate::account_lifecycle::AccountLifecycle,
    pool: Arc<ImapPool>,
    data_dir: PathBuf,
    /// App data dir (settings + transfer stats). Distinct from `data_dir`,
    /// which follows the — possibly relocated — mail vault.
    app_dir: PathBuf,
    states: Mutex<HashMap<String, SyncState>>,
    /// One watch channel per issued sync ticket, resolved when that sync — and
    /// only that sync — finishes. Keyed by ticket rather than by account
    /// because INBOX and Sent sync concurrently and would otherwise answer
    /// each other's waits. `std::sync::Mutex` so `begin` is callable from the
    /// RPC handler before it spawns, which is what closes the
    /// wait-arrives-before-the-task-starts race.
    tickets: std::sync::Mutex<HashMap<u64, TicketEntry>>,
    next_ticket: std::sync::atomic::AtomicU64,
    /// The last `sync.events` poll started.
    last_poll: std::sync::atomic::AtomicU64,
    /// The notices of the last reply, under its generation, until a poll from
    /// that generation says a page read them (`hand_on_notices`).
    unread_notices: std::sync::Mutex<(u64, Vec<serde_json::Value>)>,
    contacts: Arc<ContactsState>,
    /// `account_id\x01mailbox` keys with a backfill IN FLIGHT right now.
    /// The app pauses its own pagination while this is set, so it must clear
    /// the moment the backfill stops — success or failure.
    backfilling: Mutex<HashSet<String>>,
    /// `account_id\x01mailbox` → how many `sync.now { complete: true }` fills
    /// are in flight (`begin_fill`). Kept apart from `backfilling`, whose key
    /// is also the backfill's own in-flight claim: raising that one early would
    /// make the backfill believe another run owns the folder. `is_backfilling`
    /// reads both.
    fills: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    /// Attempts that got nowhere, qualified by requested origin and cache owner.
    /// Retained for that owner so an unfetchable mailbox cannot retry in a loop;
    /// never reported as `backfilling`, or the app would wait on it forever.
    backfill_gave_up: Mutex<HashMap<String, BackfillCompletion>>,
    /// `account_id\x01mailbox` → what the last strict Complete fill proved
    /// (`VerifiedComplete`); in memory, so a restart lists once more.
    backfill_verified: Mutex<HashMap<String, VerifiedComplete>>,
    #[cfg(test)]
    backfill_pause: std::sync::Mutex<Option<Arc<tests::BackfillPause>>>,
    /// Shut while the host has no connectivity — every sync short-circuits
    /// rather than dialling nine accounts into a dead socket.
    net: Arc<NetGate>,
    /// Change feed: the generation counter the IDLE watchers bump and the app
    /// long-polls (`sync.events`).
    changes: tokio::sync::watch::Sender<u64>,
    /// A watch sender with no receivers drops its sends, so the engine keeps
    /// one alive for the life of the process.
    _changes_rx: tokio::sync::watch::Receiver<u64>,
    /// The last 64 changes, so a client that missed a notification still gets
    /// the detail instead of only the new generation number.
    recent: std::sync::Mutex<std::collections::VecDeque<ChangeRecord>>,
    /// The highest cursor a poll has come back with: everything up to it the
    /// app has handled. The daemon outlives the app, so a relaunched app has
    /// no cursor of its own and resumes from here, not from 0 (which replayed
    /// the whole `recent` ring as new mail on every cold start).
    acked: std::sync::atomic::AtomicU64,
    /// `account_id\x01requested` → the path this server actually serves.
    /// Filled the first time a SELECT comes back "no such mailbox", so the
    /// LIST that resolves it costs one round trip per process, not per tick.
    mailbox_aliases: Mutex<HashMap<String, String>>,
    /// One lock per `account_id\x01mailbox`, held for the working part of
    /// `sync_account`. An IDLE wake-up and the app's own `sync.now` can ask for
    /// the same folder in the same instant: without this they both FETCH the
    /// same headers — twice the bytes against the daily transfer cap — and both
    /// publish a ChangeRecord for one message. Keyed by mailbox and not by
    /// account on purpose: INBOX and Sent are meant to sync concurrently.
    sync_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Task 2.7 (2.5 review I4): the SAME `Arc`s `DaemonState` holds. A sync
    /// write (`write_headers`/`write_cache_meta_full`/`patch_sidecar_flags`/
    /// `prune_sidecars`/`wipe_generation`) takes `vault_gate`'s read side and
    /// re-checks `vault_closed` immediately before it, exactly like
    /// `handlers::common::with_vault_write` — so `vault_close`'s drain (which
    /// takes the write side) waits out a sync write in flight too, not only an
    /// RPC handler's. Checked once per write call, never held across an
    /// `.await`: `sync_mailbox` interleaves IMAP round trips between writes,
    /// and a `std::sync::RwLockReadGuard` held across an `.await` would make
    /// the enclosing future `!Send`.
    vault_closed: Arc<AtomicBool>,
    vault_gate: Arc<std::sync::RwLock<()>>,
    custody_db: std::sync::Mutex<Option<Arc<mailvault_core::custody::SharedConn>>>,
    /// The daemon state, for the JMAP sync (`sync_jmap`), which works through
    /// `DaemonState::jmap`, the uid ledgers and custody. Set once at startup
    /// (`set_daemon`); weak, so the state and its engine do not keep each
    /// other alive.
    daemon: std::sync::OnceLock<std::sync::Weak<crate::state::DaemonState>>,
    /// `account_id\x01mailbox` folders whose kept sent copies were checked
    /// against the server once this run (`orphan_check_due`).
    orphans_checked: std::sync::Mutex<HashSet<String>>,
}

impl SyncEngine {
    pub fn new(
        pool: Arc<ImapPool>,
        data_dir: PathBuf,
        app_dir: PathBuf,
        contacts: Arc<ContactsState>,
        net: Arc<NetGate>,
        vault_closed: Arc<AtomicBool>,
        vault_gate: Arc<std::sync::RwLock<()>>,
        lifecycle: crate::account_lifecycle::AccountLifecycle,
    ) -> Self {
        let (changes, _changes_rx) = tokio::sync::watch::channel(0u64);
        Self {
            changes,
            _changes_rx,
            recent: std::sync::Mutex::new(std::collections::VecDeque::new()),
            acked: std::sync::atomic::AtomicU64::new(0),
            pool,
            lifecycle,
            data_dir,
            app_dir,
            states: Mutex::new(HashMap::new()),
            tickets: std::sync::Mutex::new(HashMap::new()),
            next_ticket: std::sync::atomic::AtomicU64::new(1),
            last_poll: std::sync::atomic::AtomicU64::new(0),
            unread_notices: std::sync::Mutex::new((0, Vec::new())),
            contacts,
            backfilling: Mutex::new(HashSet::new()),
            fills: Arc::new(std::sync::Mutex::new(HashMap::new())),
            backfill_gave_up: Mutex::new(HashMap::new()),
            backfill_verified: Mutex::new(HashMap::new()),
            #[cfg(test)]
            backfill_pause: std::sync::Mutex::new(None),
            net,
            mailbox_aliases: Mutex::new(HashMap::new()),
            sync_locks: Mutex::new(HashMap::new()),
            vault_closed,
            vault_gate,
            custody_db: std::sync::Mutex::new(None),
            daemon: std::sync::OnceLock::new(),
            orphans_checked: std::sync::Mutex::new(HashSet::new()),
        }
    }

    pub fn attach_custody_db(&self, db: Arc<mailvault_core::custody::SharedConn>) {
        *self.custody_db.lock().unwrap_or_else(|p| p.into_inner()) = Some(db);
    }

    /// Hand the engine the daemon state the JMAP sync works through. Called
    /// once, right after the state is built (`main.rs`, `DaemonState::for_test`).
    pub fn set_daemon(&self, state: &Arc<crate::state::DaemonState>) {
        let _ = self.daemon.set(Arc::downgrade(state));
    }

    /// The daemon state, `None` before `set_daemon` (an engine built alone,
    /// as the IMAP tests build one) or once the state is gone.
    pub(crate) fn daemon_state(&self) -> Option<Arc<crate::state::DaemonState>> {
        self.daemon.get().and_then(std::sync::Weak::upgrade)
    }

    /// The lock named `key` in `sync_locks`, made on first use. The folder
    /// locks are `<account>\x01<mailbox>`; the JMAP sync holds
    /// `jmap\x01<account>` for a whole account-level run.
    pub(crate) async fn lock_for(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.sync_locks.lock().await;
        Arc::clone(locks.entry(key.to_string()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))))
    }

    /// The attached store, for tests that assert on what a sync cached.
    /// `custody.db` opens EXCLUSIVE, so a test must read through this
    /// connection rather than opening a second one.
    #[cfg(test)]
    pub(crate) fn custody_db(&self) -> Option<Arc<mailvault_core::custody::SharedConn>> {
        self.custody_db.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// One cache step's inputs, cloned into a blocking task (`cache_io`).
    pub(crate) fn cache_ctx(&self, account_id: &str, mailbox: &str) -> CacheCtx {
        self.cache_ctx_with_stamp(account_id, mailbox, self.lifecycle.capture(account_id))
    }

    pub(crate) fn cache_ctx_with_stamp(&self, account_id: &str, mailbox: &str, stamp: Result<crate::account_lifecycle::AccountStamp, crate::account_lifecycle::LifecycleError>) -> CacheCtx {
        CacheCtx {
            lifecycle: self.lifecycle.clone(),
            stamp,
            owned: None,
            vault_closed: Arc::clone(&self.vault_closed),
            vault_gate: Arc::clone(&self.vault_gate),
            account: account_id.to_string(),
            mailbox: mailbox.to_string(),
            contacts: Arc::clone(&self.contacts),
            db: self.custody_db.lock().unwrap_or_else(|p| p.into_inner()).clone(),
            app_dir: self.app_dir.clone(),
            source_identity: None,
            strict_origin: false,
            expected_owner: None,
        }
    }

    /// Observe the cache before admitting an initial cross-origin transition.
    /// Ordinary same-origin chunks keep their captured config and never read credentials here.
    pub(crate) async fn prepare_native_seed(&self, io: &CacheCtx, config: &ImapConfig) -> Result<NativeBatchSeed, String> {
        let captured = config.clone();
        let seed = cache_io(io, move |io| io.native_seed(&captured)).await?;
        if seed.expected.get("originHash").and_then(serde_json::Value::as_str)
            .is_some_and(|origin| origin != seed.identity.origin_hash) {
            let current = crate::credentials::resolve_account_credentials_quiet(&seed.identity.account_id)
                .await.map_err(|_| "errors.bulkIdentityUncertain")?;
            if mailvault_core::bulk_worker::origin_hash(&current) != seed.identity.origin_hash {
                return Err("errors.bulkIdentityChanged".into());
            }
        }
        Ok(seed)
    }

    #[cfg(test)]
    pub(crate) fn test_hold_after_complete_chunk(&self)
        -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let reached = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let pause = Arc::new(tests::BackfillPause {
            point: tests::BackfillPausePoint::AfterChunk,
            reached: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        // Bridge the existing one-shot test gate to a server integration test.
        let reached_for_wait = Arc::clone(&reached);
        let release_for_wait = Arc::clone(&release);
        let pause_for_wait = Arc::clone(&pause);
        tokio::spawn(async move {
            pause_for_wait.reached.notified().await;
            reached_for_wait.notify_one();
            release_for_wait.notified().await;
            pause_for_wait.release.notify_one();
        });
        *self.backfill_pause.lock().unwrap() = Some(pause);
        (reached, release)
    }

    #[cfg(test)]
    async fn pause_backfill_at(&self, point: tests::BackfillPausePoint) {
        let pause = {
            let mut slot = self.backfill_pause.lock().unwrap();
            if slot.as_ref().is_some_and(|pause| pause.point == point) { slot.take() } else { None }
        };
        if let Some(pause) = pause {
            pause.reached.notify_one();
            pause.release.notified().await;
        }
    }

    /// The vault root this engine writes into — Task 2.7 (2.3 review F1)
    /// tests this is the identical `PathBuf` `handlers::common::vault_root`
    /// resolves, so the header-cache lock registry (which keys on the raw
    /// path) never sees two spellings of the same root.
    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Current change generation. A client passes the last one it saw back to
    /// `wait_changes`.
    pub fn change_gen(&self) -> u64 {
        *self.changes.borrow()
    }

    /// Where a client with no cursor of its own (a freshly launched app)
    /// resumes: after the last generation any poll acknowledged.
    pub fn acked_gen(&self) -> u64 {
        self.acked.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Record what a sync found and wake every long-poll. Returns the new gen.
    pub fn note_change(
        &self,
        account_id: &str,
        mailbox: &str,
        new_emails: usize,
        updated_flags: usize,
    ) -> u64 {
        self.note_change_inner(account_id, mailbox, new_emails, updated_flags, Vec::new(), None)
    }

    pub(crate) fn note_source_change(&self, source: crate::sync_observation::SourceKey,
        arrival_uids: Vec<u32>, updated_flags: usize) -> u64 {
        let arrivals = arrival_uids.len();
        let account_id = source.account_id.clone();
        let mailbox = source.mailbox.clone();
        self.note_change_inner(&account_id, &mailbox, arrivals,
            updated_flags, arrival_uids, Some(source))
    }

    fn note_change_inner(&self, account_id: &str, mailbox: &str, new_emails: usize,
        updated_flags: usize, arrival_uids: Vec<u32>,
        source: Option<crate::sync_observation::SourceKey>) -> u64 {
        // The counter is bumped under `recent`'s lock: nine accounts can idle
        // at once, and two watchers reading the same gen would hand one of the
        // two changes a number a waiter has already been told it has seen.
        let gen = {
            let mut recent = self.recent.lock().unwrap();
            let gen = *self.changes.borrow() + 1;
            recent.push_back(ChangeRecord {
                gen,
                account_id: account_id.to_string(),
                mailbox: mailbox.to_string(),
                new_emails,
                updated_flags,
                arrival_uids,
                source,
                at: mailvault_core::clock::now_secs_u64(),
            });
            // ponytail: 64 records. A client more than 64 changes behind still
            // gets the new gen, but with incomplete detail — it must fall back
            // to a full resync, which is the upgrade path if that ever bites.
            while recent.len() > 64 {
                recent.pop_front();
            }
            // Published while still holding the lock, or the next caller reads
            // the old value back and issues the same gen twice.
            self.changes.send_replace(gen);
            gen
        };
        // The folder's list changed: mail a sync only listed has no file to
        // announce it to the search index. A channel send, never a wait.
        if let Some(state) = self.daemon_state().filter(|state| state.mail_dir_ok) {
            crate::search_index::nudge(&state.search_index, account_id, mailbox);
        }
        gen
    }

    /// Long-poll: everything newer than `since`, or nothing after `timeout_ms`.
    /// Returns at once when the caller is already behind — the app reconnects
    /// with the gen it last saw and must not be parked for another 25 seconds.
    pub async fn wait_changes(&self, since: u64, timeout_ms: u64) -> (u64, Vec<ChangeRecord>) {
        let mut rx = self.changes.subscribe();
        let current = *rx.borrow();
        // A cursor from a *previous* daemon process: `gen` restarts at 0 on
        // every launch, so after a restart the app polls with a number we will
        // never reach and every poll would time out, for ever. Answer at once
        // with the generation we actually have and let it re-adopt ours.
        if since > current {
            return (current, Vec::new());
        }
        self.acked.fetch_max(since, std::sync::atomic::Ordering::Relaxed);
        if current == since {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(timeout_ms),
                rx.changed(),
            )
            .await;
        }
        let gen = *rx.borrow();
        let records = self
            .recent
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.gen > since)
            .cloned()
            .collect();
        (gen, records)
    }

    /// Number a `sync.events` poll as it starts. One that is no longer the
    /// newest was left behind by a page that is gone.
    pub(crate) fn begin_poll(&self) -> u64 {
        self.last_poll.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    pub(crate) fn is_newest_poll(&self, poll: u64) -> bool {
        self.last_poll.load(std::sync::atomic::Ordering::Relaxed) == poll
    }

    /// `fresh` for the newest poll. A page that just started (`resumed_at`, it
    /// has no cursor of its own) gets what the reply before held too, if no
    /// page read that one: their claims are spent, so nothing else would raise
    /// them. A page asking twice from one cursor may have shown them: it does not.
    pub(crate) fn hand_on_notices(&self, resumed_at: Option<u64>, gen: u64, fresh: Vec<serde_json::Value>)
        -> Vec<serde_json::Value> {
        let mut unread = self.unread_notices.lock().unwrap_or_else(|error| error.into_inner());
        let mut notices = if resumed_at.is_some_and(|since| unread.0 > since) { std::mem::take(&mut unread.1) } else { Vec::new() };
        notices.extend(fresh);
        *unread = (gen, notices.clone());
        notices
    }

    /// Issue a ticket for a sync that is about to start.
    ///
    /// Sync callable on purpose: the RPC handler takes the ticket *before* it
    /// spawns the task, so a `sync.wait` that arrives first still has
    /// something to subscribe to.
    pub fn begin(&self, account_id: &str, mailbox: &str) -> u64 {
        self.begin_with_evidence(account_id, mailbox, None)
    }

    /// Attach source evidence only at issue, before the sync child is spawned.
    pub(crate) fn begin_with_evidence(&self, account_id: &str, mailbox: &str,
        observation: Option<crate::sync_observation::TicketEvidence>) -> u64 {
        let ticket = self.next_ticket.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (sender, _rx) = tokio::sync::watch::channel(None);
        let mut tickets = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        tickets.insert(ticket, TicketEntry { sender, observation });
        // ponytail: 64 finished tickets kept for late waiters; a ring buffer if
        // the linear scan ever shows up in a profile. The observation proof
        // shares this existing retention boundary.
        while tickets.len() > MAX_LIVE_TICKETS {
            let oldest = *tickets.keys().min().expect("non-empty");
            tickets.remove(&oldest);
        }
        info!("[sync] ticket {} issued for {} ({})", ticket, account_id, mailbox);
        ticket
    }

    /// Run a sync, bind its result to the issued source, then wake waiters.
    pub async fn run_ticket(&self, ticket: u64, account: &SyncAccount, mailbox: &str) -> SyncResult {
        let result = self.sync_account(account, mailbox).await;
        self.settle_ticket(ticket, &result).await;
        result
    }

    /// Resolve a ticket whose sync ran outside `sync_account` (a Graph account's
    /// newest page, `complete_fill::graph`), with the state `sync.status` shows.
    pub(crate) async fn settle_external_ticket(&self, ticket: u64, result: SyncResult) {
        self.states.lock().await.insert(result.account_id.clone(), SyncState {
            account_id: result.account_id.clone(),
            status: if result.success { SyncStatus::Idle } else { SyncStatus::Error },
            last_sync: Some(mailvault_core::clock::now_secs_u64()),
            last_error: result.error.clone(),
            new_emails: result.new_emails,
            total_emails: result.total_emails,
        });
        self.settle_ticket(ticket, &result).await;
    }

    /// Bind a finished sync's result to its issued source, then wake waiters.
    async fn settle_ticket(&self, ticket: u64, result: &SyncResult) {
        let issued = self.tickets.lock().unwrap_or_else(|error| error.into_inner())
            .get(&ticket).and_then(|entry| entry.observation.clone());
        let completed = if result.success {
            match (issued.as_ref(), self.daemon.get().and_then(|weak| weak.upgrade())) {
                (Some(evidence), Some(state)) => crate::sync_observation::complete_ticket(&state, evidence).await,
                _ => None,
            }
        } else { None };
        if let Some(entry) = self.tickets.lock().unwrap_or_else(|error| error.into_inner()).get_mut(&ticket) {
            if let Some(evidence) = entry.observation.as_mut() { evidence.completed = completed; }
            // `send_replace` keeps the value when nobody subscribed yet.
            entry.sender.send_replace(Some(result.clone()));
        }
    }

    /// Raise the `backfilling` flag for a `sync.now { complete: true }` fill.
    /// Called by the RPC handler BEFORE it spawns and returns, and dropped by
    /// the spawned task when it ends (every exit), so the flag is up from the
    /// moment the app can ask and never outlives the work.
    pub(crate) fn begin_fill(&self, account_id: &str, mailbox: &str) -> FillGuard {
        let key = format!("{}\u{1}{}", account_id, mailbox);
        let mut fills = self.fills.lock().unwrap_or_else(|e| e.into_inner());
        let count = fills.entry(key.clone()).or_insert(0);
        let owner = *count == 0;
        *count += 1;
        FillGuard { fills: Arc::clone(&self.fills), key, owner }
    }

    /// Forget a recorded give-up for this folder: the user asked for the whole
    /// folder, so the automatic backfill's "got nowhere before" does not apply.
    pub(crate) async fn forget_backfill_gave_up(&self, account_id: &str, mailbox: &str) {
        self.backfill_gave_up.lock().await.remove(&format!("{}\u{1}{}", account_id, mailbox));
    }

    /// Only a successful, completed ticket can offer mark evidence.
    pub(crate) fn ticket_evidence(&self, ticket: u64) -> Option<crate::sync_observation::TicketEvidence> {
        let tickets = self.tickets.lock().unwrap_or_else(|error| error.into_inner());
        let entry = tickets.get(&ticket)?;
        if !entry.sender.borrow().as_ref().is_some_and(|result| result.success) {
            return None;
        }
        entry.observation.as_ref().filter(|evidence| evidence.completed.is_some()).cloned()
    }

    /// Wait for the sync a ticket was issued for, with timeout.
    pub async fn wait_for_ticket(&self, ticket: u64, timeout_ms: u64) -> Result<SyncResult, String> {
        let mut rx = match self.tickets.lock().unwrap_or_else(|e| e.into_inner()).get(&ticket) {
            Some(entry) => entry.sender.subscribe(),
            None => return Err(format!("Unknown sync ticket {}", ticket)),
        };
        // Already finished — a sync can complete between sync.now and sync.wait.
        if let Some(result) = rx.borrow().clone() {
            return Ok(result);
        }
        let timeout = tokio::time::Duration::from_millis(timeout_ms);
        match tokio::time::timeout(timeout, rx.changed()).await {
            Ok(Ok(())) => rx.borrow().clone().ok_or_else(|| "Sync watcher closed".to_string()),
            Ok(Err(_)) => Err("Sync watcher closed".to_string()),
            Err(_) => Err("Sync timed out".to_string()),
        }
    }

    /// Sync a single account's INBOX (or specified mailbox).
    /// Fetches headers, writes to cache, returns what changed.
    pub async fn sync_account(
        &self,
        account: &SyncAccount,
        mailbox: &str,
    ) -> SyncResult {
        self.sync_account_with(account, mailbox, false).await
    }

    /// `sync_account` that publishes its arrivals (`note_change`) the moment
    /// their headers are cached, before the flag step and the reconcile — on
    /// a 4000-message INBOX whose counts disagree, the reconcile alone took
    /// 51 s, and the new message waited behind it. The IDLE watcher's sync and
    /// a refresh: a run that ended before the check did would find the rows
    /// cached the next time, and their banner lost. The app's own `sync.now`
    /// is a folder being opened: it raises no banner, and tells the lists to
    /// repaint with a record that counts none.
    pub async fn sync_account_announcing(&self, account: &SyncAccount, mailbox: &str) -> SyncResult {
        self.sync_account_with(account, mailbox, true).await
    }

    async fn sync_account_with(&self, account: &SyncAccount, mailbox: &str, announce: bool) -> SyncResult {
        let account_id = &account.id;
        let stamp = match self.lifecycle.capture(account_id) {
            Ok(stamp) => stamp,
            Err(_) => return SyncResult {
                account_id: account_id.clone(), mailbox: mailbox.to_string(),
                new_emails: 0, arrivals: 0, updated_flags: 0, total_emails: 0,
                success: false, error: Some("errors.keychainBusy".into()), offline: false,
                error_code: None, arrival_uids: Vec::new(), announced: false,
            },
        };
        self.sync_account_with_stamp(account, mailbox, announce, stamp, false, None).await
    }

    /// The IDLE watcher and an admitted refresh retain their entry stamp and
    /// ticket through provider IO, every lock wait and cache write, the early
    /// arrival publication and the final flag/repaint record. `announce` false: the records count
    /// no arrivals (a folder swept while closed, `refresh_worker::sweep_closed_folders`).
    pub(crate) async fn sync_account_announcing_with_original(&self, account: &SyncAccount,
        mailbox: &str, announce: bool, stamp: crate::account_lifecycle::AccountStamp,
        evidence: &crate::sync_observation::TicketEvidence) -> SyncResult {
        self.sync_account_with_stamp(account, mailbox, announce, stamp, true, Some(evidence)).await
    }

    async fn sync_account_with_stamp(&self, account: &SyncAccount, mailbox: &str,
        announce: bool, stamp: crate::account_lifecycle::AccountStamp, strict_origin: bool,
        evidence: Option<&crate::sync_observation::TicketEvidence>) -> SyncResult {
        let account_id = &account.id;

        // Every account that syncs teaches the gate its server, before the
        // short-circuit below: the watchdog's probe dials it too, and must
        // know it while the gate is shut and no sync gets further than here.
        let (gate_host, gate_port) = gate_target(&account.imap_config);
        self.net.register_host(&gate_host, gate_port);

        // No connectivity: return without touching the network. This is the
        // whole point of the gate — nine accounts times one sync tick is nine
        // 15s TCP timeouts and nine log lines, repeated every tick, for a
        // machine whose Wi-Fi is simply off.
        if !self.net.is_online() {
            return SyncResult {
                account_id: account_id.clone(),
                mailbox: mailbox.to_string(),
                new_emails: 0, arrivals: 0, updated_flags: 0, total_emails: 0,
                success: false,
                error: Some("No internet connection".to_string()),
                offline: true,
                error_code: Some(ConnectionFailure::Offline.code()),
                arrival_uids: Vec::new(), announced: false,
            };
        }

        // The daily download limit does not gate this: it governs background
        // downloads only (backup, Hoarder, download-ahead — see
        // `mailvault_core::transfer_limits`). Everyday mail always syncs.
        //
        // One sync at a time per (account, mailbox) — see `sync_locks`. Taken
        // after the early return so an offline account answers straight away
        // instead of queueing behind a live fetch.
        let folder_lock = {
            let mut locks = self.sync_locks.lock().await;
            Arc::clone(
                locks
                    .entry(format!("{}\x01{}", account_id, mailbox))
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        };
        let _folder_guard = folder_lock.lock().await;

        // Update state to syncing. Carry the last result forward — `sync.status`
        // is what the app shows *while* the sync runs, and blanking it flashed
        // "never synced, 0 messages" for the whole duration.
        {
            let mut states = self.states.lock().await;
            let previous = states.get(account_id);
            let (last_sync, new_emails, total_emails) = previous
                .map(|s| (s.last_sync, s.new_emails, s.total_emails))
                .unwrap_or((None, 0, 0));
            states.insert(account_id.clone(), SyncState {
                account_id: account_id.clone(),
                status: SyncStatus::Syncing,
                last_sync,
                last_error: None,
                new_emails,
                total_emails,
            });
        }

        info!("[sync] Starting sync for {} ({})", account.email, mailbox);

        let mut result = self.do_sync(account, mailbox, announce, &stamp, strict_origin, evidence).await;

        // Teach the gate what just happened. A success is proof of reach; a
        // connect-shaped failure only *asks* — `note_failure` probes and the
        // probe decides, so one provider's outage never gates the other eight.
        if result.success {
            self.net.note_success();
        } else if let Some(err) = result.error.clone() {
            result.offline = !self.net.note_failure(&err).await;
            result.error_code = Some(if result.offline {
                ConnectionFailure::Offline.code()
            } else {
                net::classify_connection_error(&err).code()
            });
        }

        // Update state
        {
            let mut states = self.states.lock().await;
            states.insert(account_id.clone(), SyncState {
                account_id: account_id.clone(),
                status: if result.success { SyncStatus::Idle } else { SyncStatus::Error },
                last_sync: Some(mailvault_core::clock::now_secs_u64()),
                last_error: result.error.clone(),
                new_emails: result.new_emails,
                total_emails: result.total_emails,
            });
        }

        if result.success {
            info!(
                "[sync] Sync complete for {}: {} new, {} flag updates, {} total",
                account.email, result.new_emails, result.updated_flags, result.total_emails
            );
            // A body-cache copy whose message left the folder goes with it.
            if let Some(state) = self.daemon_state() {
                let (held, mailbox_owned) = (stamp.clone(), mailbox.to_string());
                match crate::handlers::common::blocking(move || crate::handlers::custody::drop_stale_cache_copies(&state, &held, &mailbox_owned)).await {
                    Ok(Ok(0)) => {}
                    Ok(Ok(removed)) => info!("[sync] dropped {} cached copies no longer in {} for {}", removed, mailbox, account.email),
                    Ok(Err(error)) | Err(error) => warn!("[sync] dropping stale cached copies in {} failed: {}", mailbox, error),
                }
            }
            // A sent copy compose kept after its APPEND failed, while the
            // server filed its own (Gmail does from SMTP): the server's has
            // just been fetched, and the two would show as one message twice.
            // In the background, off the folder lock; no network unless the
            // folder holds such a copy.
            if let Some(state) = self.daemon_state().filter(|_| self.orphan_check_due(account_id, mailbox, result.arrivals)) {
                let (config, held) = (account.imap_config.clone(), stamp.clone());
                let (id, local_mb, server_mb) = (account_id.clone(), mailbox.to_string(), result.mailbox.clone());
                tokio::spawn(async move {
                    if let Err(e) = crate::handlers::compose::retire_orphan_sent_copies(&state, &config, held, &id, &local_mb, &server_mb).await {
                        warn!("[send:orphan_copy_check_fail] account={} mailbox={} error={}", config.email, local_mb, e);
                    }
                });
            }
        } else {
            warn!("[sync] Sync failed for {}: {:?}", account.email, result.error);
        }

        result
    }

    /// Whether a successful sync of this folder checks its kept sent copies
    /// against the server: once per run (copies left by an older build), then
    /// only when the sync brought mail in, the server's copy among it.
    fn orphan_check_due(&self, account_id: &str, mailbox: &str, arrivals: usize) -> bool {
        let first = self.orphans_checked.lock().unwrap_or_else(|e| e.into_inner()).insert(format!("{}\x01{}", account_id, mailbox));
        first || arrivals > 0
    }

    /// The path this account actually serves for `requested`, as far as we know.
    async fn alias_for(&self, account_id: &str, requested: &str) -> String {
        self.mailbox_aliases
            .lock()
            .await
            .get(&format!("{}\x01{}", account_id, requested))
            .cloned()
            .unwrap_or_else(|| requested.to_string())
    }

    /// Ask the server for its folder list and map `requested` onto a real path.
    /// `None` when nothing matches — the caller keeps the server's own error.
    async fn resolve_mailbox(
        &self,
        session: &mut imap::ImapSession,
        account_id: &str,
        requested: &str,
    ) -> Option<String> {
        let mailboxes = match imap::list_mailboxes(session).await {
            Ok(m) => m,
            Err(e) => {
                warn!("[sync] LIST failed while resolving '{}': {}", requested, e);
                return None;
            }
        };
        let actual = imap::resolve_mailbox_path(requested, &mailboxes)?;
        if actual == requested {
            return None; // same SELECT, same answer — don't loop
        }
        self.mailbox_aliases
            .lock()
            .await
            .insert(format!("{}\x01{}", account_id, requested), actual.clone());
        Some(actual)
    }

    /// Internal sync implementation: one attempt on a pooled session, once
    /// more on a brand-new connection if that attempt died with the socket.
    ///
    /// The hole `ImapPool::run_read` closes for the app's reads, on the path
    /// that carries the traffic: a pooled socket the peer closed while it sat
    /// idle answers its first command with `Broken pipe`, and the tick handed
    /// that to the user as the server refusing — fifteen times in one
    /// morning's log. Everything here is a read (SELECT / FETCH / SEARCH; the
    /// writes go to the local cache), so repeating it is free.
    async fn do_sync(
        &self,
        account: &SyncAccount,
        mailbox: &str,
        announce: bool,
        stamp: &crate::account_lifecycle::AccountStamp,
        strict_origin: bool,
        evidence: Option<&crate::sync_observation::TicketEvidence>,
    ) -> SyncResult {
        // A JMAP account never reaches the IMAP pool: its account-level sync
        // runs here, inside `sync_account_with`'s gate, folder lock and
        // `SyncState` bookkeeping, exactly where an IMAP sync would open its
        // session.
        if account.imap_config.uses_jmap() {
            return crate::sync_jmap::sync_jmap(self, account, mailbox, announce, stamp, strict_origin, evidence).await;
        }
        let account_id = account.id.clone();
        let outcome = retry_once_on_dead_socket(|fresh|
            self.sync_on(account, mailbox, fresh, announce, stamp, strict_origin, evidence)).await;
        match outcome {
            Ok((delta, mailbox)) => SyncResult {
                account_id,
                mailbox,
                new_emails: delta.new_emails,
                arrivals: delta.arrivals,
                updated_flags: delta.updated_flags,
                total_emails: delta.total_emails,
                success: true,
                error: None,
                offline: false,
                error_code: None,
                arrival_uids: delta.arrival_uids,
                announced: delta.announced,
            },
            // `error_code` is filled in by `sync_account_with`, once the gate
            // has said whether this was the network.
            Err(e) => SyncResult {
                account_id,
                mailbox: mailbox.to_string(),
                new_emails: 0, arrivals: 0, updated_flags: 0, total_emails: 0,
                success: false, error: Some(e), offline: false, error_code: None,
                arrival_uids: Vec::new(), announced: false,
            },
        }
    }

    /// One attempt: check out (`fresh`: never from the pool), sync, hand the
    /// session back. Returns the delta and the folder actually synced.
    async fn sync_on(
        &self,
        account: &SyncAccount,
        mailbox: &str,
        fresh: bool,
        announce: bool,
        stamp: &crate::account_lifecycle::AccountStamp,
        strict_origin: bool,
        evidence: Option<&crate::sync_observation::TicketEvidence>,
    ) -> Result<(SyncDelta, String), String> {
        let account_id = &account.id;
        let config = &account.imap_config;

        let guard = if fresh {
            self.pool.get_background_fresh(config).await?
        } else {
            self.pool.get_background(config).await?
        };
        let PooledSessionGuard { mut session, last_selected: _, _permit } = guard;
        let has_condstore = self.pool.has_capability(config, "CONDSTORE").await;

        // Callers name folders generically ("Sent"); providers serve their own
        // paths ("[Google Mail]/Sent Mail"). Use a name already resolved for
        // this account, and resolve a fresh one the first time the server says
        // the folder is not there.
        let requested = mailbox;
        let mut mailbox = self.alias_for(account_id, requested).await;
        let mut outcome = self.sync_mailbox(&mut session, account, &mailbox, has_condstore, announce, stamp, strict_origin, evidence).await;

        if matches!(&outcome, Err(e) if imap::is_missing_mailbox(e)) {
            if mailbox != requested {
                // The alias points at a folder this server no longer serves.
                // Forget it, or every later sync SELECTs the dead path and the
                // name the caller asked for is never tried again — not even
                // after the user creates a real folder by that name.
                self.mailbox_aliases
                    .lock()
                    .await
                    .remove(&format!("{}\x01{}", account_id, requested));
                mailbox = requested.to_string();
                // The name the caller asked for may exist by now. Try it before
                // asking the server to resolve it: `resolve_mailbox` answers
                // None for an exact match, so this is the only path that finds
                // a plain folder by the requested name in the same tick.
                outcome = self.sync_mailbox(&mut session, account, requested, has_condstore, announce, stamp, strict_origin, evidence).await;
            }
        }
        if matches!(&outcome, Err(e) if imap::is_missing_mailbox(e)) {
            if let Some(actual) = self.resolve_mailbox(&mut session, account_id, requested).await {
                info!(
                    "[sync] {} has no '{}' — syncing '{}' instead",
                    account.email, requested, actual
                );
                outcome = self.sync_mailbox(&mut session, account, &actual, has_condstore, announce, stamp, strict_origin, evidence).await;
                mailbox = actual;
            }
        }
        let guard = PooledSessionGuard {
            session,
            last_selected: Some(mailbox.clone()),
            _permit,
        };
        // Hand the session back on success; on error discard it — a failed
        // command can leave unread bytes that desync every later command on it.
        // Either way the permit is released (a failed sync used to leak a slot).
        match &outcome {
            Ok(d) if !d.session_dirty => self.pool.return_background(config, guard).await,
            _ => self.pool.discard(config, guard).await,
        }

        outcome.map(|delta| (delta, mailbox))
    }

    /// Delta sync for one mailbox.
    ///
    /// Cold cache (or UIDVALIDITY change) → one 500-header page fetch.
    /// Warm cache → STATUS + only the UIDs above the cached UIDNEXT, plus a
    /// CONDSTORE flag patch and an expunge prune when the counts disagree.
    /// A typical restart is therefore a handful of headers, not 500.
    async fn sync_mailbox(
        &self,
        session: &mut imap::ImapSession,
        account: &SyncAccount,
        mailbox: &str,
        has_condstore: bool,
        announce: bool,
        stamp: &crate::account_lifecycle::AccountStamp,
        strict_origin: bool,
        evidence: Option<&crate::sync_observation::TicketEvidence>,
    ) -> Result<SyncDelta, String> {
        let account_id = &account.id;
        let io = self.cache_ctx_with_stamp(account_id, mailbox, Ok(stamp.clone())).strict_origin(strict_origin);
        let seed = self.prepare_native_seed(&io, &account.imap_config).await?;

        let (total, uid_validity, server_uid_next, highest_modseq) =
            imap::check_mailbox_status(session, mailbox, has_condstore).await?;

        let io = io.for_source(&account.imap_config, uid_validity);
        let selected_identity = imap::NativeHeaderIdentity::new(&account.imap_config, account_id, mailbox, uid_validity);
        let native_owner_ok = seed.expected == serde_json::json!(selected_identity);
        let (cached, sidecar_count) = cache_io(&io, |io| Ok(io.meta_and_count())).await?;

        let uid_validity_ok = match (cached.as_ref().and_then(|c| c.uid_validity), uid_validity) {
            (Some(a), Some(b)) => a == b,
            _ => true, // unknown on either side — don't force a full reload over it
        };

        // The daemon's own copies throughout — see `CachedMeta`. Read once, so
        // the cold-path gate and the delta arithmetic below cannot disagree
        // about which UIDNEXT a legacy cache has.
        let cached_uid_next = cached.as_ref().and_then(|c| c.sync_uid_next.or(c.uid_next));
        let can_delta = sidecar_count > 0 && uid_validity_ok && native_owner_ok && cached_uid_next.is_some();

        // ── Cold path: no usable cache — fetch the first page ──
        if !can_delta {
            // A UIDVALIDITY change means the server re-issued its UID space:
            // every cached UID now refers to a different message (or none).
            // Drop the whole generation, or those ghosts outlive the reload —
            // and with it any `lastReconcile` timestamp, which described a
            // reconcile against a UID space that no longer exists.
            let preserved_reconcile = if uid_validity_ok {
                cached.as_ref().and_then(|c| c.last_reconcile)
            } else {
                warn!(
                    "[sync] UIDVALIDITY changed for {} ({}) — clearing {} cached sidecars",
                    account.email, mailbox, sidecar_count
                );
                // Replacement is committed with the fetched batch and its prefetch seed.
                None
            };
            let ((headers, _total, _has_more, _skipped), fetched_validity) =
                imap::fetch_emails_page_bound(session, mailbox, 1, 500).await?;
            if fetched_validity != uid_validity { return Err("errors.bulkIdentityChanged".into()); }
            let new_emails = headers.len();
            cache_io(&io, move |io| {
                io.write_bound_headers(&headers, &seed, fetched_validity)?;
                let identity = imap::NativeHeaderIdentity { uid_validity: fetched_validity, ..seed.identity };
                io.write_meta_for(total, fetched_validity, server_uid_next, highest_modseq, preserved_reconcile, Some(total), Some(&identity))
            })
            .await?;
            info!("[sync] Full page sync for {} ({}): {} headers", account.email, mailbox, new_emails);
            // A backfill, not a delivery: there is no earlier cache to call any
            // of these an arrival against.
            return Ok(SyncDelta {
                new_emails, arrivals: 0, updated_flags: 0, total_emails: total, session_dirty: false,
                arrival_uids: Vec::new(), announced: false,
            });
        }

        // ── Delta path ──
        let cached_uid_next = cached_uid_next.unwrap();
        // The daemon's own baseline, falling back to `totalEmails` for a cache
        // written before this key existed — one sync of the old behaviour per
        // mailbox, rather than a UID listing storm across every account.
        let cached_total = cached
            .as_ref()
            .and_then(|c| c.sync_total_emails.or(c.total_emails))
            .unwrap_or(0);
        let cached_modseq = cached
            .as_ref()
            .and_then(|c| c.sync_highest_modseq.or(c.highest_modseq));
        let server_next = server_uid_next.unwrap_or(cached_uid_next);

        // 1. New arrivals — UIDs at or above the last known UIDNEXT.
        let mut new_headers = Vec::new();
        let mut fetched_validity = uid_validity;
        if server_next > cached_uid_next {
            let gap = server_next - cached_uid_next;
            if gap > MAX_DELTA_UID_GAP {
                // Too far behind for a range fetch to be cheaper than a page.
                let ((headers, _t, _h, _s), validity) =
                    imap::fetch_emails_page_bound(session, mailbox, 1, 500).await?;
                fetched_validity = validity;
                new_headers = headers;
            } else {
                let uids: Vec<u32> = (cached_uid_next..server_next).collect();
                let ((headers, _t), validity) =
                    imap::fetch_headers_by_uids_bound(session, mailbox, &uids).await?;
                fetched_validity = validity;
                new_headers = headers;
            }
        }

        if fetched_validity != uid_validity { return Err("errors.bulkIdentityChanged".into()); }

        // Of those, the ones that are really a DELIVERY. Two things disqualify
        // a fetched header: it sits below the baseline (the page fetched for a
        // wide gap is the newest 500 of the mailbox, not 500 arrivals), or the
        // cache already holds it — the app fetches the same mail into the same
        // cache, and announcing what it already put on screen is a second
        // banner for one message. Read before the header write at the bottom,
        // and only when something was fetched, so a quiet sync pays nothing.
        let arrival_uids: Vec<u32> = if new_headers.is_empty() {
            Vec::new()
        } else {
            let have = cache_io(&io, |io| Ok(io.cached_uids())).await?;
            new_headers
                .iter()
                .filter(|h| h.uid >= cached_uid_next && !have.contains(&h.uid))
                .map(|h| h.uid)
                .collect()
        };
        let arrivals = arrival_uids.len();

        // Publish arrivals now, not after the flag step and the reconcile
        // below — see `sync_account_announcing`. The headers go in first, so
        // the app's repaint finds the rows; the meta waits for the end as
        // before, so a sync that fails later is retried from the same place.
        // For a folder just opened (`sync.now`) this record counts none: the
        // lists read the cache again, no banner.
        let mut announced = false;
        let written = arrivals > 0;
        if written {
            let headers = new_headers.clone();
            let seed = seed.clone();
            cache_io(&io, move |io| io.write_bound_headers(&headers, &seed, fetched_validity)).await?;
            if let Some(evidence) = evidence {
                if let Some(state) = self.daemon.get().and_then(|weak| weak.upgrade()) {
                    if let Some(source) = crate::sync_observation::complete_ticket_in_mailbox(
                        &state, evidence, mailbox).await {
                        let counted = if announce { arrival_uids.clone() } else { Vec::new() };
                        announced = crate::sync_observation::retry_busy(||
                            crate::sync_observation::publish_sources(&state, evidence,
                                vec![(source.clone(), counted.clone(), 0)])).await.is_ok() && announce;
                    }
                }
            } else {
                // Standalone engine callers keep the original unqualified API.
                self.note_change(account_id, mailbox, if announce { arrivals } else { 0 }, 0);
                announced = announce;
            }
        }

        // 2. Flag changes — CONDSTORE tells us exactly which UIDs moved.
        let mut updated_flags = 0;
        match (cached_modseq, highest_modseq) {
            (Some(cached_modseq), Some(server_modseq)) if server_modseq != cached_modseq => {
                match imap::fetch_changed_flags(session, mailbox, cached_modseq).await {
                    Ok(changes) => {
                        updated_flags = cache_io(&io, move |io| io.patch_flags(&changes)).await?;
                    }
                    Err(e) => warn!("[sync] CHANGEDSINCE failed for {}: {}", account.email, e),
                }
            }
            (Some(_), Some(_)) => {} // modseq unchanged — no flags moved
            _ => {
                // No CONDSTORE: nothing would ever refresh read/star state on
                // already-cached messages. Re-read flags (no headers) for the
                // recent window instead — one command, ~40 bytes per message.
                let from_uid = cached_uid_next.saturating_sub(FLAG_REFRESH_WINDOW).max(1);
                match imap::fetch_flags_from(session, mailbox, from_uid).await {
                    Ok(flags) => {
                        updated_flags = cache_io(&io, move |io| io.patch_flags(&flags)).await?;
                    }
                    Err(e) => warn!("[sync] Flag refresh failed for {}: {}", account.email, e),
                }
            }
        }

        // 3. Expunges — CONDSTORE cannot report them (CHANGEDSINCE reports flag
        //    changes, never removals) and UIDNEXT does not move on delete, so the
        //    only cheap signal is the message count: a delete anywhere in the
        //    mailbox, oldest included, shifts EXISTS by -1 while new_headers
        //    accounts for the arrivals.
        //
        //    That gate has one blind spot: if a fetch silently skips an arrival
        //    AND the same number of messages were expunged, the counts cancel and
        //    a deleted message would linger. So also reconcile on a timer — one
        //    UID SEARCH ALL per RECONCILE_INTERVAL_MS bounds how long any missed
        //    expunge can survive, at negligible cost.
        //
        //    The count it compares against is the daemon's own (`cached_total`,
        //    see above): the app writes the shared `totalEmails`, and a fresh
        //    server count landing there beside a still-cached deleted row made
        //    the arithmetic come out even with the expunge still on disk.
        //
        //    Holding MORE rows than the server says exist is the same divergence
        //    seen from the other side, and costs nothing to check. It cannot fire
        //    on a partly-cached mailbox — the cold path caches the newest 500 of
        //    15,000, which is fewer rows than EXISTS, not more — so it never
        //    turns into a UID listing on every sync.
        //
        //    The listing also heals the other direction (`heal_holes`): a uid
        //    the server still lists but the cache lost. Nothing the count gate
        //    reads can see such a hole — the server count did not move — so
        //    the one extra reason to list is the app having taken rows off
        //    since this daemon's last count while EXISTS stood still
        //    (`holes_suspected`). A real delete moves the count and goes the
        //    usual way, QRESYNC included; a partly cached mailbox is short of
        //    EXISTS by design and never lists for that alone.
        let expected_total = cached_total + new_headers.len() as u32;
        let counts_disagree = total != expected_total || sidecar_count as u32 > total;
        let app_removed = cached.as_ref().and_then(|c| c.app_removed_since_sync).unwrap_or(0);
        let holes_suspected = !counts_disagree && app_removed > 0 && (sidecar_count as u32) < total;
        let reconcile_due = cached
            .as_ref()
            .and_then(|c| c.last_reconcile)
            .map_or(true, |t| now_ms().saturating_sub(t) > RECONCILE_INTERVAL_MS);

        let mut reconciled_at = cached.as_ref().and_then(|c| c.last_reconcile);
        let mut session_dirty = false;
        // Advance the baseline only when this sync can account for the count it
        // saw. A reconcile that was needed and did not complete leaves it where
        // it was, so the next sync disagrees again and retries — adopting the
        // unexplained total instead would forget the divergence for 6 hours.
        let mut sync_total = Some(total);
        // A count that disagrees on a QRESYNC server asks the server which
        // UIDs vanished instead of listing every one of them (4035 UIDs took
        // ~51 s on Gmail, which has no QRESYNC and keeps the listing). Only
        // an answer that accounts for the whole difference is taken; anything
        // else, an error included, falls through to the listing below. The
        // 6 h timer still lists, as the net under everything.
        let mut explained = false;
        if counts_disagree && !reconcile_due {
            if let (Some(validity), Some(modseq)) = (uid_validity, cached_modseq) {
                if self.pool.has_capability(&account.imap_config, "QRESYNC").await {
                    explained = self
                        .qresync_prune(account, &io, mailbox, validity, modseq, cached_uid_next, expected_total, total, sidecar_count)
                        .await;
                }
            }
        }
        // A listing this sync needed and did not get keeps the baseline, and
        // with it the app's tally, so the next sync asks again.
        let listing_needed = counts_disagree || holes_suspected;
        if (counts_disagree && !explained) || reconcile_due || holes_suspected {
            // A row written from here on may be newer than the listing.
            let searched_at = now_ms();
            match imap::search_all_uid_flags(session, mailbox).await {
                Ok(listed) if listed.is_empty() && total > 0 => {
                    warn!("[sync] UID SEARCH returned 0 but EXISTS={} — skipping prune", total);
                    if listing_needed {
                        sync_total = None;
                    }
                }
                Ok(listed) => {
                    let server_uid_count = listed.len();
                    let uids: Vec<u32> = listed.iter().map(|(uid, _)| *uid).collect();
                    let pruned = cache_io(&io, move |io| io.prune(&uids, searched_at)).await?;
                    reconciled_at = Some(now_ms());
                    let healed = match self.heal_holes(session, account, &io, mailbox, &listed, cached_uid_next).await {
                        Ok(n) => n,
                        Err(e) => {
                            // Best-effort like the listing: the rows stay
                            // missing until the next listing, nothing is lost.
                            warn!("[sync] Hole heal failed for {} ({}): {}", account.email, mailbox, e);
                            session_dirty = true;
                            0
                        }
                    };
                    info!(
                        "[sync] Reconciled {} ({}): {} server UIDs, {} pruned, {} restored (counts_disagree={}, due={}, holes_suspected={})",
                        account.email, mailbox, server_uid_count, pruned, healed, counts_disagree, reconcile_due, holes_suspected
                    );
                }
                Err(e) => {
                    warn!("[sync] UID listing failed for {}: {}", account.email, e);
                    session_dirty = true;
                    if listing_needed {
                        sync_total = None;
                    }
                }
            }
        }

        let new_count = new_headers.len();
        cache_io(&io, move |io| {
            if !new_headers.is_empty() && !written {
                io.write_bound_headers(&new_headers, &seed, fetched_validity)?;
            }
            let identity = imap::NativeHeaderIdentity { uid_validity: fetched_validity, ..seed.identity };
            io.write_meta_for(total, fetched_validity, server_uid_next, highest_modseq, reconciled_at, sync_total, Some(&identity))
        })
        .await?;

        info!(
            "[sync] Delta sync for {} ({}): {} new, {} flag updates, {} total",
            account.email, mailbox, new_count, updated_flags, total
        );

        Ok(SyncDelta {
            new_emails: new_count,
            arrivals,
            updated_flags,
            total_emails: total,
            session_dirty,
            arrival_uids,
            announced,
        })
    }

    /// The QRESYNC half of the expunge gate: remove what the server says
    /// vanished since `modseq` and report whether that explains the count.
    /// `expected` is the daemon's baseline plus this sync's arrivals, `total`
    /// the EXISTS it is checked against.
    ///
    /// Explained means both halves of the gate close: the baseline less the
    /// vanished UIDs it held is EXISTS, and no more rows are cached than exist.
    /// A server that over-reports (RFC 7162 lets it, after trimming its change
    /// log) fails the first half, and the caller lists every UID as before.
    /// The rows removed here are gone from the server either way.
    #[allow(clippy::too_many_arguments)]
    async fn qresync_prune(
        &self,
        account: &SyncAccount,
        io: &CacheCtx,
        mailbox: &str,
        uid_validity: u32,
        modseq: u64,
        uid_next: u32,
        expected: u32,
        total: u32,
        sidecar_count: usize,
    ) -> bool {
        let changes = match imap::qresync_changes(&account.imap_config, &self.pool, mailbox, uid_validity, modseq, uid_next).await {
            Ok(changes) if changes.uid_validity == Some(uid_validity) => changes,
            Ok(_) => {
                warn!("[sync] QRESYNC for {} ({}) answered for another UIDVALIDITY", account.email, mailbox);
                return false;
            }
            Err(e) => {
                warn!("[sync] QRESYNC failed for {} ({}): {}", account.email, mailbox, e);
                return false;
            }
        };
        // Only UIDs the baseline counted: the known-UID range already asks for
        // no others, and a server that sends more anyway must not skew this.
        let vanished: Vec<u32> = changes.vanished.into_iter().filter(|uid| *uid < uid_next).collect();
        let vanished_count = vanished.len() as u32;
        let changed = changes.changed;
        let removed = match cache_io(io, move |io| {
            let removed = io.remove(&vanished)?;
            io.patch_flags(&changed)?;
            Ok(removed)
        })
        .await
        {
            Ok(removed) => removed,
            Err(e) => {
                warn!("[sync] QRESYNC prune failed for {} ({}): {}", account.email, mailbox, e);
                return false;
            }
        };
        let explained = expected.checked_sub(vanished_count) == Some(total)
            && sidecar_count.saturating_sub(removed) as u32 <= total;
        info!(
            "[sync] QRESYNC for {} ({}): {} vanished, {} pruned, explained={}",
            account.email, mailbox, vanished_count, removed, explained
        );
        explained
    }

    /// Put back rows the header cache lost while the server still lists them:
    /// the other half of the reconcile's prune. The prune only ever took rows
    /// away, so a row the app removed on a wrong "gone" (its body pass prunes
    /// on an empty fetch, `_pruneIfGone`) stayed missing for good, the cache
    /// sat short of EXISTS, and the vault's generation repair, which waits for
    /// a cache naming every message, never ran for that mailbox again.
    ///
    /// Candidates are uids in `listed` (this sync's listing, taken after the
    /// app's removal) that the cache lacks, and only inside the span the cache
    /// already holds: from its lowest cached uid up to `below` (the baseline
    /// UIDNEXT; arrivals above it are step 1's). Below the span is a partly
    /// cached mailbox's un-fetched past, which is the backfill's. Never put
    /// back:
    ///   - a uid the op journal still owes a move or a delete (an offline
    ///     move, or a refused delete kept for the replay: the server holds the
    ///     message only because the op has not run yet). Read twice, before
    ///     the fetch and again before the write, so an op queued while the
    ///     fetch ran counts too;
    ///   - a uid the server flags `\Deleted`, listed only until an expunge.
    /// At most `HEAL_MAX_PER_SYNC` per sync, newest first. The write fills only
    /// uids that still have no row and moves no count, and nothing here is an
    /// arrival: no announcement, no `new_emails`.
    async fn heal_holes(
        &self,
        session: &mut imap::ImapSession,
        account: &SyncAccount,
        io: &CacheCtx,
        mailbox: &str,
        listed: &[(u32, Vec<String>)],
        below: u32,
    ) -> Result<usize, String> {
        let have = cache_io(io, |io| Ok(io.cached_uids())).await?;
        let Some(&lowest) = have.iter().min() else { return Ok(0) };
        let mut holes: Vec<u32> = listed
            .iter()
            .filter(|(uid, flags)| {
                *uid >= lowest
                    && *uid < below
                    && !have.contains(uid)
                    && !flags.iter().any(|f| f.eq_ignore_ascii_case("\\Deleted"))
            })
            .map(|(uid, _)| *uid)
            .collect();
        if holes.is_empty() {
            return Ok(0);
        }
        let owed = self.owed_uids(&account.id, mailbox).await?;
        holes.retain(|uid| !owed.contains(uid));
        // A uid the server lists but never serves is the backfill's to retry.
        let (dead, _, dead_at) = cache_io(io, |io| Ok(io.unfetchable())).await?;
        let dead: HashSet<u32> = if (now_ms() as i64).saturating_sub(dead_at) < UNFETCHABLE_RETRY_MS {
            dead.into_iter().collect()
        } else {
            HashSet::new()
        };
        holes.retain(|uid| !dead.contains(uid));
        holes.sort_unstable_by(|a, b| b.cmp(a));
        holes.truncate(HEAL_MAX_PER_SYNC);
        if holes.is_empty() {
            return Ok(0);
        }

        let ((headers, _total), validity) = imap::fetch_headers_by_uids_bound(session, mailbox, &holes).await?;
        let identity = imap::NativeHeaderIdentity::new(&account.imap_config, &account.id, mailbox, validity);
        let owed = self.owed_uids(&account.id, mailbox).await?;
        let wanted: HashSet<u32> = holes.iter().copied().filter(|uid| !owed.contains(uid)).collect();
        let headers: Vec<ImapEmailHeader> = headers.into_iter().filter(|h| wanted.contains(&h.uid)).collect();
        if headers.is_empty() {
            return Ok(0);
        }
        let restored = cache_io(io, move |io| io.restore_bound(&headers, &identity)).await?;
        if !restored.is_empty() {
            info!(
                "[sync] Restored {} header rows the server still lists for {} ({}): {:?}",
                restored.len(), account.email, mailbox, &restored[..restored.len().min(20)]
            );
        }
        Ok(restored.len())
    }

    /// Uids of this mailbox the op journal (`pending_ops` in app.db) still
    /// owes a server mutation that takes the message out: every op but a flag
    /// change. An app.db that will not open fails the heal rather than reading
    /// as "nothing owed": putting back a row the user removed is the one
    /// outcome this must never have. (Past the open, `ops::read` still answers
    /// empty on a query error and an entry's unparseable uid list reads as
    /// no uids, the same as every other journal reader.)
    pub(crate) async fn owed_uids(&self, account_id: &str, mailbox: &str) -> Result<HashSet<u32>, String> {
        let (app_dir, account_id, mailbox) = (self.app_dir.clone(), account_id.to_string(), mailbox.to_string());
        tokio::task::spawn_blocking(move || {
            mailvault_core::app_db::with(&app_dir, |conn| Ok(mailvault_core::app_db::ops::read(conn)))
                .map(|rows| {
                    rows.into_iter()
                        .filter(|(_, op, acc, mb, _, _, _)| op != "flag" && *acc == account_id && *mb == mailbox)
                        .flat_map(|(_, _, _, _, uids_json, _, _)| {
                            serde_json::from_str::<Vec<u32>>(&uids_json).unwrap_or_default()
                        })
                        .collect()
                })
        })
        .await
        .map_err(|e| format!("journal read task failed: {e}"))?
    }

    /// Get current sync state for all accounts.
    pub async fn get_states(&self) -> Vec<SyncState> {
        self.states.lock().await.values().cloned().collect()
    }

    /// Get sync state for a single account.
    pub async fn get_state(&self, account_id: &str) -> Option<SyncState> {
        self.states.lock().await.get(account_id).cloned()
    }

    /// Is a cold-cache backfill in flight for this account (any mailbox)?
    ///
    /// The app asks before falling back to its own server pagination — without
    /// this the two would race, each re-downloading what the other just wrote.
    pub async fn is_backfilling(&self, account_id: &str) -> bool {
        let prefix = format!("{}\u{1}", account_id);
        if self.fills.lock().unwrap_or_else(|e| e.into_inner()).keys().any(|k| k.starts_with(&prefix)) {
            return true;
        }
        self.backfilling.lock().await.iter().any(|k| k.starts_with(&prefix))
    }

    /// How many messages the server has that the sidecar cache does not.
    ///
    /// The delta gate can't see this: it compares the server's EXISTS against
    /// `_meta.json.totalEmails`, which is the count the server reported LAST
    /// time — so a mailbox holding 503 sidecars out of 15,060 looks perfectly
    /// in sync, and nothing ever fills it in.
    pub async fn sidecar_shortfall(&self, account_id: &str, mailbox: &str, total: u32) -> usize {
        let io = self.cache_ctx(account_id, mailbox);
        // A directory listing: never on the caller's worker thread.
        let cached = cache_io(&io, |io| Ok(io.sidecar_count() + io.unfetchable_count())).await.unwrap_or(0);
        (total as usize).saturating_sub(cached)
    }

    pub(crate) async fn sidecar_shortfall_with_stamp(&self, stamp: &crate::account_lifecycle::AccountStamp,
        mailbox: &str, total: u32) -> Result<usize, String> {
        let io = self.cache_ctx_with_stamp(stamp.id(), mailbox, Ok(stamp.clone()));
        let cached = cache_io(&io, |io| Ok(io.sidecar_count() + io.unfetchable_count())).await?;
        Ok((total as usize).saturating_sub(cached))
    }

    /// Refresh Complete has a strict outcome. Existing sync.now backfill keeps
    /// its legacy best-effort marker behavior in `backfill_mailbox`.
    pub(crate) async fn backfill_mailbox_with_stamp(&self, account: &SyncAccount, mailbox: &str,
        stamp: &crate::account_lifecycle::AccountStamp, total: u32) -> Result<(), String> {
        if account.imap_config.uses_jmap() { return Err("errors.bulkIdentityUncertain".into()); }
        if !self.net.is_online() { return Err("errors.syncOffline".into()); }
        let key = format!("{}\u{1}{}", account.id, mailbox);
        let io = self.cache_ctx_with_stamp(&account.id, mailbox, Ok(stamp.clone()));
        let owner = cache_io(&io, |io| io.native_owner()).await?;
        let completion = BackfillCompletion {
            requested_origin: mailvault_core::bulk_worker::origin_hash(&account.imap_config),
            cache_owner: owner,
        };
        let observed_marker = self.backfill_gave_up.lock().await.get(&key).cloned();
        if observed_marker.as_ref() == Some(&completion) {
            return Err("errors.syncHeadersIncomplete".into());
        }
        let unchanged = self.verified_snapshot(&io, &completion, total).await;
        if unchanged.is_some() && self.backfill_verified.lock().await.get(&key) == unchanged.as_ref() {
            return Ok(());
        }
        if !self.backfilling.lock().await.insert(key.clone()) {
            return Err("errors.operationRunning".into());
        }
        let result = self.run_backfill_with_stamp(account, mailbox, Some(stamp.clone()), Some(total)).await;
        self.backfilling.lock().await.remove(&key);
        let short = match &result {
            Ok(_) => self.sidecar_shortfall_with_stamp(stamp, mailbox, total).await,
            Err(_) => Err("errors.syncHeadersIncomplete".into()),
        };
        let mark_completion = match (&result, &short) {
            (Ok(_), Ok(0)) => false,
            (Ok(_), _) => true,
            (Err(error), _) => !error.contains("unparseable")
                && !matches!(error.as_str(), "errors.bulkIdentityChanged" | "errors.bulkIdentityUncertain"),
        };
        let mut markers = self.backfill_gave_up.lock().await;
        if markers.get(&key) == observed_marker.as_ref() {
            if mark_completion { markers.insert(key.clone(), completion.clone()); }
            else { markers.remove(&key); }
        }
        drop(markers);
        let verified = match (&result, &short) {
            (Ok(_), Ok(0)) => self.verified_snapshot(&io, &completion, total).await,
            _ => None,
        };
        match verified {
            Some(verified) => { self.backfill_verified.lock().await.insert(key, verified); }
            None => { self.backfill_verified.lock().await.remove(&key); }
        }
        result?;
        let short = short?;
        if short != 0 { return Err("errors.syncHeadersIncomplete".into()); }
        Ok(())
    }

    /// The cache as the delta sync just left it, as a `VerifiedComplete`, or
    /// `None` when it does not hold exactly `total` rows under a total the sync
    /// accounted for (a withheld count means the sync owes a listing).
    async fn verified_snapshot(&self, io: &CacheCtx, completion: &BackfillCompletion, total: u32)
        -> Option<VerifiedComplete> {
        let (meta, rows) = cache_io(io, |io| Ok(io.meta_and_count())).await.ok()?;
        let meta = meta?;
        (meta.sync_total_emails == Some(total) && rows == total as usize).then(|| VerifiedComplete {
            completion: completion.clone(),
            uid_validity: meta.uid_validity,
            uid_next: meta.sync_uid_next.or(meta.uid_next),
            total,
        })
    }

    /// Fill the sidecar cache up to the server's full message list.
    ///
    /// Runs after the delta sync has already answered the client, so it never
    /// delays `sync.wait`. Writes headers chunk by chunk rather than at the end,
    /// so the app's cache-drain sees progress while this is still running.
    pub async fn backfill_mailbox(&self, account: &SyncAccount, mailbox: &str) {
        // A JMAP account has no IMAP backfill: its older mail is listed when
        // the app pages the mailbox (`imap_get_emails` over JMAP). This path
        // would dial `imapHost` through the IMAP pool with the account's token.
        if account.imap_config.uses_jmap() {
            return;
        }
        // Offline: return *without* marking the key as gave-up. A backfill that
        // never dialled has not been proven unfetchable, and gave-up keys last
        // the life of the process — one dropped Wi-Fi would strand the mailbox
        // until the next restart.
        if !self.net.is_online() {
            return;
        }
        let key = format!("{}\u{1}{}", account.id, mailbox);
        let io = self.cache_ctx(&account.id, mailbox);
        let owner = cache_io(&io, |io| io.native_owner()).await;
        let completion = owner.ok().map(|cache_owner| BackfillCompletion {
            requested_origin: mailvault_core::bulk_worker::origin_hash(&account.imap_config),
            cache_owner,
        });
        let observed_marker = self.backfill_gave_up.lock().await.get(&key).cloned();
        if completion.is_some() && observed_marker == completion {
            return; // the same origin and cache owner already got nowhere
        }
        if !self.backfilling.lock().await.insert(key.clone()) {
            return; // already in flight
        }

        let fetched = self.run_backfill(account, mailbox).await;

        // Always clear in-flight first: the app pauses its own pagination while
        // this is set, so leaving it on a failure strands the mailbox loading
        // forever with nothing actually fetching.
        self.backfilling.lock().await.remove(&key);
        #[cfg(test)]
        self.pause_backfill_at(tests::BackfillPausePoint::BeforeCompletion).await;

        let mark_completion = match fetched {
            Ok(n) if n > 0 => false,
            Ok(_) => {
                info!("[backfill] Nothing fetched for {} ({}) — not retrying this session", account.email, mailbox);
                true
            }
            Err(e) => {
                warn!("[backfill] Failed for {} ({}): {}", account.email, mailbox, e);
                // collect_fetches_strict (B4) fails a page rather than silently
                // shortening it when one FETCH item didn't parse — a real-provider
                // quirk (this codebase's history has several: Purelymail's
                // mid-line keepalive, odd Dovecot/Gmail lines), not proof the
                // mailbox itself can't be fetched. A poisoned page is a page, not
                // an unfetchable mailbox: leave it out of `backfill_gave_up` so
                // the next sync tick's backfill retries it. Every other error
                // (dead socket, server refusal, ...) still gives up for this
                // observed owner. A refused ownership response says nothing
                // about a future current-owner run.
                !e.contains("unparseable") && !matches!(e.as_str(), "errors.bulkIdentityChanged" | "errors.bulkIdentityUncertain")
            }
        };
        let mut markers = self.backfill_gave_up.lock().await;
        // A may finish after a newer B attempt. Neither install nor cleanup
        // may replace a marker that A did not observe on admission.
        if markers.get(&key) == observed_marker.as_ref() {
            if mark_completion {
                if let Some(completion) = completion { markers.insert(key, completion); }
            } else {
                markers.remove(&key);
            }
        }
    }

    async fn run_backfill(&self, account: &SyncAccount, mailbox: &str) -> Result<usize, String> {
        self.run_backfill_with_stamp(account, mailbox, None, None).await
    }

    async fn run_backfill_with_stamp(&self, account: &SyncAccount, mailbox: &str,
        stamp: Option<crate::account_lifecycle::AccountStamp>, expected_total: Option<u32>) -> Result<usize, String> {
        retry_once_on_dead_socket(|fresh|
            self.backfill_on(account, mailbox, fresh, stamp.clone(), expected_total)).await
    }

    async fn backfill_on(
        &self,
        account: &SyncAccount,
        mailbox: &str,
        fresh: bool,
        stamp: Option<crate::account_lifecycle::AccountStamp>,
        expected_total: Option<u32>,
    ) -> Result<usize, String> {
        let config = &account.imap_config;
        let guard = if fresh {
            self.pool.get_background_fresh(config).await?
        } else {
            self.pool.get_background(config).await?
        };
        let PooledSessionGuard { mut session, last_selected: _, _permit } = guard;

        let outcome = self
            .backfill_with_session(&mut session, account, mailbox, stamp, expected_total)
            .await;

        let guard = PooledSessionGuard {
            session,
            last_selected: Some(mailbox.to_string()),
            _permit,
        };
        // A failed command may have left unread bytes in the session buffer —
        // re-pooling it hands the next caller the wrong reply.
        match &outcome {
            Ok(_) => self.pool.return_background(config, guard).await,
            Err(_) => self.pool.discard(config, guard).await,
        }

        outcome
    }

    async fn backfill_with_session(
        &self,
        session: &mut imap::ImapSession,
        account: &SyncAccount,
        mailbox: &str,
        stamp: Option<crate::account_lifecycle::AccountStamp>,
        expected_total: Option<u32>,
    ) -> Result<usize, String> {
        let strict = stamp.is_some();
        let io = match stamp {
            Some(stamp) => self.cache_ctx_with_stamp(account.id.as_str(), mailbox, Ok(stamp)).strict_origin(true),
            None => self.cache_ctx(account.id.as_str(), mailbox),
        };
        let seed = self.prepare_native_seed(&io, &account.imap_config).await?;
        #[cfg(test)]
        self.pause_backfill_at(tests::BackfillPausePoint::BeforeListing).await;
        let (listed_validity, listed) = imap::search_all_uid_flags_in_generation(session, mailbox).await?;
        let io = if strict { io.for_source(&account.imap_config, listed_validity) } else { io };
        let server_uids: Vec<u32> = listed.into_iter().map(|(uid, _)| uid).collect();
        if expected_total.is_some_and(|expected| server_uids.len() != expected as usize) {
            return Err("errors.syncHeadersIncomplete".into());
        }
        let expected_uids = strict.then(|| server_uids.clone());
        let listed_identity = imap::NativeHeaderIdentity::new(&account.imap_config, &account.id, mailbox, listed_validity);
        let (coverage_seed, read_uids) = (seed.clone(), !server_uids.is_empty());
        let listed_identity_for_read = listed_identity.clone();
        let have = cache_io(&io, move |io| io.listed_cache_uids(&coverage_seed, &listed_identity_for_read, read_uids)).await?;
        if server_uids.is_empty() {
            return Ok(0);
        }
        // UIDs an earlier pass asked for and the server never served are not
        // asked for again (a launch used to repeat them every time), until
        // they are a day old: a server that was only having a bad moment gets
        // another chance. A strict Refresh Complete asks for everything.
        let (dead_before, dead_validity, dead_at) = cache_io(&io, |io| Ok(io.unfetchable())).await?;
        let now = now_ms() as i64;
        let skip: HashSet<u32> = if !strict && dead_validity.is_some() && dead_validity == listed_validity
            && now.saturating_sub(dead_at) < UNFETCHABLE_RETRY_MS {
            dead_before.iter().copied().collect()
        } else {
            HashSet::new()
        };
        let listed_set: HashSet<u32> = server_uids.iter().copied().collect();
        // Newest first — the user is looking at the top of the list.
        let mut missing: Vec<u32> = server_uids
            .into_iter()
            .filter(|u| !have.contains(u) && !skip.contains(u))
            .collect();
        missing.sort_unstable_by(|a, b| b.cmp(a));
        let mut returned: HashSet<u32> = HashSet::new();
        // Every exit records what is still unfetchable: the skipped UIDs the
        // server still lists, plus what this pass asked for and never got.
        let remember = |returned: &HashSet<u32>| {
            let mut dead: Vec<u32> = skip.iter().copied().filter(|u| listed_set.contains(u)).collect();
            dead.extend(missing.iter().copied().filter(|u| !returned.contains(u)));
            dead.sort_unstable();
            let mut before = dead_before.clone();
            before.sort_unstable();
            let at = if skip.is_empty() { now } else { dead_at };
            (dead != before || (at != dead_at && !dead.is_empty())).then_some((dead, at))
        };
        if missing.is_empty() {
            if let (Some((dead, at)), Some(validity)) = (remember(&returned), listed_validity) {
                cache_io(&io, move |io| io.write_unfetchable(validity, &dead, at)).await?;
            }
            return Ok(0);
        }

        info!(
            "[backfill] {} ({}): {} headers missing from cache",
            account.email, mailbox, missing.len()
        );

        let mut written = 0usize;
        for chunk in missing.chunks(BACKFILL_CHUNK) {
            let seed = seed.clone();
            let ((headers, _total), validity) =
                imap::fetch_headers_by_uids_bound(session, mailbox, chunk).await?;
            if validity != listed_validity { return Err("errors.bulkIdentityChanged".into()); }
            if headers.is_empty() {
                // One chunk the server answers with nothing says nothing about
                // the older chunks: stopping here left them unasked for good.
                warn!("[backfill] Empty response for a {}-UID chunk — going on to the next", chunk.len());
                continue;
            }
            returned.extend(headers.iter().map(|h| h.uid));
            let chunk_len = headers.len();
            cache_io(&io, move |io| io.write_bound_headers(&headers, &seed, validity)).await?;
            written += chunk_len;
            info!(
                "[backfill] {} ({}): {}/{} headers cached",
                account.email, mailbox, written, missing.len()
            );
            #[cfg(test)]
            self.pause_backfill_at(tests::BackfillPausePoint::AfterChunk).await;
        }

        if let (Some((dead, at)), Some(validity)) = (remember(&returned), listed_validity) {
            if !dead.is_empty() {
                info!("[backfill] {} ({}): {} listed UIDs never served — not asking again for a day", account.email, mailbox, dead.len());
            }
            cache_io(&io, move |io| io.write_unfetchable(validity, &dead, at)).await?;
        }

        if let Some(expected_uids) = expected_uids {
            let coverage_seed = seed.clone();
            let listed_identity = listed_identity.clone();
            let covered = cache_io(&io, move |io|
                io.listed_cache_uids(&coverage_seed, &listed_identity, true)).await?;
            if !expected_uids.iter().all(|uid| covered.contains(uid)) {
                return Err("errors.syncHeadersIncomplete".into());
            }
        }

        Ok(written)
    }
}

// ── One cache step, on a blocking thread ────────────────────────────────────
//
// `sync_mailbox` and `backfill_with_session` are async tasks on the daemon's
// startup runtime. Every cache step they take is disk work — a directory
// listing of a mailbox that can hold 30k sidecars, up to 500 sidecar writes,
// and the SQL mirror under the shared custody mutex — and running it inline
// parked a tokio worker for the whole step. Each step now goes through
// `cache_io`, which owns a clone of everything the step needs; the sidecar
// write, its SQL mirror and the contacts observation travel together, so one
// step is one hop, not four (2026-09-20, same pass that moved the socket and
// the classification walk off the worker threads).

#[derive(Clone)]
pub(crate) struct NativeBatchSeed {
    identity: imap::NativeHeaderIdentity,
    expected: serde_json::Value,
}

impl NativeBatchSeed {
    pub(crate) fn matches(&self, identity: &imap::NativeHeaderIdentity) -> bool {
        self.expected == serde_json::json!(identity)
    }
    pub(crate) fn identity(&self) -> &imap::NativeHeaderIdentity { &self.identity }
    pub(crate) fn expected_owner(&self) -> Result<Option<imap::NativeHeaderIdentity>, String> {
        serde_json::from_value(self.expected.clone())
            .map_err(|_| "errors.bulkIdentityUncertain".to_owned())
    }
}

/// What a completed walk may take out of the cache (`finish_native_walk`).
pub(crate) struct WalkPrune {
    /// The uids cached before the walk's first provider request: a row another
    /// writer saved while it ran is never in it.
    pub baseline: HashSet<u32>,
    /// Uids the op journal owes a delete or move: not this walk's to remove.
    pub protect: HashSet<u32>,
    /// When `baseline` was read (ms): a row written since is newer than the
    /// walk that judges it gone, and stays.
    pub asked_at: i64,
}

#[derive(Clone)]
pub(crate) struct CacheCtx {
    lifecycle: crate::account_lifecycle::AccountLifecycle,
    stamp: Result<crate::account_lifecycle::AccountStamp, crate::account_lifecycle::LifecycleError>,
    owned: Option<crate::account_lifecycle::LocalCommitPermit>,
    vault_closed: Arc<AtomicBool>,
    vault_gate: Arc<std::sync::RwLock<()>>,
    account: String,
    mailbox: String,
    contacts: Arc<ContactsState>,
    db: Option<Arc<mailvault_core::custody::SharedConn>>,
    /// Where the classifications live: mail the server lost leaves Cleanup.
    app_dir: PathBuf,
    source_identity: Option<imap::NativeHeaderIdentity>,
    strict_origin: bool,
    expected_owner: Option<serde_json::Value>,
}

impl CacheCtx {
    fn commit(&self) -> Result<crate::account_lifecycle::LocalCommitPermit, String> {
        if let Some(expected) = self.source_identity.as_ref().filter(|_| self.strict_origin) {
            let listing = mailvault_core::accounts_doc::list(
                &mailvault_core::accounts_doc::shared(&self.app_dir))
                .map_err(|_| "errors.bulkIdentityUncertain".to_owned())?;
            if !mailvault_core::accounts_doc::authoritative_ids(&listing.accounts).contains(&self.account) {
                return Err("errors.bulkIdentityChanged".into());
            }
            let row = listing.accounts.iter().find(|row|
                row.get("id").and_then(serde_json::Value::as_str) == Some(self.account.as_str()));
            let current = row.and_then(|row| crate::credentials::config_from_record(row).ok())
                .ok_or("errors.bulkIdentityUncertain")?;
            if mailvault_core::bulk_worker::origin_hash(&current) != expected.origin_hash {
                return Err("errors.bulkIdentityChanged".into());
            }
        }
        if let Some(permit) = &self.owned { return Ok(permit.clone()); }
        let stamp = self.stamp.as_ref().map_err(|_| "errors.keychainBusy".to_owned())?;
        self.lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())
    }
    pub(crate) fn strict_origin(mut self, strict: bool) -> Self {
        self.strict_origin = strict;
        self
    }
    pub(crate) fn expect_native_seed(mut self, seed: &NativeBatchSeed) -> Self {
        self.expected_owner = Some(seed.expected.clone());
        self
    }
    pub(crate) fn for_source(&self, config: &ImapConfig, validity: Option<u32>) -> Self {
        let mut io = self.clone();
        io.source_identity = Some(imap::NativeHeaderIdentity::new(config, &self.account, &self.mailbox, validity));
        io
    }

    pub(crate) fn for_jmap_source(&self, config: &ImapConfig, mailbox_id: &str) -> Self {
        let mut io = self.for_source(config, Some(1));
        io.source_identity.as_mut().unwrap().jmap_mailbox_id = Some(mailbox_id.into());
        io
    }

    /// Times the custody lock like `custody::with_conn` does: this holds the
    /// same connection directly.
    #[track_caller]
    fn with_db<T>(&self, f: impl FnOnce(&mailvault_core::custody::Connection) -> Result<T, String>) -> Result<Option<T>, String> {
        let Some(attached) = self.db.as_ref() else { return Ok(None) };
        let (caller, asked) = (std::panic::Location::caller(), std::time::Instant::now());
        let guard = attached.lock().unwrap_or_else(|p| p.into_inner());
        let acquired = std::time::Instant::now();
        let Some(conn) = guard.as_ref() else { return Ok(None) };
        if self.strict_origin {
            if let Some(expected) = &self.expected_owner {
                let current = mailvault_core::custody::cache::native_identity(conn, &self.account, &self.mailbox)?;
                if serde_json::json!(current) != *expected
                    && !(expected.is_null() && current.as_ref() == self.source_identity.as_ref()) {
                    return Err("errors.bulkIdentityChanged".into());
                }
            }
        }
        let result = f(conn).map(Some);
        drop(guard);
        crate::custody::note_lock_timing(caller, asked, acquired);
        result
    }

    fn native_owner(&self) -> Result<Option<imap::NativeHeaderIdentity>, String> {
        self.with_db(|conn| mailvault_core::custody::cache::native_identity(conn, &self.account, &self.mailbox))?
            .ok_or_else(|| "errors.bulkIdentityUncertain".into())
    }

    /// The publication expectation is observed before FETCH, never repaired after it.
    pub(crate) fn native_seed(&self, config: &ImapConfig) -> Result<NativeBatchSeed, String> {
        let expected = self.native_owner()?;
        Ok(NativeBatchSeed { identity: self.source_identity.clone().unwrap_or_else(|| imap::NativeHeaderIdentity::new(config, &self.account, &self.mailbox, None)), expected: serde_json::json!(expected) })
    }

    /// Coverage and its owner are one custody read, including before zero-work exits.
    /// An empty provider listing needs only metadata, never a UID-set scan.
    fn listed_cache_uids(&self, seed: &NativeBatchSeed, listed: &imap::NativeHeaderIdentity, read_uids: bool) -> Result<HashSet<u32>, String> {
        self.listed_cache_uids_in(seed, listed, read_uids, crate::custody::UID_PAGE, crate::custody::pause)
    }

    fn listed_cache_uids_in(&self, seed: &NativeBatchSeed, listed: &imap::NativeHeaderIdentity, read_uids: bool, page: usize, between: impl FnMut(std::time::Duration)) -> Result<HashSet<u32>, String> {
        let owned_by_listed = self.with_db(|conn| {
            let current = mailvault_core::custody::cache::native_identity(conn, &self.account, &self.mailbox)?;
            if serde_json::json!(current) != seed.expected && current.as_ref() != Some(listed) {
                return Err("errors.bulkIdentityChanged".into());
            }
            Ok(current.as_ref() == Some(listed))
        })?.ok_or("errors.bulkIdentityUncertain")?;
        if !read_uids || !owned_by_listed {
            return Ok(HashSet::new());
        }
        // A page per hold, the owner checked in each: a page read under another
        // owner says nothing about this listing.
        self.held_uids(page, between, |f| self.with_db(|conn| {
            let current = mailvault_core::custody::cache::native_identity(conn, &self.account, &self.mailbox)?;
            if current.as_ref() != Some(listed) {
                return Err("errors.bulkIdentityChanged".into());
            }
            f(conn)
        }))?.ok_or_else(|| "errors.bulkIdentityUncertain".into())
    }

    pub(crate) fn write_bound_headers(&self, headers: &[ImapEmailHeader], seed: &NativeBatchSeed, validity: Option<u32>) -> Result<(), String> {
        let permit = self.commit()?;
        self.vault_open()?;
        let mut identity = seed.identity.clone();
        identity.uid_validity = validity;
        let value = serde_json::json!({"emails": headers, "nativeIdentity": identity, "nativeExpectedIdentity": seed.expected});
        let now = mailvault_core::people::model::now_ms();
        let added = self.with_db(|conn| mailvault_core::custody::cache::save_headers_reporting_new(conn, &self.account, &self.mailbox, &value.to_string(), now))?.ok_or("errors.bulkIdentityUncertain")?;
        let written: Vec<_> = headers.iter().filter(|h| added.contains(&h.uid)).cloned().collect();
        self.contacts.observe_headers_owned(self.stamp.as_ref().unwrap(), &permit, &self.mailbox, &written);
        Ok(())
    }

    /// The end of a provider walk that ran to its last page: every listed uid
    /// the walk wrote (`listed` less `unwritten`, the rows it left out on
    /// purpose) is held under the seed's owner. With `prune`, the folder is
    /// exactly the listed set (the caller proved the provider's own count), so
    /// the rows that were cached before the walk (`prune.baseline`), are not
    /// listed and are not protected leave the cache by the same removal a
    /// provider-side disappearance uses everywhere else (`remove`): rows only,
    /// no vault copy, no custody stamp. Returns the uids removed.
    pub(crate) fn finish_native_walk(&self, seed: &NativeBatchSeed, listed: &HashSet<u32>,
        unwritten: &HashSet<u32>, prune: Option<&WalkPrune>) -> Result<Vec<u32>, String> {
        self.finish_native_walk_in(seed, listed, unwritten, prune, (crate::custody::UID_PAGE, PRUNE_CHUNK), crate::custody::pause)
    }

    /// `finish_native_walk` in units: the folder's uids a page per hold, then
    /// the prune a chunk per hold, the owner checked in every hold. Not a
    /// snapshot and need not be: a row written since the baseline was read is
    /// spared by the delete itself (`remove_headers_written_by`).
    fn finish_native_walk_in(&self, seed: &NativeBatchSeed, listed: &HashSet<u32>,
        unwritten: &HashSet<u32>, prune: Option<&WalkPrune>, (page, chunk): (usize, usize), mut between: impl FnMut(std::time::Duration)) -> Result<Vec<u32>, String> {
        let _permit = self.commit()?;
        if prune.is_some() { self.vault_open()?; }
        let owned = |f: &dyn Fn(&mailvault_core::custody::Connection) -> Result<Vec<u32>, String>| self.require_db(|conn| {
            let current = mailvault_core::custody::cache::native_identity(conn, &self.account, &self.mailbox)?;
            if current.as_ref() != Some(&seed.identity) {
                return Err("errors.bulkIdentityChanged".into());
            }
            f(conn)
        });
        let held = self.held_uids(page, &mut between, |f| owned(f).map(Some))?.unwrap_or_default();
        if !listed.iter().filter(|uid| !unwritten.contains(uid)).all(|uid| held.contains(uid)) {
            return Err("errors.syncHeadersIncomplete".into());
        }
        let Some(prune) = prune else { return Ok(Vec::new()) };
        let mut gone: Vec<u32> = prune.baseline.iter().copied()
            .filter(|uid| held.contains(uid) && !listed.contains(uid) && !prune.protect.contains(uid))
            .collect();
        gone.sort_unstable();
        let mut removed = Vec::new();
        for (i, uids) in gone.chunks(chunk).enumerate() {
            if i > 0 {
                between(std::time::Duration::from_millis(2));
            }
            let taken = owned(&|conn| mailvault_core::custody::cache::remove_headers_written_by(conn, &self.account, &self.mailbox, uids, prune.asked_at))?;
            // Per chunk: a later chunk that fails must not keep these in Cleanup.
            crate::classification::forget_at(&self.app_dir, &self.account, &self.mailbox, &taken);
            removed.extend(taken);
        }
        Ok(removed)
    }

    /// Everything a sync step needs to know about what is already cached.
    fn meta_and_count(&self) -> (Option<CachedMeta>, usize) {
        let read = self.with_db(|conn| {
            let meta = mailvault_core::custody::cache::stored_meta(conn, &self.account, &self.mailbox)?;
            let count = mailvault_core::custody::cache::count(conn, &self.account, &self.mailbox)?;
            Ok((meta.as_ref().map(cached_meta_from_json), count))
        });
        read.ok().flatten().unwrap_or((None, 0))
    }

    /// Not a snapshot (`held_uids`); a failed page reads as empty, as a
    /// failed read did, never as part of the folder.
    pub(crate) fn cached_uids(&self) -> HashSet<u32> {
        self.held_uids(crate::custody::UID_PAGE, crate::custody::pause, |f| self.with_db(f))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    /// The folder's cached uids, a page of the key index per hold of the
    /// custody lock through `hold` (`with_db` or `require_db`): one hold for a
    /// big folder's every uid took seconds. A row written meanwhile may or may
    /// not be in it.
    fn held_uids(&self, page: usize, mut between: impl FnMut(std::time::Duration),
        hold: impl Fn(&dyn Fn(&mailvault_core::custody::Connection) -> Result<Vec<u32>, String>) -> Result<Option<Vec<u32>>, String>) -> Result<Option<HashSet<u32>>, String> {
        let (mut out, mut after) = (HashSet::new(), -1i64);
        loop {
            let started = std::time::Instant::now();
            let Some(raw) = hold(&|conn| mailvault_core::custody::cache::held_uid_page(conn, &self.account, &self.mailbox, after, page))? else { return Ok(None) };
            let held = started.elapsed();
            let full = raw.len() == page;
            after = raw.last().map_or(after, |uid| i64::from(*uid));
            out.extend(raw);
            if !full {
                return Ok(Some(out));
            }
            between(held);
        }
    }

    /// The UIDs the server lists but never served, as `cache::unfetchable`.
    fn unfetchable(&self) -> (Vec<u32>, Option<u32>, i64) {
        self.with_db(|conn| mailvault_core::custody::cache::unfetchable(conn, &self.account, &self.mailbox))
            .ok()
            .flatten()
            .unwrap_or((Vec::new(), None, 0))
    }

    /// The unfetchable uids still accounted for, as `cache::unfetchable_count`.
    fn unfetchable_count(&self) -> usize {
        self.with_db(|conn| mailvault_core::custody::cache::unfetchable_count(conn, &self.account, &self.mailbox))
            .ok()
            .flatten()
            .unwrap_or(0)
    }

    fn write_unfetchable(&self, validity: u32, uids: &[u32], at: i64) -> Result<(), String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        self.require_db(|conn| {
            mailvault_core::custody::cache::save_unfetchable(conn, &self.account, &self.mailbox, validity, uids, at)
        })
    }

    fn sidecar_count(&self) -> usize {
        self.with_db(|conn| mailvault_core::custody::cache::count(conn, &self.account, &self.mailbox))
            .ok()
            .flatten()
            .unwrap_or(0)
    }

    /// The header cache is the custody store now, so a step that cannot reach
    /// it has nowhere to put what it fetched. Failing is the point: the old
    /// sidecar files were a second place to land, and silently writing to
    /// neither would leave the mailbox looking uncached forever.
    #[track_caller]
    fn require_db<T>(
        &self,
        f: impl FnOnce(&mailvault_core::custody::Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_db(|conn| {
            if let Some(source) = &self.source_identity {
                // The meta row only: this runs before every write of a sync.
                let meta = mailvault_core::custody::cache::stored_meta(conn, &self.account, &self.mailbox)?;
                if let Some(current) = meta.as_ref().and_then(|v| v.get("nativeIdentity")).filter(|v| !v.is_null()) {
                    let current: imap::NativeHeaderIdentity = serde_json::from_value(current.clone()).map_err(|e| e.to_string())?;
                    if &current != source { return Err("errors.bulkIdentityChanged".into()); }
                }
            }
            f(conn)
        })?
            .ok_or_else(|| "custody store is not open — nothing to cache into".to_string())
    }

    pub(crate) fn write_meta(
        &self,
        total: u32,
        uid_validity: Option<u32>,
        uid_next: Option<u32>,
        highest_modseq: Option<u64>,
        last_reconcile: Option<u64>,
        sync_total: Option<u32>,
    ) -> Result<(), String> {
        self.write_meta_for(total, uid_validity, uid_next, highest_modseq, last_reconcile, sync_total, None)
    }

    pub(crate) fn write_meta_for(&self, total: u32, uid_validity: Option<u32>, uid_next: Option<u32>, highest_modseq: Option<u64>, last_reconcile: Option<u64>, sync_total: Option<u32>, identity: Option<&imap::NativeHeaderIdentity>) -> Result<(), String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        // `syncTotalEmails` is the daemon's own copy of EXISTS. `None` writes a
        // JSON null, which the meta merge skips — the stored baseline survives
        // a sync that could not account for the count it just saw.
        let mut value = serde_json::json!({
            "totalEmails": total, "uidValidity": uid_validity, "uidNext": uid_next,
            "highestModseq": highest_modseq, "lastReconcile": last_reconcile, "lastSynced": now_ms(),
            "syncTotalEmails": sync_total, "syncUidNext": uid_next,
            "syncHighestModseq": highest_modseq,
            // A fresh count already reflects the app's removals: its tally
            // (read by the search index's listing, and by the hole heal's
            // trigger, never by the expunge gate's arithmetic) restarts.
            mailvault_core::custody::cache::APP_REMOVED_SINCE_SYNC: sync_total.map(|_| 0),
        });
        if let Some(identity) = identity { value["nativeIdentity"] = serde_json::json!(identity); }
        self.require_db(|conn| {
            mailvault_core::custody::cache::save_headers(conn, &self.account, &self.mailbox, &value.to_string())
        })
    }

    /// The header rows and the contacts observation — the two things that
    /// always follow a header fetch.
    pub(crate) fn write_headers(&self, headers: &[ImapEmailHeader]) -> Result<(), String> {
        let permit = self.commit()?;
        self.vault_open()?;
        let value = serde_json::json!({"emails": headers});
        let now = mailvault_core::people::model::now_ms();
        let added = self.require_db(|conn| {
            mailvault_core::custody::cache::save_headers_reporting_new(conn, &self.account, &self.mailbox, &value.to_string(), now)
        })?;
        info!("[sync] Cache written: {} headers", headers.len());
        // Only rows new to the cache: a delta fetch from the daemon's UIDNEXT
        // can repeat uids the app already cached and counted.
        let written: Vec<ImapEmailHeader> = headers.iter().filter(|h| added.contains(&h.uid)).cloned().collect();
        self.contacts.observe_headers_owned(self.stamp.as_ref().unwrap(), &permit, &self.mailbox, &written);
        Ok(())
    }

    /// The hole heal's write: only uids with no row are written (a row written
    /// since the fetch is newer), and the meta is left alone. Returns the uids
    /// written.
    fn restore_bound(&self, headers: &[ImapEmailHeader], identity: &imap::NativeHeaderIdentity) -> Result<Vec<u32>, String> {
        let permit = self.commit()?;
        self.vault_open()?;
        let rows = match serde_json::to_value(headers).map_err(|e| e.to_string())? {
            serde_json::Value::Array(rows) => rows,
            _ => return Ok(Vec::new()),
        };
        let restored = self.with_db(|conn| {
            mailvault_core::custody::cache::restore_missing_headers_bound(conn, &self.account, &self.mailbox, &rows, identity)
        })?.ok_or("errors.bulkIdentityUncertain")?;
        if !restored.is_empty() {
            let written: Vec<ImapEmailHeader> =
                headers.iter().filter(|h| restored.contains(&h.uid)).cloned().collect();
            self.contacts.observe_headers_owned(self.stamp.as_ref().unwrap(), &permit, &self.mailbox, &written);
        }
        Ok(restored)
    }

    pub(crate) fn patch_flags(&self, changes: &[(u32, Vec<String>)]) -> Result<usize, String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        self.require_db(|conn| {
            mailvault_core::custody::cache::patch_flags(conn, &self.account, &self.mailbox, changes)
        })
    }

    pub(crate) fn remove(&self, uids: &[u32]) -> Result<usize, String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        let removed =
            self.require_db(|conn| mailvault_core::custody::cache::remove_headers(conn, &self.account, &self.mailbox, uids))?;
        crate::classification::forget_at(&self.app_dir, &self.account, &self.mailbox, uids);
        Ok(removed)
    }

    /// Drops the cached rows `live` (a UID SEARCH asked at `searched_at`) does
    /// not list.
    fn prune(&self, live: &[u32], searched_at: u64) -> Result<usize, String> {
        self.prune_in(live, searched_at, (crate::custody::UID_PAGE, PRUNE_CHUNK), || std::thread::sleep(std::time::Duration::from_millis(2)))
    }

    /// `prune`: the uids are read a page per hold, then deleted a chunk per
    /// hold of the custody lock (a big folder's prune held it for all of
    /// them). The read is no snapshot and need not be: a row written since the
    /// SEARCH is spared by the delete itself.
    fn prune_in(&self, live: &[u32], searched_at: u64, (page, chunk): (usize, usize), mut between: impl FnMut()) -> Result<usize, String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        let live_set: HashSet<u32> = live.iter().copied().collect();
        let cached = self.held_uids(page, |_| between(), |f| self.require_db(f).map(Some))?.unwrap_or_default();
        let mut gone: Vec<u32> = cached.into_iter().filter(|u| !live_set.contains(u)).collect();
        gone.sort_unstable();
        let searched_at = i64::try_from(searched_at).unwrap_or(i64::MAX);
        let mut pruned = 0;
        for (i, uids) in gone.chunks(chunk).enumerate() {
            if i > 0 {
                between();
            }
            let removed = self.require_db(|conn| mailvault_core::custody::cache::remove_headers_written_by(conn, &self.account, &self.mailbox, uids, searched_at))?;
            // Per chunk: a later chunk that fails must not keep these in Cleanup.
            crate::classification::forget_at(&self.app_dir, &self.account, &self.mailbox, &removed);
            pruned += removed.len();
        }
        Ok(pruned)
    }

    /// UIDVALIDITY changed: the whole generation goes. Only the rows — the
    /// sidecar directory is kept for the Outlook uid ledger that shares it,
    /// which a uid generation change must never take with it.
    fn wipe(&self) -> Result<(), String> {
        let _permit = self.commit()?;
        self.vault_open()?;
        self.require_db(|conn| {
            mailvault_core::custody::cache::clear_headers(conn, Some(&self.account), Some(&self.mailbox))
        })?;
        crate::classification::forget_mailbox(&self.app_dir, &self.account, &self.mailbox);
        Ok(())
    }

    /// The vault-closed / vault-moving barrier the sidecar writes used to take
    /// through `with_mailbox_write_lock`, reporting the same
    /// `E_VAULT_UNAVAILABLE:` text every gated RPC route uses. The custody
    /// connection is closed across a vault switch, so this only has to refuse
    /// the window before that lands.
    fn vault_open(&self) -> Result<(), String> {
        let _gate = self.vault_gate.read().unwrap_or_else(|e| e.into_inner());
        if self.vault_closed.load(std::sync::atomic::Ordering::Acquire) {
            return Err(
                "E_VAULT_UNAVAILABLE: Mail storage folder unavailable: the vault is being moved".to_string(),
            );
        }
        Ok(())
    }
}

/// `CachedMeta` from the stored metadata (`cache::stored_meta`).
fn cached_meta_from_json(meta: &serde_json::Value) -> CachedMeta {
    CachedMeta {
        uid_validity: meta.get("uidValidity").and_then(|v| v.as_u64()).map(|v| v as u32),
        uid_next: meta.get("uidNext").and_then(|v| v.as_u64()).map(|v| v as u32),
        highest_modseq: meta.get("highestModseq").and_then(|v| v.as_u64()),
        total_emails: meta.get("totalEmails").and_then(|v| v.as_u64()).map(|v| v as u32),
        sync_total_emails: meta.get("syncTotalEmails").and_then(|v| v.as_u64()).map(|v| v as u32),
        sync_uid_next: meta.get("syncUidNext").and_then(|v| v.as_u64()).map(|v| v as u32),
        sync_highest_modseq: meta.get("syncHighestModseq").and_then(|v| v.as_u64()),
        last_reconcile: meta.get("lastReconcile").and_then(|v| v.as_u64()),
        app_removed_since_sync: meta
            .get(mailvault_core::custody::cache::APP_REMOVED_SINCE_SYNC)
            .and_then(|v| v.as_u64()),
    }
}

/// Run one cache step on a blocking thread. Never call the `CacheCtx` methods
/// directly from an async fn — that is the bug this exists to prevent.
pub(crate) async fn cache_io<T: Send + 'static>(
    ctx: &CacheCtx,
    f: impl FnOnce(CacheCtx) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let mut ctx = ctx.clone();
    tokio::task::spawn_blocking(move || {
        ctx.owned = Some(ctx.commit()?);
        f(ctx)
    }).await.map_err(|e| format!("cache task failed: {e}"))?
}

/// A strict JMAP cache step owns the account exclusion in its blocking child.
/// An abandoned async waiter cannot release the exclusion before this write.
pub(crate) async fn cache_io_strict<T: Send + 'static>(
    state: &Arc<crate::state::DaemonState>, ctx: &CacheCtx,
    expected_hash: &str,
    f: impl FnOnce(CacheCtx) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let state = Arc::clone(state);
    let mut ctx = ctx.clone();
    let hash = expected_hash.to_owned();
    tokio::task::spawn_blocking(move || {
        let original = ctx.stamp.as_ref().map_err(|_| "errors.keychainBusy".to_owned())?;
        let _lease = crate::sync_observation::source_lease_waiting(&state, original, &hash)?;
        ctx.owned = Some(ctx.commit()?);
        f(ctx)
    }).await.map_err(|e| format!("cache task failed: {e}"))?
}

// ── Tauri-compatible cache format ────────────────────────────────────────────
// Matches the sidecar format used by the app's cache commands
// (`mailvault_core::header_cache`) so the app reads daemon-written cache
// natively.

/// Sync metadata read back from the sidecar cache's _meta.json.
struct CachedMeta {
    uid_validity: Option<u32>,
    uid_next: Option<u32>,
    highest_modseq: Option<u64>,
    total_emails: Option<u32>,
    /// The server's EXISTS as the DAEMON last accounted for it. `totalEmails`
    /// is written by the app too — a fresh server count landing there while a
    /// deleted message still sits in the cache makes the expunge gate's
    /// arithmetic come out even, and the expunge goes unnoticed until the 6h
    /// timer. The gate needs a number only its own bookkeeping moves.
    sync_total_emails: Option<u32>,
    /// Likewise for the delta's other two inputs. The app writes `uidNext` and
    /// `highestModseq` from its own STATUS as well, so the daemon reading them
    /// would skip the arrivals — and the flag changes — the app had already
    /// moved the marker past. Unlike `syncTotalEmails` these are never withheld:
    /// a failed arrival or flag fetch aborts the whole sync before `write_meta`
    /// runs, so there is no window where the marker moves past unread work.
    sync_uid_next: Option<u32>,
    sync_highest_modseq: Option<u64>,
    /// Epoch ms of the last UID SEARCH ALL reconcile. None = never reconciled,
    /// or the generation was dropped on a UIDVALIDITY change.
    last_reconcile: Option<u64>,
    /// Rows the app took off since this daemon's last count
    /// (`APP_REMOVED_SINCE_SYNC`). Read only to notice a removal the server
    /// count did not follow — see the hole heal in `sync_mailbox`.
    app_removed_since_sync: Option<u64>,
}

/// What one delta sync changed.
struct SyncDelta {
    new_emails: usize,
    /// See `SyncResult::arrivals` — the announceable subset of `new_emails`.
    arrivals: usize,
    updated_flags: usize,
    total_emails: u32,
    /// A command failed mid-sync without aborting it (the reconcile SEARCH is
    /// best-effort). The session may hold unread bytes, so it must be dropped
    /// rather than pooled.
    session_dirty: bool,
    arrival_uids: Vec<u32>,
    announced: bool,
}

/// Header rows a prune deletes per hold of the custody lock.
const PRUNE_CHUNK: usize = 500;

/// A UIDNEXT jump larger than this is cheaper to resolve with a page fetch
/// than with a sparse UID range fetch.
const MAX_DELTA_UID_GAP: u32 = 500;

/// Upper bound on how long an expunge missed by the count gate can survive.
const RECONCILE_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000; // 6h

/// How far back from UIDNEXT to re-read flags on servers without CONDSTORE.
/// Covers the window a user actually looks at without scanning the whole mailbox.
const FLAG_REFRESH_WINDOW: u32 = 1000;

/// UIDs per backfill fetch. Sidecars are written after each chunk so the app's
/// cache-drain can consume them while the rest is still downloading.
const BACKFILL_CHUNK: usize = 1000;
use mailvault_core::custody::cache::UNFETCHABLE_RETRY_MS;

/// Most rows one sync puts back into holes in the header cache (see
/// `heal_holes`), newest first; the rest wait for the next listing. One
/// `fetch_headers_by_uids` chunk.
const HEAL_MAX_PER_SYNC: usize = 200;

use crate::job_support::now_ms;

/// Finished tickets kept around so a late `sync.wait` still finds its result.
const MAX_LIVE_TICKETS: usize = 64;

/// The server the network gate learns from an account (`register_host`): a
/// JMAP account's session host on its https port (443 unless the URL names
/// one), else `imapHost` on the IMAP port. Never `imapHost:993` for JMAP.
fn gate_target(config: &ImapConfig) -> (String, u16) {
    if config.uses_jmap() {
        let session = config.jmap_session_url.as_deref().and_then(|u| url::Url::parse(u.trim()).ok());
        if let Some(url) = session.as_ref().filter(|u| u.host_str().is_some()) {
            let host = url.host_str().unwrap_or_default().to_string();
            return (host, url.port_or_known_default().unwrap_or(443));
        }
        return (config.host.clone(), 443);
    }
    (config.host.clone(), config.effective_port())
}
#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::transfer_limits::MB;
    use std::fs;

    #[test]
    fn test_sync_result_serialization() {
        let result = SyncResult {
            account_id: "acc1".into(),
            mailbox: "INBOX".into(),
            new_emails: 5,
            arrivals: 5,
            updated_flags: 2,
            total_emails: 100,
            success: true,
            error: None,
            offline: false,
            error_code: None,
            arrival_uids: vec![1],
            announced: false,
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"new_emails\":5"));
        assert!(json.contains("\"success\":true"));
        assert!(json.contains("\"errorCode\":null"));
    }

    /// The name the app reads (`syncResult.errorCode` in activateAccount.js).
    #[test]
    fn a_failed_sync_serializes_its_error_code_for_the_app() {
        let result = SyncResult {
            account_id: "acc1".into(),
            mailbox: "INBOX".into(),
            new_emails: 0, arrivals: 0, updated_flags: 0, total_emails: 0,
            success: false,
            error: Some("TCP connect to imap.example.test:993 failed: operation timed out".into()),
            offline: false,
            error_code: Some("blocked_or_timeout"),
            arrival_uids: Vec::new(),
            announced: false,
        };
        let json: serde_json::Value = serde_json::to_value(&result).unwrap();
        assert_eq!(json["errorCode"], "blocked_or_timeout");
        assert_eq!(json["error"], "TCP connect to imap.example.test:993 failed: operation timed out", "the text stays");
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mv_sync_test_{}_{}", name, uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A `CacheCtx` over a real custody store in `dir`, the way
    /// `SyncEngine::cache_ctx` builds one.
    fn ctx(dir: &Path, closed: bool) -> CacheCtx {
        let conn = mailvault_core::custody::db::open(dir).unwrap();
        let lifecycle = crate::account_lifecycle::AccountLifecycle::default();
        lifecycle.seed(&mailvault_core::accounts_doc::Listing { accounts: vec![serde_json::json!({"id":"acc1"})], version: 0, recovered: None });
        CacheCtx {
            stamp: lifecycle.capture("acc1"),
            owned: None,
            lifecycle: lifecycle.clone(),
            vault_closed: Arc::new(AtomicBool::new(closed)),
            vault_gate: Arc::new(std::sync::RwLock::new(())),
            account: "acc1".into(),
            mailbox: "INBOX".into(),
            contacts: ContactsState::new(dir.to_path_buf(), lifecycle),
            db: Some(Arc::new(std::sync::Mutex::new(Some(conn)))),
            app_dir: dir.to_path_buf(),
            source_identity: None,
            strict_origin: false,
            expected_owner: None,
        }
    }

    /// A header reaches the contacts index once, the first time it is
    /// cached: a delta fetch from the daemon's UIDNEXT can hand back uids the
    /// app already cached (and fed to the index through `save_email_cache`).
    #[test]
    fn a_header_already_cached_is_not_counted_again() {
        let dir = scratch_dir("contacts-once");
        let c = ctx(&dir, false);
        c.write_headers(&[test_header(1)]).unwrap();
        c.write_headers(&[test_header(1), test_header(2)]).unwrap();
        let snap = c.contacts.get_snapshot(&["acc1".to_string()]);
        let a = snap["acc1"].iter().find(|e| e.address == "a@b.test").unwrap();
        assert_eq!(a.count, 2, "uid 1 and uid 2, each once");
    }

    /// H3b round 3: the app's own removals never move the expunge gate's
    /// baseline. A move made offline is journaled and pruned from the list at
    /// once, but the server still holds it until the replay; if another client
    /// expunges as many messages meanwhile, EXISTS drops while the list's
    /// arithmetic would have balanced had the baseline followed the app. The
    /// app's tally is kept apart, and the daemon's next count resets it.
    #[test]
    fn app_removals_leave_the_expunge_gate_baseline_and_a_sync_resets_their_tally() {
        let dir = scratch_dir("app-removed");
        let c = ctx(&dir, false);
        c.write_meta(5, Some(7), Some(6), None, None, Some(5)).unwrap();
        c.write_headers(&[test_header(1), test_header(2), test_header(3), test_header(4), test_header(5)]).unwrap();
        let app_removed = || -> Option<u64> {
            c.with_db(|conn| mailvault_core::custody::cache::load_meta(conn, "acc1", "INBOX"))
                .unwrap()
                .flatten()
                .and_then(|m| serde_json::from_str::<serde_json::Value>(&m).ok()?.get("appRemovedSinceSync")?.as_u64())
        };

        // The offline move of 1 and 2: pruned from the list, still on the server.
        c.with_db(|conn| mailvault_core::custody::cache::save_headers(conn, "acc1", "INBOX", r#"{"removedUids":[1,2]}"#))
            .unwrap();
        let (meta, rows) = c.meta_and_count();
        let meta = meta.unwrap();
        assert_eq!(meta.sync_total_emails, Some(5), "the gate's baseline is the daemon's alone");
        assert_eq!(rows, 3);
        assert_eq!(app_removed(), Some(2));
        // Another client expunges two others before the replay: EXISTS is 3.
        let (server_total, new_headers) = (3u32, 0u32);
        let expected_total = meta.sync_total_emails.or(meta.total_emails).unwrap() + new_headers;
        assert!(server_total != expected_total || rows as u32 > server_total, "the expunge gate still fires");

        c.write_meta(3, Some(7), Some(6), None, None, Some(3)).unwrap();
        assert_eq!(app_removed(), Some(0), "the daemon's fresh count restarts the app's tally");
        c.write_meta(3, Some(7), Some(6), None, None, None).unwrap();
        assert_eq!(c.meta_and_count().0.unwrap().sync_total_emails, Some(3), "a withheld count keeps the baseline");
    }

    #[test]
    fn test_delta_cache_helpers() {
        let dir = scratch_dir("delta");
        let c = ctx(&dir, false);

        // Meta round-trips, including highestModseq (the daemon used to drop it,
        // which silently disabled the app's CONDSTORE fast path).
        c.write_meta(42, Some(7), Some(101), Some(999), None, Some(42)).unwrap();
        let (meta, count) = c.meta_and_count();
        let meta = meta.unwrap();
        assert_eq!(meta.total_emails, Some(42));
        assert_eq!(meta.uid_validity, Some(7));
        assert_eq!(meta.uid_next, Some(101));
        assert_eq!(meta.highest_modseq, Some(999));
        // Never reconciled → the timed reconcile must fire on the next delta.
        assert_eq!(meta.last_reconcile, None);
        assert_eq!(count, 0);

        c.write_meta(42, Some(7), Some(101), Some(999), Some(1_700_000_000_000), Some(42)).unwrap();
        assert_eq!(c.meta_and_count().0.unwrap().last_reconcile, Some(1_700_000_000_000));

        // Two headers, one seen and one unseen.
        c.write_headers(&[test_header(10), test_header(11)]).unwrap();
        assert_eq!(c.sidecar_count(), 2);
        assert_eq!(c.meta_and_count().1, 2, "the counter must not see the meta row as a message");

        // Flag patch: uid 11 changes, uid 10 is already correct, uid 99 has no row.
        c.patch_flags(&[(10, vec![])]).unwrap();
        let patched = c
            .patch_flags(&[
                (10, vec![]),
                (11, vec!["\\Seen".to_string(), "\\Flagged".to_string()]),
                (99, vec!["\\Seen".to_string()]),
            ])
            .unwrap();
        assert_eq!(patched, 1);
        let uid11 = c
            .with_db(|conn| mailvault_core::custody::cache::load_by_uids(conn, "acc1", "INBOX", &[11]))
            .unwrap()
            .unwrap();
        assert_eq!(uid11[0]["flags"], serde_json::json!(["\\Seen", "\\Flagged"]));
        assert_eq!(uid11[0]["subject"], "s", "patch must not clobber other fields");

        // Backfill diff: the cache knows which UIDs it holds. A mailbox whose
        // cached count trails the server's EXISTS is exactly the case the
        // delta gate cannot see.
        let have = c.cached_uids();
        assert_eq!(have.len(), 2);
        assert!(have.contains(&10) && have.contains(&11));
        let missing: Vec<u32> = [9u32, 10, 11, 12].into_iter().filter(|u| !have.contains(u)).collect();
        assert_eq!(missing, vec![9, 12]);

        // Prune: uid 11 was expunged server-side, the metadata must survive.
        assert_eq!(c.prune(&[10], now_ms()).unwrap(), 1);
        assert_eq!(c.cached_uids().into_iter().collect::<Vec<_>>(), vec![10]);
        assert_eq!(c.meta_and_count().0.unwrap().total_emails, Some(42));

        // UIDVALIDITY changed: the rows go, the metadata row stays.
        c.wipe().unwrap();
        assert_eq!(c.sidecar_count(), 0);

        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_prune_deletes_a_chunk_per_hold() {
        let dir = scratch_dir("prune-chunks");
        let c = ctx(&dir, false);
        c.write_headers(&[test_header(1), test_header(2), test_header(3), test_header(4), test_header(5)]).unwrap();
        let mut gaps = 0;
        let db = Arc::clone(c.db.as_ref().unwrap());
        assert_eq!(c.prune_in(&[2], now_ms(), (2, 2), || {
            gaps += 1;
            assert!(db.try_lock().is_ok(), "the lock is held across pages and chunks");
        }).unwrap(), 4);
        assert_eq!(gaps, 3, "five uids read by pages of two, four deleted by chunks of two");
        assert_eq!(c.cached_uids().into_iter().collect::<Vec<_>>(), vec![2]);
        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A walk's end reads the folder a page per hold and deletes a chunk per
    /// hold, checking the owner in each: one hold for a big folder's every
    /// uid kept every custody reader waiting.
    #[test]
    fn a_walk_end_reads_and_prunes_a_unit_per_hold() {
        let dir = scratch_dir("walk-end-pages");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let engine = engine_for(&dir);
        let config = account_for(&server).imap_config;
        let io = engine.cache_ctx("acc1", "INBOX").for_source(&config, Some(1));
        let seed = io.native_seed(&config).unwrap();
        io.write_bound_headers(&(1..=5).map(test_header).collect::<Vec<_>>(), &seed, Some(1)).unwrap();
        std::thread::sleep(Duration::from_millis(3));
        let prune = WalkPrune { baseline: (1..=5).collect(), protect: HashSet::from([5]), asked_at: now_ms() as i64 };
        let db = Arc::clone(io.db.as_ref().unwrap());
        let mut gaps = 0;
        let mut gone = io.finish_native_walk_in(&seed, &HashSet::from([2]), &HashSet::new(), Some(&prune), (2, 2), |_| {
            gaps += 1;
            assert!(db.try_lock().is_ok(), "the lock is held across pages and chunks");
        }).unwrap();
        gone.sort_unstable();
        assert_eq!(gone, vec![1, 3, 4]);
        assert_eq!(gaps, 3, "five uids read by pages of two, three deleted by chunks of two");
        let mut left: Vec<u32> = io.cached_uids().into_iter().collect();
        left.sort_unstable();
        assert_eq!(left, vec![2, 5]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Between two holds of a walk's end, another owner's write (or a newer
    /// row) must not be taken: what it removes stays a subset of what one
    /// hold removed.
    #[test]
    fn a_walk_end_takes_no_row_written_since_and_stops_on_a_new_owner() {
        let dir = scratch_dir("walk-end-race");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let engine = engine_for(&dir);
        let config = account_for(&server).imap_config;
        let io = engine.cache_ctx("acc1", "INBOX").for_source(&config, Some(1));
        let seed = io.native_seed(&config).unwrap();
        io.write_bound_headers(&(1..=5).map(test_header).collect::<Vec<_>>(), &seed, Some(1)).unwrap();
        std::thread::sleep(Duration::from_millis(3));
        let prune = WalkPrune { baseline: (1..=5).collect(), protect: HashSet::new(), asked_at: now_ms() as i64 };
        let mut wrote = false;
        let gone = io.finish_native_walk_in(&seed, &HashSet::from([2]), &HashSet::new(), Some(&prune), (2, 10), |_| {
            if !std::mem::replace(&mut wrote, true) {
                std::thread::sleep(Duration::from_millis(3));
                io.write_bound_headers(&[test_header(4)], &seed, Some(1)).unwrap();
            }
        }).unwrap();
        assert_eq!(gone.iter().copied().collect::<HashSet<_>>(), HashSet::from([1, 3, 5]), "4 was written after the baseline");

        io.write_bound_headers(&[test_header(1), test_header(3)], &seed, Some(1)).unwrap();
        std::thread::sleep(Duration::from_millis(3));
        let prune = WalkPrune { baseline: HashSet::from([1, 3]), protect: HashSet::new(), asked_at: now_ms() as i64 };
        let mut other = config.clone();
        other.port = Some(server.port() + 1);
        let mut moved = false;
        let refused = io.finish_native_walk_in(&seed, &HashSet::from([2]), &HashSet::new(), Some(&prune), (2, 10), |_| {
            if !std::mem::replace(&mut moved, true) {
                let plain = engine.cache_ctx("acc1", "INBOX");
                let next = plain.native_seed(&other).unwrap();
                plain.write_bound_headers(&[test_header(9)], &next, Some(1)).unwrap();
            }
        });
        assert_eq!(refused.unwrap_err(), "errors.bulkIdentityChanged");
        let left = engine.cache_ctx("acc1", "INBOX").cached_uids();
        assert_eq!(left, HashSet::from([9]), "the new owner's folder is left as it wrote it");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_listed_coverage_read_takes_a_page_per_hold() {
        let dir = scratch_dir("listed-pages");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let engine = engine_for(&dir);
        let io = engine.cache_ctx("acc1", "INBOX");
        let config = account_for(&server).imap_config;
        let seed = io.native_seed(&config).unwrap();
        io.write_bound_headers(&(1..=5).map(test_header).collect::<Vec<_>>(), &seed, Some(1)).unwrap();
        let listed = imap::NativeHeaderIdentity::new(&config, "acc1", "INBOX", Some(1));
        let db = Arc::clone(io.db.as_ref().unwrap());
        let mut gaps = 0;
        let have = io.listed_cache_uids_in(&seed, &listed, true, 2, |_| {
            gaps += 1;
            assert!(db.try_lock().is_ok());
        }).unwrap();
        assert_eq!(have, (1..=5).collect());
        assert_eq!(gaps, 2, "five uids by pages of two");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The prune's read is not a snapshot: a row written since the SEARCH
    /// was asked stays, wherever its uid falls.
    #[test]
    fn a_row_written_while_a_prune_reads_stays() {
        let dir = scratch_dir("prune-mid-read");
        let c = ctx(&dir, false);
        c.write_headers(&[test_header(1), test_header(2), test_header(3), test_header(5)]).unwrap();
        let searched_at = now_ms();
        let mut wrote = false;
        let pruned = c.prune_in(&[2], searched_at, (2, 10), || {
            if !std::mem::replace(&mut wrote, true) {
                std::thread::sleep(std::time::Duration::from_millis(3));
                c.write_headers(&[test_header(4), test_header(9)]).unwrap();
            }
        }).unwrap();
        assert!(wrote, "the read took more than one page");
        assert_eq!(pruned, 3, "1, 3 and 5: cached before the SEARCH and not listed");
        let mut left: Vec<u32> = c.cached_uids().into_iter().collect();
        left.sort_unstable();
        assert_eq!(left, vec![2, 4, 9]);
        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A row cached before the SEARCH that the SEARCH does not list goes,
    /// whatever its uid: not only the server writes this cache.
    #[test]
    fn a_prune_drops_an_unlisted_row_cached_before_the_search_whatever_its_uid() {
        let dir = scratch_dir("prune-above-uidnext");
        let c = ctx(&dir, false);
        c.write_headers(&[test_header(1), test_header(2), test_header(9)]).unwrap();
        assert_eq!(c.prune(&[1, 2], now_ms()).unwrap(), 1);
        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A row of the import uid range is never on the server: a reconcile drops
    /// it, as it did before the read was bounded by UIDNEXT.
    #[test]
    fn a_prune_still_drops_an_unlisted_row_of_the_import_range() {
        let dir = scratch_dir("prune-import-range");
        let c = ctx(&dir, false);
        let imported = mailvault_core::message_store::import_uid_floor() + 1;
        c.write_headers(&[test_header(1), test_header(2), test_header(imported)]).unwrap();
        assert_eq!(c.prune(&[1, 2], now_ms()).unwrap(), 1);
        let mut left: Vec<u32> = c.cached_uids().into_iter().collect();
        left.sort_unstable();
        assert_eq!(left, vec![1, 2]);
        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// What a sync learns the server lost (another client deleted or moved
    /// it, or the folder got a new UIDVALIDITY) leaves Email Cleanup too.
    #[test]
    fn a_sync_that_drops_cached_uids_forgets_their_classifications() {
        let dir = scratch_dir("forget-classified");
        let c = ctx(&dir, false);
        c.write_headers(&[test_header(1), test_header(2), test_header(3)]).unwrap();
        crate::classification::seed_for_test(
            &dir,
            "acc1",
            &[("<1>", "INBOX", 1), ("<2>", "INBOX", 2), ("<3>", "INBOX", 3), ("<9>", "INBOX", 9), ("<x1>", "Sent", 1)],
        );
        let keys = || crate::classification::keys_for_test(&dir, "acc1");

        c.remove(&[1]).unwrap();
        assert_eq!(keys(), vec!["<2>", "<3>", "<9>", "<x1>"], "an expunge forgets that uid");
        c.prune(&[3], now_ms()).unwrap();
        assert_eq!(keys(), vec!["<3>", "<9>", "<x1>"], "a reconcile forgets what the server no longer lists");
        c.wipe().unwrap();
        assert_eq!(keys(), vec!["<x1>"], "a new UIDVALIDITY forgets the whole folder, not another");

        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Task 2.7 (2.5 review I4): a sync write attempted while the vault is
    /// closed for a move is refused with the same `E_VAULT_UNAVAILABLE:` text
    /// every gated RPC route uses, and nothing is stored.
    #[test]
    fn a_sync_write_while_the_vault_is_closed_for_a_move_is_refused() {
        let dir = scratch_dir("closed_for_move");
        let c = ctx(&dir, true);

        for err in [
            c.write_meta(1, None, None, None, None, Some(1)).unwrap_err(),
            c.write_headers(&[test_header(1)]).unwrap_err(),
            c.patch_flags(&[(1, vec!["\\Seen".to_string()])]).unwrap_err(),
            c.prune(&[], now_ms()).unwrap_err(),
            c.wipe().unwrap_err(),
        ] {
            assert!(err.starts_with("E_VAULT_UNAVAILABLE:"), "{err}");
        }
        assert_eq!(c.sidecar_count(), 0);
        assert!(c.meta_and_count().0.is_none());

        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    /// With no custody store attached there is nowhere to cache into: the old
    /// sidecar files were a second place to land, and silently writing to
    /// neither would leave the mailbox looking uncached forever.
    #[test]
    fn a_cache_write_with_no_store_attached_fails_rather_than_dropping_the_headers() {
        let dir = scratch_dir("no_store");
        let mut c = ctx(&dir, false);
        c.db = None;
        let err = c.write_headers(&[test_header(1)]).unwrap_err();
        assert!(err.contains("custody store is not open"), "{err}");
        drop(c);
        let _ = fs::remove_dir_all(&dir);
    }

    fn test_header(uid: u32) -> ImapEmailHeader {
        ImapEmailHeader {
            jmap_id: None,
            uid,
            seq: uid,
            display_index: None,
            message_id: Some(format!("<{}@test>", uid)),
            in_reply_to: None,
            references: None,
            subject: "s".into(),
            from: imap::EmailAddress { name: None, address: "a@b.test".into() },
            to: vec![],
            cc: vec![],
            bcc: vec![],
            message_date: None,
            received_at: None,
            sent_at: None,
            date: None,
            internal_date: None,
            flags: vec![],
            size: None,
            has_attachments: false,
            source: None,
            reply_to: None,
            return_path: None,
            authentication_results: None,
            dkim_signature: None,
            list_unsubscribe: None,
            list_unsubscribe_post: None,
            list_id: None,
            precedence: None,
            auto_reply: None,
            snippet: None,
        }
    }

    /// Task 2.3 review I1: the cold path's wipe used to `remove_dir_all` the
    /// sidecar directory with no lock at all, so a concurrent backfill
    /// chunk-write to the SAME mailbox could fail with ENOENT mid-write, or
    /// the wipe could hit ENOTEMPTY and silently leave stale sidecars — the
    /// exact ghosts it exists to prevent. Both halves are one store now, but
    /// the property is unchanged and worth pinning: every write must succeed
    /// while a wipe runs against the same mailbox, and the store must be
    /// usable afterwards.
    #[test]
    fn a_cold_wipe_never_races_a_concurrent_mailbox_write() {
        let root = scratch_dir("cold_wipe_race");
        let c = ctx(&root, false);
        for round in 0..20u32 {
            c.write_headers(&[test_header(round)]).unwrap();

            let barrier = Arc::new(std::sync::Barrier::new(2));
            let (c1, b1) = (c.clone(), barrier.clone());
            let writer = std::thread::spawn(move || {
                b1.wait();
                for i in 0..20u32 {
                    c1.write_headers(&[test_header(1000 + round * 100 + i)]).unwrap();
                }
            });
            let (c2, b2) = (c.clone(), barrier.clone());
            let remover = std::thread::spawn(move || {
                b2.wait();
                c2.wipe().unwrap();
            });
            writer.join().unwrap();
            remover.join().unwrap();
        }
        // Still readable: no poisoned lock, no half-applied transaction.
        c.sidecar_count();
        drop(c);
        let _ = fs::remove_dir_all(&root);
    }

    /// A backfill that gave up must NOT keep reporting as in-flight: the app
    /// pauses its own pagination while `backfilling` is true, so a stuck key
    /// leaves the mailbox spinning forever with nothing fetching it.
    #[tokio::test]
    async fn test_gave_up_backfill_does_not_report_as_in_flight() {
        let dir = scratch_dir("backfill_flag");
        let engine = engine_for(&dir);
        let key = format!("acc1\u{1}INBOX");

        assert!(!engine.is_backfilling("acc1").await);

        engine.backfill_gave_up.lock().await.insert(key.clone(), BackfillCompletion { requested_origin: "fixture".into(), cache_owner: None });
        assert!(!engine.is_backfilling("acc1").await, "gave-up key must not read as in-flight");

        engine.backfilling.lock().await.insert(key);
        assert!(engine.is_backfilling("acc1").await, "in-flight key must read as in-flight");

        let _ = fs::remove_dir_all(&dir);
    }

    /// A `sync.now { complete: true }` fill reads as in-flight from `begin_fill`
    /// until its guard drops, for the whole account, without touching the
    /// backfill's own claim; a second request does not own the walk.
    #[tokio::test]
    async fn a_fill_guard_raises_the_flag_until_dropped_and_only_the_first_owns_the_walk() {
        let dir = scratch_dir("fill_flag");
        let engine = engine_for(&dir);
        assert!(!engine.is_backfilling("acc1").await);
        let first = engine.begin_fill("acc1", "Sent");
        assert!(engine.is_backfilling("acc1").await, "up before any work ran");
        assert!(!engine.is_backfilling("acc2").await, "another account is unaffected");
        assert!(engine.backfilling.lock().await.is_empty(), "the backfill's own claim stays free");
        let second = engine.begin_fill("acc1", "Sent");
        assert!(first.owner() && !second.owner());
        drop(first);
        assert!(engine.is_backfilling("acc1").await, "the second request still holds it");
        drop(second);
        assert!(!engine.is_backfilling("acc1").await, "every exit clears it");
        assert!(engine.begin_fill("acc1", "Sent").owner(), "a finished fill leaves the folder free");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The daily download limit governs background downloads (backup, Hoarder,
    /// download-ahead), never the regular mail sync: a spent limit must leave
    /// new mail arriving. (Until 2026-09-29 it paused the sync itself, so a
    /// user who set 2,000 MB to protect everyday mail lost exactly that.)
    #[tokio::test]
    async fn a_spent_daily_limit_does_not_stop_the_regular_sync() {
        let dir = scratch_dir("transfer_cap");
        let engine = engine_for(&dir);
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        let account = account_for(&server);

        // 200 MB down already spent today, against a 100 MB limit that is ON.
        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        mailvault_core::app_db::with(&dir, |c| {
            mailvault_core::app_db::stats::add(c, "acc1", &today, "daemon", 200 * MB, 0)
        })
        .unwrap();
        fs::write(
            dir.join("frontend-settings.json"),
            serde_json::json!({
                "mailvault-settings": { "state": { "transferLimits": { "acc1": {
                    "capEnabled": true,
                    "dailyDownLimitBytes": 100 * MB,
                }}}}
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            mailvault_core::transfer_limits::background_allowance(&dir, "acc1", "imap.example.com"),
            Some(0),
            "the fixture must really be over the limit, or this proves nothing"
        );

        let result = engine.sync_account(&account, "INBOX").await;
        assert!(result.success, "sync stopped at the limit: {:?}", result.error);
        assert_eq!(cached_count(&engine, "INBOX"), 10, "the mail arrived past the limit");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sync_state_serialization() {
        let state = SyncState {
            account_id: "acc1".into(),
            status: SyncStatus::Syncing,
            last_sync: Some(1234567890),
            last_error: None,
            new_emails: 0,
            total_emails: 0,
        };
        let json = serde_json::to_string(&state).unwrap();
        assert!(json.contains("\"Syncing\""));
    }

    // ── End-to-end sync against a mock IMAP server ──────────────────────────
    //
    // These drive the real sync engine against a scriptable server and assert on
    // what lands on disk. The failures they cover are the ones users actually
    // saw: a poisoned session pruning 505 cached headers, and a cold mailbox
    // re-paging from zero on every launch.

    use mock_imap::state::{synthetic_mailbox, Mailbox};
    use mock_imap::{Action, MockImap, Scenario, Trigger};
    use std::time::Duration;

    /// Mock connectivity object: a gate whose probe answers what the test says.
    fn gate(online: bool) -> Arc<NetGate> {
        NetGate::with_probe(Arc::new(move || Box::pin(async move { online })))
    }

    /// Every cache step a sync takes goes through `cache_io`, which runs it on
    /// a blocking thread. `#[tokio::test]` is `current_thread`, so if the step
    /// ran inline the runtime would be parked with it and a 20ms timer could
    /// not fire until the step was released. The release comes from an OS
    /// thread on purpose: a regression then fails on the timing assertion
    /// instead of deadlocking the whole suite.
    #[tokio::test]
    async fn a_cache_step_never_parks_the_runtime_that_asked_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let engine = engine_for(dir.path());
        let ctx = engine.cache_ctx("acc1", "INBOX");
        let (release, wait) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            let _ = release.send(());
        });

        let step = tokio::spawn(async move {
            cache_io(&ctx, move |io| {
                wait.recv().ok(); // parks whichever thread runs this
                Ok(io.sidecar_count())
            })
            .await
        });

        let start = std::time::Instant::now();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let timer = start.elapsed();

        assert_eq!(step.await.unwrap().unwrap(), 0);
        assert!(
            timer < std::time::Duration::from_millis(300),
            "the cache step parked the caller's runtime: a 20ms timer took {timer:?}"
        );
    }

    fn engine_for(dir: &Path) -> SyncEngine {
        engine_with_net(dir, gate(true))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_actual_cachectx_rejects_retired_empty_owner_and_new_mailbox() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::state::DaemonState::for_test(dir.path().join("vault"), dir.path().to_path_buf(), true);
        fs::write(dir.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path())).unwrap(),
        );
        let ctx = state.sync_engine.cache_ctx("a", "new-folder");
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let old = tokio::task::spawn_blocking(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            ctx.write_meta(1, None, None, None, None, None)
        });
        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).expect("real CacheCtx child entered");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
        release_tx.send(()).unwrap();
        let result = old.await.unwrap();
        let a_meta = crate::custody::with_conn(&state, |conn| mailvault_core::custody::cache::load_meta(conn, "a", "new-folder")).unwrap();
        let b_result = state.sync_engine.cache_ctx("b", "INBOX").write_meta(1, None, None, None, None, None);
        let b_meta = crate::custody::with_conn(&state, |conn| mailvault_core::custody::cache::load_meta(conn, "b", "INBOX")).unwrap();
        assert!(a_meta.is_none(), "retired A CacheCtx recreated metadata-only new mailbox; result={result:?}, B={b_result:?}");
        assert!(result.is_err(), "retired CacheCtx must report lifecycle refusal");
        assert!(b_result.is_ok() && b_meta.is_some(), "independent B CacheCtx writes");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_admitted_sql_contact_child_survives_waiter_loss() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::state::DaemonState::for_test(dir.path().join("vault"), dir.path().to_path_buf(), true);
        fs::write(dir.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path())).unwrap());
        let ctx = state.sync_engine.cache_ctx("a", "INBOX");
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let waiter = tokio::spawn(async move {
            cache_io(&ctx, move |io| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                let mut header = test_header(7);
                header.from.address = "owner@example.com".into();
                let result = io.write_headers(&[header]);
                done_tx.send(result.clone()).unwrap();
                result
            }).await
        });
        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).expect("admitted real child entered");
        waiter.abort();
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() },
        );
        let claim = state.account_lifecycle.try_close(lease, "a").unwrap();
        assert_eq!(claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_millis(100)).await.err(), Some(crate::account_lifecycle::LifecycleError::Busy), "dropped waiter cannot release child's permit");
        let b = state.sync_engine.cache_ctx("b", "INBOX").write_meta(1, None, None, None, None, None);
        assert!(b.is_ok(), "B remains independent: {b:?}");
        release_tx.send(()).unwrap();
        assert!(done_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap().is_ok(), "admitted A SQL/contact child finishes while Closing");
        claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        let rows = crate::custody::with_conn(&state, |conn| mailvault_core::custody::cache::load_by_uids(conn, "a", "INBOX", &[7])).unwrap();
        assert!(!rows.is_empty(), "admitted child wrote real SQL");
        assert!(state.contacts.get_snapshot(&["a".into()])["a"].iter().any(|row| row.address == "owner@example.com"), "same permit covers contact observation");
    }

    fn engine_with_net(dir: &Path, net: Arc<NetGate>) -> SyncEngine {
        let lifecycle = crate::account_lifecycle::AccountLifecycle::default();
        lifecycle.seed(&mailvault_core::accounts_doc::Listing { accounts: vec![serde_json::json!({"id":"acc1"})], version: 0, recovered: None });
        let engine = SyncEngine::new(
            Arc::new(imap::ImapPool::new()),
            dir.to_path_buf(),
            dir.to_path_buf(),
            ContactsState::new(dir.to_path_buf(), lifecycle.clone()),
            net,
            Arc::new(AtomicBool::new(false)),
            Arc::new(std::sync::RwLock::new(())),
            lifecycle,
        );
        // The header cache is `custody.db`: without one attached every cache
        // write fails, which is exactly what production does too.
        engine.attach_custody_db(Arc::new(std::sync::Mutex::new(Some(
            mailvault_core::custody::db::open(dir).unwrap(),
        ))));
        engine
    }

    /// Read through the engine's own connection: `custody.db` opens
    /// EXCLUSIVE, so a second opener would only ever fail BUSY.
    fn with_store<T>(
        engine: &SyncEngine,
        f: impl FnOnce(&mailvault_core::custody::Connection) -> T,
    ) -> T {
        let db = engine.custody_db().expect("engine has a store attached");
        let guard = db.lock().unwrap_or_else(|p| p.into_inner());
        f(guard.as_ref().expect("store is open"))
    }

    /// Every uid one mailbox has cached.
    fn cached_uid_set(engine: &SyncEngine, mailbox: &str) -> HashSet<u32> {
        with_store(engine, |c| mailvault_core::custody::cache::uid_set(c, "acc1", mailbox).unwrap())
    }

    /// Drop cached rows, the way an interrupted load leaves a partial cache.
    fn drop_cached(engine: &SyncEngine, mailbox: &str, keep: &[u32]) {
        with_store(engine, |c| {
            mailvault_core::custody::cache::prune_headers(c, "acc1", mailbox, keep).unwrap()
        });
    }

    /// How many headers one mailbox has cached.
    fn cached_count(engine: &SyncEngine, mailbox: &str) -> usize {
        with_store(engine, |c| mailvault_core::custody::cache::count(c, "acc1", mailbox).unwrap())
    }

    /// The sync metadata one mailbox has stored.
    fn cached_meta(engine: &SyncEngine, mailbox: &str) -> CachedMeta {
        with_store(engine, |c| {
            let meta = mailvault_core::custody::cache::stored_meta(c, "acc1", mailbox)
                .unwrap()
                .expect("meta written");
            cached_meta_from_json(&meta)
        })
    }

    fn account_for(server: &MockImap) -> SyncAccount {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        serde_json::from_value(serde_json::json!({
            "id": "acc1",
            "email": "user@example.com",
            "imapConfig": {
                "email": "user@example.com",
                "password": "hunter2",
                "imapHost": server.host(),
                "imapPort": server.port(),
            }
        }))
        .expect("build SyncAccount")
    }

    // ── Connectivity gate ───────────────────────────────────────────────
    // A shut gate must stop the traffic, label the result so the app can say
    // "no internet" instead of "the server refused", and reopen on its own.

    #[tokio::test]
    async fn a_shut_gate_stops_the_sync_before_it_dials() {
        let dir = scratch_dir("net_gate_shut");
        // The server is up and reachable: if the gate leaked, this sync would
        // SUCCEED. Success is the failure mode here.
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let engine = engine_with_net(&dir, gate(false));
        engine.net.note_failure("Network is unreachable").await;

        let result = engine.sync_account(&account_for(&server), "INBOX").await;

        assert!(!result.success);
        assert!(result.offline, "must be labelled offline, not a server error");
        assert_eq!(result.error.as_deref(), Some("No internet connection"));
        assert_eq!(result.error_code, Some("offline"));
        assert_eq!(cached_count(&engine, "INBOX"), 0, "nothing was fetched");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The watchdog's probe dials the user's own servers as well as the
    /// resolvers, so it has to learn them while the gate is shut, which is
    /// exactly when no sync dials anything. Shut gate: no packet is sent.
    #[tokio::test]
    async fn a_sync_teaches_the_gate_its_mail_server_even_while_shut() {
        let dir = scratch_dir("net_gate_learns_host");
        let engine = engine_with_net(&dir, gate(false));
        engine.net.note_failure("Network is unreachable").await;
        let account: SyncAccount = serde_json::from_value(serde_json::json!({
            "id": "acc1",
            "email": "user@example.com",
            "imapConfig": {
                "email": "user@example.com",
                "password": "test-password",
                "imapHost": "imap.example.test",
                "imapPort": 993,
            }
        }))
        .expect("build SyncAccount");

        let result = engine.sync_account(&account, "INBOX").await;

        assert!(result.offline, "the gate stayed shut");
        assert_eq!(engine.net.registered_hosts(), vec![("imap.example.test".to_string(), 993)]);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A sync the network let through but the server's port refused says so,
    /// by code, so the app can name the remedy instead of "Connection problem".
    #[tokio::test]
    async fn a_refused_sync_carries_its_error_code() {
        let dir = scratch_dir("net_gate_error_code");
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let engine = engine_with_net(&dir, gate(true)); // the probe says online
        let account: SyncAccount = serde_json::from_value(serde_json::json!({
            "id": "acc1",
            "email": "user@example.com",
            "imapConfig": {
                "email": "user@example.com",
                "password": "test-password",
                "imapHost": "127.0.0.1",
                "imapPort": port,
            }
        }))
        .expect("build SyncAccount");

        let result = engine.sync_account(&account, "INBOX").await;

        assert!(!result.success);
        assert!(!result.offline, "the probe said online: a closed port is not the internet");
        assert_eq!(result.error_code, Some("refused"), "error was: {:?}", result.error);
        assert!(result.error.is_some(), "the text stays alongside the code");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The control for the test above: same server, same code, open gate.
    #[tokio::test]
    async fn an_open_gate_syncs_the_same_mailbox_normally() {
        let dir = scratch_dir("net_gate_open");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let engine = engine_with_net(&dir, gate(true));

        let result = engine.sync_account(&account_for(&server), "INBOX").await;

        assert!(result.success, "sync failed: {:?}", result.error);
        assert!(!result.offline);
        assert_eq!(cached_count(&engine, "INBOX"), 3);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A sync works on the server's folders only: a vault-only folder beside
    /// them (an MBOX import kept on this computer, which no server lists) is
    /// left with its marker and its mail.
    #[tokio::test]
    async fn a_sync_leaves_a_local_folder_beside_the_server_folders_alone() {
        use mailvault_core::local_folder;
        use mailvault_core::maildir::{IMPORT_UID_BASE, INFO_PREFIX};
        let dir = scratch_dir("local_folder");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let engine = engine_for(&dir);
        let account_dir = mailvault_core::vault_files::account_dir(&dir.join("Maildir"), "acc1");
        let (_, folder) = local_folder::create_import_folder(&account_dir, "2026-09-29", "takeout.mbox", 1).unwrap();
        let cur = account_dir.join(&folder).join("cur");
        fs::create_dir_all(&cur).unwrap();
        let mail = cur.join(format!("{IMPORT_UID_BASE}{INFO_PREFIX}A.eml"));
        fs::write(&mail, b"imported").unwrap();

        let result = engine.sync_account(&account_for(&server), "INBOX").await;

        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(cached_count(&engine, "INBOX"), 2, "the sync ran");
        assert_eq!(fs::read(&mail).unwrap(), b"imported");
        assert_eq!(fs::read_dir(&cur).unwrap().count(), 1);
        assert!(local_folder::read_marker(&account_dir, &folder).unwrap().is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    /// A sync that reaches the server is proof of connectivity — the gate must
    /// take it, so a user who reconnects does not wait out the backoff.
    #[tokio::test]
    async fn a_successful_sync_reopens_a_gate_that_had_shut() {
        let dir = scratch_dir("net_gate_reopen");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        // Probe still says down, so only `note_success` can reopen this.
        let net = gate(false);
        let engine = engine_with_net(&dir, Arc::clone(&net));
        net.note_failure("No route to host").await;
        assert!(!net.is_online());

        // Simulate the app's own reconnect nudge, then sync.
        net.note_success();
        let result = engine.sync_account(&account_for(&server), "INBOX").await;

        assert!(result.success, "sync failed: {:?}", result.error);
        assert!(net.is_online());

        let _ = fs::remove_dir_all(&dir);
    }

    /// A server that answers "no such mailbox" is not a connectivity failure.
    /// Gating on it would strand an online user on one bad folder name.
    #[tokio::test]
    async fn a_server_error_leaves_the_gate_open() {
        let dir = scratch_dir("net_gate_server_error");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let net = gate(false); // probe would say down if anyone asked it
        let engine = engine_with_net(&dir, Arc::clone(&net));

        let result = engine.sync_account(&account_for(&server), "NoSuchFolder").await;

        assert!(!result.success);
        assert!(!result.offline, "a tagged NO is the server answering, not the network");
        assert!(net.is_online(), "the gate must not shut on a server refusal");

        let _ = fs::remove_dir_all(&dir);
    }

    /// A dropped Wi-Fi must not cost the mailbox its backfill for the life of
    /// the process — `backfill_gave_up` is never cleared.
    #[tokio::test]
    async fn an_offline_backfill_is_not_recorded_as_given_up() {
        let dir = scratch_dir("net_gate_backfill");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let net = gate(false);
        let engine = engine_with_net(&dir, Arc::clone(&net));
        net.note_failure("Network is down").await;

        engine.backfill_mailbox(&account_for(&server), "INBOX").await;

        assert!(
            engine.backfill_gave_up.lock().await.is_empty(),
            "a backfill that never dialled has not been proven unfetchable"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Folder-name resolution ──────────────────────────────────────────
    // Callers name folders generically ("Sent"). Gmail serves
    // "[Google Mail]/Sent Mail" and answers [NONEXISTENT] for anything else,
    // which used to fail every Sent sync forever.

    #[tokio::test]
    async fn a_generic_folder_name_syncs_the_folder_the_server_serves() {
        let dir = scratch_dir("sent_alias");
        let mut sent = synthetic_mailbox("[Google Mail]/Sent Mail", 4);
        sent.attrs.push("\\Sent".to_string());
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(sent),
        );
        let engine = engine_for(&dir);

        let result = engine.sync_account(&account_for(&server), "Sent").await;

        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.mailbox, "[Google Mail]/Sent Mail");
        assert_eq!(result.new_emails, 4);
        assert_eq!(
            cached_count(&engine, "[Google Mail]/Sent Mail"),
            4
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_folder_the_server_really_has_is_never_rerouted() {
        let dir = scratch_dir("no_reroute");
        let mut sent = synthetic_mailbox("[Google Mail]/Sent Mail", 4);
        sent.attrs.push("\\Sent".to_string());
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(synthetic_mailbox("Sent", 1))
                .mailbox(sent),
        );
        let engine = engine_for(&dir);

        let result = engine.sync_account(&account_for(&server), "Sent").await;

        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.mailbox, "Sent");
        assert_eq!(result.new_emails, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_folder_with_no_counterpart_keeps_the_servers_own_error() {
        let dir = scratch_dir("no_counterpart");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let engine = engine_for(&dir);

        let result = engine.sync_account(&account_for(&server), "Projects").await;

        assert!(!result.success);
        let err = result.error.unwrap_or_default();
        assert!(err.contains("NONEXISTENT"), "unexpected error: {}", err);

        let _ = fs::remove_dir_all(&dir);
    }

    /// An alias survives for the life of the process. If the folder it points
    /// at goes away, every later sync of the requested name SELECTs the dead
    /// path — so a folder the user later creates by that very name is never
    /// tried again. A failed alias has to forget itself.
    #[tokio::test]
    async fn an_alias_that_stops_working_is_forgotten() {
        let dir = scratch_dir("alias_selfclear");
        let engine = engine_for(&dir);
        let alias_key = "acc1\u{1}Sent".to_string();

        let mut gmail_sent = synthetic_mailbox("[Google Mail]/Sent Mail", 4);
        gmail_sent.attrs.push("\\Sent".to_string());
        let first = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(gmail_sent),
        );
        let result = engine.sync_account(&account_for(&first), "Sent").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.mailbox, "[Google Mail]/Sent Mail");
        assert!(
            engine.mailbox_aliases.lock().await.contains_key(&alias_key),
            "precondition: the alias is remembered"
        );

        // Same account, and now the folder the alias points at is gone.
        let second = &first;
        second.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let result = engine.sync_account(&account_for(&second), "Sent").await;
        assert!(!result.success, "there is no Sent folder to sync");
        assert!(
            !engine.mailbox_aliases.lock().await.contains_key(&alias_key),
            "an alias that no longer resolves must be dropped, not kept forever"
        );

        // The user makes a plain "Sent" — no \Sent attribute, so only the
        // requested name itself can find it.
        let third = &first;
        third.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(synthetic_mailbox("Sent", 2)),
        );
        let result = engine.sync_account(&account_for(&third), "Sent").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.mailbox, "Sent");
        assert_eq!(result.new_emails, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    /// The alias target vanished AND a real folder by the requested name now
    /// exists, both in the same server generation. Forgetting the alias is not
    /// enough: `resolve_mailbox` answers None for an exact match of the
    /// requested name (its "same SELECT, same answer" guard), so without a
    /// retry of the requested name this tick fails and only the next one heals.
    #[tokio::test]
    async fn a_dead_alias_with_a_real_folder_by_the_requested_name_syncs_in_one_tick() {
        let dir = scratch_dir("alias_one_tick");
        let engine = engine_for(&dir);

        let mut gmail_sent = synthetic_mailbox("[Google Mail]/Sent Mail", 4);
        gmail_sent.attrs.push("\\Sent".to_string());
        let first = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(gmail_sent),
        );
        let result = engine.sync_account(&account_for(&first), "Sent").await;
        assert_eq!(result.mailbox, "[Google Mail]/Sent Mail", "precondition: aliased");

        // Provider folder gone, plain "Sent" (no \Sent attribute) in its place.
        let second = &first;
        second.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 2))
                .mailbox(synthetic_mailbox("Sent", 3)),
        );
        let result = engine.sync_account(&account_for(&second), "Sent").await;
        assert!(result.success, "the requested name must be tried in the same tick: {:?}", result.error);
        assert_eq!(result.mailbox, "Sent");
        assert_eq!(result.new_emails, 3);

        let _ = fs::remove_dir_all(&dir);
    }

    fn store_native_test_config(path: &Path, account: &SyncAccount) {
        let config = &account.imap_config;
        let record = serde_json::json!({"email": config.email, "imapHost": config.host, "imapPort": config.port, "password": "fixture"});
        fs::write(path, serde_json::json!({"acc1": record.to_string()}).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", path);
    }

    #[tokio::test]
    async fn reviewed_native_stale_operation_entry_cannot_take_newer_origin() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch_dir("stale_native_entry");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = engine_for(&dir);
        store_native_test_config(&dir.join("config.json"), &account_b);
        let io = engine.cache_ctx("acc1", "INBOX");
        let seed_b = io.native_seed(&account_b.imap_config).unwrap();
        io.write_bound_headers(&[test_header(3)], &seed_b, Some(1)).unwrap();
        let before = with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap());
        let result = engine.sync_account(&account_a, "INBOX").await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert!(!result.success, "a stale captured account must not acquire a newer origin");
        assert_eq!(with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap()), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reviewed_native_current_origin_transition_is_admitted() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch_dir("current_native_transition");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = engine_for(&dir);
        assert!(engine.sync_account(&account_a, "INBOX").await.success);
        store_native_test_config(&dir.join("config.json"), &account_b);
        let result = engine.sync_account(&account_b, "INBOX").await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert!(result.success, "an intended current-config origin change must be admitted: {:?}", result.error);
        assert_eq!(cached_uid_set(&engine, "INBOX"), HashSet::from([1, 2]));
        assert!(engine.cache_ctx("acc1", "INBOX").native_seed(&account_b.imap_config).unwrap().matches(&imap::NativeHeaderIdentity::new(&account_b.imap_config, "acc1", "INBOX", Some(1))));
        let _ = fs::remove_dir_all(&dir);
    }

    /// Test synchronization is per engine and removed from non-test builds.
    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) enum BackfillPausePoint { BeforeListing, AfterChunk, BeforeCompletion }

    pub(super) struct BackfillPause {
        pub(super) point: BackfillPausePoint,
        pub(super) reached: tokio::sync::Notify,
        pub(super) release: tokio::sync::Notify,
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_backfill_pins_origin_between_chunks() {
        let dir = scratch_dir("native_chunk_owner");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", (BACKFILL_CHUNK * 2) as u32)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = Arc::new(engine_for(&dir));
        let pause = Arc::new(BackfillPause { point: BackfillPausePoint::AfterChunk, reached: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() });
        *engine.backfill_pause.lock().unwrap() = Some(pause.clone());
        let running = engine.clone();
        let job = tokio::spawn(async move { running.run_backfill(&account_a, "INBOX").await });
        tokio::time::timeout(Duration::from_secs(10), pause.reached.notified()).await.expect("the actual first chunk must publish");
        assert_eq!(cached_count(&engine, "INBOX"), BACKFILL_CHUNK);
        let io = engine.cache_ctx("acc1", "INBOX");
        let seed_b = io.native_seed(&account_b.imap_config).unwrap();
        io.write_bound_headers(&[test_header(3)], &seed_b, Some(1)).unwrap();
        pause.release.notify_one();
        assert_eq!(job.await.unwrap().unwrap_err(), "errors.bulkIdentityChanged");
        assert_eq!(cached_uid_set(&engine, "INBOX"), HashSet::from([3]), "later A chunks cannot adopt B as a new replacement expectation");
        assert!(io.native_seed(&account_b.imap_config).unwrap().matches(&imap::NativeHeaderIdentity::new(&account_b.imap_config, "acc1", "INBOX", Some(1))));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_backfill_conflict_allows_a_fresh_current_owner() {
        let dir = scratch_dir("native_retry_owner");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)).fault(Trigger::nth("FETCH", 1), Action::Delay(Duration::from_millis(400))));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = Arc::new(engine_for(&dir));
        let running = engine.clone();
        let job = tokio::spawn(async move { running.backfill_mailbox(&account_a, "INBOX").await });
        tokio::time::timeout(Duration::from_secs(5), async {
            while a.count_commands("UID FETCH") == 0 { tokio::time::sleep(Duration::from_millis(1)).await; }
        }).await.expect("the actual A FETCH must be in flight");
        let io = engine.cache_ctx("acc1", "INBOX");
        let seed_b = io.native_seed(&account_b.imap_config).unwrap();
        io.write_bound_headers(&[test_header(3)], &seed_b, Some(1)).unwrap();
        job.await.unwrap();
        let poisoned = engine.backfill_gave_up.lock().await.contains_key("acc1\u{1}INBOX");
        engine.backfill_mailbox(&account_b, "INBOX").await;
        assert!(!poisoned, "an ownership race is not a process-lifetime provider failure");
        assert_eq!(cached_uid_set(&engine, "INBOX"), HashSet::from([1, 2, 3]), "fresh current-owner backfill must still run");
        let _ = fs::remove_dir_all(&dir);
    }

    async fn owner_changes_during_native_listing(empty: bool) {
        let dir = scratch_dir("native_listing_owner");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = Arc::new(engine_for(&dir));
        assert!(engine.sync_account(&account_a, "INBOX").await.success);
        a.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", if empty { 0 } else { 3 })));
        let pinned = engine.cache_ctx("acc1", "INBOX").native_seed(&account_a.imap_config).unwrap();
        let listed = imap::NativeHeaderIdentity::new(&account_a.imap_config, "acc1", "INBOX", Some(1));
        let pause = Arc::new(BackfillPause { point: BackfillPausePoint::BeforeListing, reached: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() });
        *engine.backfill_pause.lock().unwrap() = Some(pause.clone());
        let running = engine.clone();
        let job = tokio::spawn(async move { running.backfill_mailbox(&account_a, "INBOX").await });
        tokio::time::timeout(Duration::from_secs(5), pause.reached.notified()).await.expect("the actual old-owner seed must be pinned before listing");
        app_fetched_headers(&engine, &account_b, "INBOX", &[1, 2, 3], serde_json::json!({"totalEmails": 10, "uidNext": 11})).await;
        let before = with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap());
        pause.release.notify_one();
        job.await.unwrap();
        assert_eq!(engine.cache_ctx("acc1", "INBOX").listed_cache_uids(&pinned, &listed, !empty).unwrap_err(), "errors.bulkIdentityChanged");
        assert!(!engine.is_backfilling("acc1").await, "the refused listing must clear in-flight state");
        assert_eq!(with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap()), before, "old listing cannot change any B row or proof");
        assert!(!engine.backfill_gave_up.lock().await.contains_key("acc1\u{1}INBOX"), "coverage from another owner is not a successful zero-work result");
        engine.backfill_mailbox(&account_b, "INBOX").await;
        assert_eq!(cached_uid_set(&engine, "INBOX"), (1..=10).collect(), "fresh B must fill its remaining native headers");
        assert!(!engine.is_backfilling("acc1").await);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_listing_owner_changes_with_overlapping_coverage() {
        owner_changes_during_native_listing(false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_listing_owner_changes_before_empty_result() {
        owner_changes_during_native_listing(true).await;
    }

    async fn completion_marker_allows_new_owner(same_origin: bool, delayed: bool, failed: bool, unbound: bool) {
        let dir = scratch_dir("native_completion_owner");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        let account_a = account_for(&a);
        let account_b = if same_origin { account_a.clone() } else { account_for(&b) };
        let engine = Arc::new(engine_for(&dir));
        if !unbound { assert!(engine.sync_account(&account_a, "INBOX").await.success); }
        if failed {
            a.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3))
                .fault(Trigger::on("SELECT"), Action::RefuseWith("NO".into(), "fixture refusal".into())));
        }
        let paused = if delayed {
            let pause = Arc::new(BackfillPause { point: BackfillPausePoint::BeforeCompletion, reached: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() });
            *engine.backfill_pause.lock().unwrap() = Some(pause.clone());
            let (running, source) = (engine.clone(), account_a.clone());
            let job = tokio::spawn(async move { running.backfill_mailbox(&source, "INBOX").await });
            tokio::time::timeout(Duration::from_secs(5), pause.reached.notified()).await.expect("A must complete before marker insertion");
            assert!(!engine.is_backfilling("acc1").await);
            Some((pause, job))
        } else {
            engine.backfill_mailbox(&account_a, "INBOX").await;
            assert_eq!(engine.backfill_gave_up.lock().await.len(), 1, "same-owner zero or ordinary failure still suppresses repeated work");
            let before = a.commands();
            engine.backfill_mailbox(&account_a, "INBOX").await;
            let mut refreshed = account_a.clone();
            refreshed.imap_config.password = Some("refreshed secret".into());
            engine.backfill_mailbox(&refreshed, "INBOX").await;
            assert_eq!(a.commands(), before, "same-owner and secret-only retries remain suppressed");
            None
        };
        let validity = if same_origin && !unbound { 2 } else { 1 };
        if same_origin { a.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10).with_uid_validity(validity))); }
        app_fetched_headers(&engine, &account_b, "INBOX", &[1, 2, 3], serde_json::json!({"totalEmails": 10, "uidNext": 11})).await;
        let before = with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap());
        if let Some((pause, job)) = paused {
            pause.release.notify_one();
            job.await.unwrap();
            assert_eq!(with_store(&engine, |c| mailvault_core::custody::cache::load_headers(c, "acc1", "INBOX", None, mailvault_core::custody::cache::HeaderOrder::Arrival).unwrap()), before, "late A completion cannot change B proof or rows");
        }
        engine.backfill_mailbox(&account_b, "INBOX").await;
        assert_eq!(cached_uid_set(&engine, "INBOX"), (1..=10).collect(), "an A marker cannot suppress a new native owner");
        assert!(engine.cache_ctx("acc1", "INBOX").native_seed(&account_b.imap_config).unwrap().matches(&imap::NativeHeaderIdentity::new(&account_b.imap_config, "acc1", "INBOX", Some(validity))));
        assert!(!engine.is_backfilling("acc1").await);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reviewed_native_completion_marker_changes_origin() {
        completion_marker_allows_new_owner(false, false, false, false).await;
    }
    #[tokio::test]
    async fn reviewed_native_completion_marker_changes_generation() {
        completion_marker_allows_new_owner(true, false, false, false).await;
    }
    #[tokio::test]
    async fn reviewed_native_completion_marker_unbound_becomes_bound() {
        completion_marker_allows_new_owner(true, false, true, true).await;
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_completion_marker_delayed_zero() {
        completion_marker_allows_new_owner(false, true, false, false).await;
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_completion_marker_delayed_failure() {
        completion_marker_allows_new_owner(false, true, true, false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reviewed_native_completion_marker_preserves_newer_marker() {
        let dir = scratch_dir("native_completion_newer_marker");
        let a = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let b = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        let (account_a, account_b) = (account_for(&a), account_for(&b));
        let engine = Arc::new(engine_for(&dir));
        assert!(engine.sync_account(&account_a, "INBOX").await.success);
        let pause = Arc::new(BackfillPause { point: BackfillPausePoint::BeforeCompletion, reached: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() });
        *engine.backfill_pause.lock().unwrap() = Some(pause.clone());
        let running = engine.clone();
        let job = tokio::spawn(async move { running.backfill_mailbox(&account_a, "INBOX").await });
        tokio::time::timeout(Duration::from_secs(5), pause.reached.notified()).await.unwrap();
        app_fetched_headers(&engine, &account_b, "INBOX", &[1, 2, 3], serde_json::json!({"totalEmails": 10, "uidNext": 11})).await;
        engine.backfill_mailbox(&account_b, "INBOX").await;
        engine.backfill_mailbox(&account_b, "INBOX").await;
        let key = "acc1\u{1}INBOX";
        let newer = engine.backfill_gave_up.lock().await.get(key).cloned();
        assert!(newer.is_some());
        pause.release.notify_one();
        job.await.unwrap();
        assert!(engine.backfill_gave_up.lock().await.get(key) == newer.as_ref(), "late A cannot overwrite B's completion marker");
        let commands = b.commands();
        engine.backfill_mailbox(&account_b, "INBOX").await;
        assert_eq!(b.commands(), commands, "B's same-owner marker remains useful");
        assert_eq!(cached_uid_set(&engine, "INBOX"), (1..=10).collect());
        let _ = fs::remove_dir_all(&dir);
    }

    async fn generation_changed_native_backfill(keep_partial: bool) {
        let dir = scratch_dir("native_backfill_generation");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));
        let account = account_for(&server);
        let engine = engine_for(&dir);
        assert!(engine.sync_account(&account, "INBOX").await.success);
        if keep_partial { drop_cached(&engine, "INBOX", &(41..=50).collect::<Vec<_>>()); }
        server.mutate(|state| {
            state.mailboxes[0] = synthetic_mailbox("INBOX", 50).with_uid_validity(2);
            state.mailboxes[0].messages[49].raw = b"From: replacement@example.test\r\nSubject: replacement generation\r\n\r\nbody".to_vec();
        });
        engine.backfill_mailbox(&account, "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 50, "every required UID in the actual new generation must be fetched");
        let identity = imap::NativeHeaderIdentity::new(&account.imap_config, "acc1", "INBOX", Some(2));
        assert!(engine.cache_ctx("acc1", "INBOX").native_seed(&account.imap_config).unwrap().matches(&identity), "even entirely reused UIDs must acquire their actual fetched generation");
        let rows = with_store(&engine, |c| mailvault_core::custody::cache::load_by_uids(c, "acc1", "INBOX", &[50]).unwrap());
        assert_eq!(rows[0]["subject"], "replacement generation", "a retained old numeric UID is not a new-generation header");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reviewed_native_backfill_generation_partial_reused_uids() {
        generation_changed_native_backfill(true).await;
    }

    #[tokio::test]
    async fn reviewed_native_backfill_generation_all_reused_uids() {
        generation_changed_native_backfill(false).await;
    }

    #[test]
    fn native_batch_sync_seed_rejects_late_origin_rows_and_mutations() {
        let dir = scratch_dir("native_seed");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
        let engine = engine_for(&dir);
        let account = account_for(&server);
        let io = engine.cache_ctx("acc1", "INBOX");
        let a = io.native_seed(&account.imap_config).unwrap();
        let mut config_b = account.imap_config.clone();
        config_b.port = Some(server.port() + 1);
        let b = io.native_seed(&config_b).unwrap();
        io.write_bound_headers(&[test_header(8)], &b, Some(1)).unwrap();
        assert!(io.write_bound_headers(&[test_header(7)], &a, Some(1)).is_err());
        let old = io.for_source(&account.imap_config, Some(1));
        assert!(old.patch_flags(&[(8, vec!["\\Seen".into()])]).is_err());
        assert!(old.remove(&[8]).is_err());
        assert!(io.cached_uids().contains(&8));
        assert!(!io.cached_uids().contains(&7));
        assert!(io.native_seed(&config_b).unwrap().matches(&imap::NativeHeaderIdentity::new(&config_b, "acc1", "INBOX", Some(1))));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_cold_sync_caches_every_header_and_its_meta() {
        let dir = scratch_dir("cold_cache");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 30)));
        let engine = engine_for(&dir);

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.new_emails, 30);

        assert_eq!(cached_count(&engine, "INBOX"), 30);
        let proof = engine.cache_ctx("acc1", "INBOX").native_seed(&account_for(&server).imap_config).unwrap();
        assert!(proof.matches(&imap::NativeHeaderIdentity::new(&account_for(&server).imap_config, "acc1", "INBOX", Some(1))));
        let meta = cached_meta(&engine, "INBOX");
        assert_eq!(meta.total_emails, Some(30));
        assert_eq!(meta.uid_next, Some(31));

        let _ = fs::remove_dir_all(&dir);
    }

    /// Task 2.3: the cold path used to always write `lastReconcile: null`
    /// (`write_cache_meta`, never `_full`), so a mailbox that fell onto the
    /// cold path for a reason OTHER than a UIDVALIDITY change (here: stored
    /// metadata with no cached headers, so the delta gate's count check
    /// fails) forgot it had ever reconciled and would immediately reconcile
    /// again on the very next sync.
    #[tokio::test]
    async fn cold_sync_preserves_last_reconcile_when_uid_validity_is_unchanged() {
        let dir = scratch_dir("cold_preserves_reconcile");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
        let engine = engine_for(&dir);

        with_store(&engine, |c| {
            mailvault_core::custody::cache::save_headers(
                c,
                "acc1",
                "INBOX",
                &serde_json::json!({"totalEmails":0,"uidValidity":1,"uidNext":1,"lastReconcile":1_700_000_000_000_u64})
                    .to_string(),
            )
            .unwrap();
        });

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let meta = cached_meta(&engine, "INBOX");
        assert_eq!(
            meta.last_reconcile,
            Some(1_700_000_000_000),
            "a cold sync with an unchanged UIDVALIDITY must not drop lastReconcile"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A warm cache must fetch only the arrivals — not re-page the mailbox.
    /// Re-paging on every launch is what made restarts slow.
    #[tokio::test]
    async fn warm_cache_fetches_only_new_uids() {
        let dir = scratch_dir("warm_cache");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let account = account_for(&server);
        let engine = engine_for(&dir);

        engine.sync_account(&account, "INBOX").await;

        let before = server.commands().len();
        let result = engine.sync_account(&account, "INBOX").await;
        assert!(result.success, "second sync failed: {:?}", result.error);

        let second_pass: Vec<String> = server.commands().into_iter().skip(before).collect();
        let joined = second_pass.join("\n").to_uppercase();
        // A cheap `UID FETCH 1:* (UID)` reconcile is fine — it is UID-only. What
        // must not happen is re-downloading headers for the whole mailbox.
        assert!(
            !joined.contains("ENVELOPE"),
            "a warm cache must not re-fetch headers it already has:\n{joined}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// THE regression. Purelymail splices `* OK Still here` into a long untagged
    /// line; the reconcile's UID listing fails; the session holds unread bytes.
    /// Before the fix, that pruned 505 cached headers off disk. The sync may
    /// report the failure — it must never delete cached mail because of it.
    ///
    /// The lenient FETCH read frames the splice at the injected line's LF and
    /// leaves a tail that is not a `* ` line, so the stream still errors; were
    /// the tail ever a valid line, the row lost to the splice carries no UID
    /// and the EXISTS count in `search_all_uid_flags` fails the listing
    /// instead.
    #[tokio::test]
    async fn a_poisoned_reconcile_never_prunes_the_cache() {
        let dir = scratch_dir("poisoned_reconcile");
        let account_server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 40)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&account_server), "INBOX").await;

        let before = cached_count(&engine, "INBOX");
        assert_eq!(before, 40, "precondition: a warm cache to lose");

        // Same mailbox, SAME SIZE, with the keepalive splice armed on FETCH.
        //
        // Size matters: a larger mailbox would make the delta path fetch the new
        // arrival's headers first, and that FETCH is poisoned too — whether it
        // survives depends on where the splice lands in a one-message response,
        // which made this test pass locally and fail on CI. Equal size means the
        // only FETCH issued is the reconcile's `UID FETCH 1:*`, which is the
        // command under test. The reconcile still fires because a cold sync
        // leaves `lastReconcile` unset, so the timed reconcile is due.
        let poisoned = &account_server;
        poisoned.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 40))
                .fault(
                    Trigger::on("FETCH"),
                    Action::InjectMidLine("* OK Still here\r\n".into()),
                ),
        );
        let _ = engine.sync_account(&account_for(&poisoned), "INBOX").await;

        assert_eq!(
            poisoned.count_commands("UID FETCH"),
            1,
            "the reconcile's `UID FETCH 1:*` must be the ONLY fetch this sync issues — \
             if a header fetch creeps in, it eats the injected fault and this test \
             silently stops testing anything: {:?}",
            poisoned.commands()
        );
        assert_eq!(
            cached_count(&engine, "INBOX"),
            before,
            "a failed UID listing must not delete cached headers"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// The quieter version of the same bug: the listing parses fine but is
    /// short. Pruning against it deletes real mail. EXISTS is the guard.
    #[tokio::test]
    async fn a_truncated_uid_listing_never_prunes_the_cache() {
        let dir = scratch_dir("truncated_listing");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 40)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 40);

        // Server returns a quarter of the UIDs but still reports EXISTS=40.
        // Equal size for the same reason as the poisoned-reconcile test above:
        // the reconcile must be the only FETCH, or the assertion is timing-dependent.
        let truncating = &warm;
        truncating.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 40))
                .fault(Trigger::on("FETCH"), Action::PartialSearchResult(0.25)),
        );
        let _ = engine.sync_account(&account_for(&truncating), "INBOX").await;

        assert_eq!(
            truncating.count_commands("UID FETCH"),
            1,
            "the reconcile's `UID FETCH 1:*` must be the ONLY fetch this sync issues: {:?}",
            truncating.commands()
        );
        assert_eq!(
            cached_count(&engine, "INBOX"),
            40,
            "a partial UID list must not be mistaken for server-side deletions"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// Positive control: real server-side deletions DO get pruned. Without this,
    /// the two tests above could pass by never pruning at all.
    #[tokio::test]
    async fn genuine_server_side_deletions_are_pruned() {
        let dir = scratch_dir("real_prune");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 20);

        // Three messages really are gone — EXISTS agrees with the UID list.
        let mut smaller = synthetic_mailbox("INBOX", 20);
        smaller.messages.retain(|m| ![5u32, 6, 7].contains(&m.uid));
        let shrunk = &warm;
        shrunk.reset_scenario(Scenario::new().mailbox(smaller));
        let result = engine.sync_account(&account_for(&shrunk), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(cached_count(&engine, "INBOX"), 17, "expunged messages should be pruned");
        let cached = cached_uid_set(&engine, "INBOX");
        assert!(!cached.contains(&6));
        assert!(cached.contains(&8));

        let _ = fs::remove_dir_all(&dir);
    }

    // ── QRESYNC ─────────────────────────────────────────────────────────
    // RFC 7162: the server says which UIDs vanished since the modseq we last
    // saw, so a disagreeing count no longer costs a listing of every UID.

    /// The whole-mailbox listing the reconcile does. Not the CONDSTORE flag
    /// fetch, which is `1:*` too but carries `CHANGEDSINCE`.
    fn full_listings(server: &MockImap) -> usize {
        server
            .commands()
            .iter()
            .filter(|l| l.contains("UID FETCH 1:* (UID FLAGS)") && !l.contains("CHANGEDSINCE"))
            .count()
    }

    /// A warm cache whose timed reconcile is not due, so only the count gate
    /// can send this sync looking for expunges.
    async fn warm(engine: &SyncEngine, server: &MockImap) {
        let result = engine.sync_account(&account_for(server), "INBOX").await;
        assert!(result.success, "cold sync failed: {:?}", result.error);
        app_wrote_meta(engine, "INBOX", serde_json::json!({"lastReconcile": now_ms()}));
    }

    #[tokio::test]
    async fn qresync_prunes_exactly_the_vanished_uids_without_listing_every_uid() {
        let dir = scratch_dir("qresync_prune");
        let server = MockImap::start(
            Scenario::new()
                .with_cap("QRESYNC")
                .mailbox(synthetic_mailbox("INBOX", 20))
                .mailbox(Mailbox::new("Archive")),
        );
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        assert_eq!(cached_count(&engine, "INBOX"), 20);

        server.mutate(|st| st.expunge("INBOX", &[5, 6, 7]));
        let (listings, connections) = (full_listings(&server), server.connection_count());
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let cached = cached_uid_set(&engine, "INBOX");
        assert_eq!(cached.len(), 17, "exactly the three expunged rows go");
        assert!(![5, 6, 7].iter().any(|u| cached.contains(u)));
        assert_eq!(full_listings(&server), listings, "QRESYNC answered; no UID listing:\n{:#?}", server.commands());
        assert_eq!(cached_meta(&engine, "INBOX").sync_total_emails, Some(17), "the count is accounted for");

        // The enabled connection is its own, it runs ENABLE, the one SELECT and
        // LOGOUT, and nothing else ever enables QRESYNC.
        let log = server.commands();
        let enable = log.iter().position(|l| l.contains("ENABLE QRESYNC")).expect("ENABLE QRESYNC sent");
        assert!(log[enable + 1].contains("SELECT \"INBOX\" (QRESYNC (1 "), "{:#?}", &log[enable..]);
        assert!(log[enable + 1].ends_with(" 1:20))"), "known UIDs bound the answer: {}", log[enable + 1]);
        assert!(log[enable + 2].contains("LOGOUT"), "{:#?}", &log[enable..]);
        assert_eq!(server.count_commands("ENABLE"), 1);
        assert_eq!(server.connection_count(), connections + 1, "one short-lived connection, the pooled one reused");

        // The pooled session is untouched by it: a move and a delete through
        // the pool still see EXPUNGE-shaped replies and land on the server.
        let config = &account_for(&server).imap_config;
        let mut guard = engine.pool.get_background(config).await.expect("pooled session");
        imap::move_uids(&mut guard.session, "INBOX", "Archive", &[8], true, true).await.expect("move");
        imap::delete_email(&mut guard.session, "INBOX", 9, true, true).await.expect("delete");
        engine.pool.return_background(config, guard).await;
        let state = server.state();
        let inbox = state.find("INBOX").unwrap();
        assert!(inbox.by_uid(8).is_none() && inbox.by_uid(9).is_none());
        assert_eq!(state.find("Archive").unwrap().messages.len(), 1);
        assert_eq!(server.count_commands("ENABLE"), 1, "the pool never enabled QRESYNC");

        // And the next sync hears about the move and the delete the same way.
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(cached_count(&engine, "INBOX"), 15);
        assert_eq!(full_listings(&server), listings);

        let _ = fs::remove_dir_all(&dir);
    }

    /// Same expunge, no QRESYNC (Gmail): today's listing, and no ENABLE.
    #[tokio::test]
    async fn without_qresync_the_count_gate_still_lists_every_uid() {
        let dir = scratch_dir("qresync_absent");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;

        server.mutate(|st| st.expunge("INBOX", &[5]));
        let listings = full_listings(&server);
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert!(!cached_uid_set(&engine, "INBOX").contains(&5));
        assert_eq!(full_listings(&server), listings + 1);
        assert_eq!(server.count_commands("ENABLE"), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    /// RFC 7162 lets a server report UIDs vanished that the client never
    /// counted (Dovecot does, once its change log is trimmed). The answer then
    /// cannot explain the count, and the listing decides.
    #[tokio::test]
    async fn a_qresync_answer_that_does_not_add_up_falls_back_to_the_listing() {
        let dir = scratch_dir("qresync_overreport");
        let mut mailbox = synthetic_mailbox("INBOX", 20);
        mailbox.messages.retain(|m| m.uid != 10);
        let server = MockImap::start(Scenario::new().with_cap("QRESYNC").mailbox(mailbox));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        assert_eq!(cached_count(&engine, "INBOX"), 19);

        server.mutate(|st| {
            st.expunge("INBOX", &[5]);
            // uid 10 was gone before the cache was made; reported again anyway.
            st.find_mut("INBOX").unwrap().expunged.push((10, u64::MAX));
        });
        let listings = full_listings(&server);
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(server.count_commands("ENABLE QRESYNC"), 1, "QRESYNC was asked");
        assert_eq!(full_listings(&server), listings + 1, "and did not add up, so the UIDs were listed");
        let cached = cached_uid_set(&engine, "INBOX");
        assert!(!cached.contains(&5));
        assert_eq!(cached.len(), 18);
        assert_eq!(cached_meta(&engine, "INBOX").sync_total_emails, Some(18));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A refused QRESYNC is a fallback, not a failed sync.
    #[tokio::test]
    async fn a_failed_qresync_falls_back_to_the_listing() {
        let dir = scratch_dir("qresync_refused");
        let server = MockImap::start(
            Scenario::new()
                .with_cap("QRESYNC")
                .mailbox(synthetic_mailbox("INBOX", 20))
                .fault(Trigger::on("ENABLE"), Action::Respond("NO".into(), "not today".into())),
        );
        let engine = engine_for(&dir);
        warm(&engine, &server).await;

        server.mutate(|st| st.expunge("INBOX", &[5]));
        let listings = full_listings(&server);
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(full_listings(&server), listings + 1);
        assert!(!cached_uid_set(&engine, "INBOX").contains(&5));
        assert_eq!(cached_count(&engine, "INBOX"), 19);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A new UID space is today's clear-and-reload, on a QRESYNC server too:
    /// no QRESYNC is attempted against a UIDVALIDITY that no longer holds.
    #[tokio::test]
    async fn a_uidvalidity_change_on_a_qresync_server_clears_without_qresync() {
        let dir = scratch_dir("qresync_uidvalidity");
        let server = MockImap::start(Scenario::new().with_cap("QRESYNC").mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;

        server.mutate(|st| {
            st.expunge("INBOX", &[5]);
            st.find_mut("INBOX").unwrap().uid_validity = 77;
        });
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(server.count_commands("ENABLE"), 0);
        assert_eq!(cached_meta(&engine, "INBOX").uid_validity, Some(77));
        let cached = cached_uid_set(&engine, "INBOX");
        assert_eq!(cached.len(), 19);
        assert!(!cached.contains(&5));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A frontend-native cache write in tests comes from actual same-SELECT headers.
    async fn app_fetched_headers(engine: &SyncEngine, account: &SyncAccount, mailbox: &str, uids: &[u32], mut meta: serde_json::Value) {
        let io = engine.cache_ctx(&account.id, mailbox);
        let seed = io.native_seed(&account.imap_config).unwrap();
        let PooledSessionGuard { mut session, _permit, .. } = engine.pool.get_background(&account.imap_config).await.unwrap();
        let ((headers, _), validity) = imap::fetch_headers_by_uids_bound(&mut session, mailbox, uids).await.unwrap();
        engine.pool.return_background(&account.imap_config, PooledSessionGuard { session, last_selected: Some(mailbox.to_owned()), _permit }).await;
        meta["emails"] = serde_json::json!(headers);
        meta["nativeIdentity"] = serde_json::json!(imap::NativeHeaderIdentity::new(&account.imap_config, &account.id, mailbox, validity));
        meta["nativeExpectedIdentity"] = seed.expected;
        app_wrote_meta(engine, mailbox, meta);
    }

    /// What the app writes into the shared header-cache metadata. It owns
    /// `totalEmails` too, which is the whole point of these tests.
    fn app_wrote_meta(engine: &SyncEngine, mailbox: &str, meta: serde_json::Value) {
        with_store(engine, |c| {
            mailvault_core::custody::cache::save_headers(c, "acc1", mailbox, &meta.to_string()).unwrap()
        });
    }

    /// THE regression (2026-09-21, Gmail INBOX): a message deleted in another
    /// client sat in the cache for hours. The app synced the same mailbox and
    /// wrote the *post-delete* server count into the shared `totalEmails`, so
    /// the daemon's `cached_total + arrivals == EXISTS` came out even with the
    /// dead row still on disk, and only the 6h timer would ever have caught it.
    /// The gate must compare against a count the daemon alone writes.
    #[tokio::test]
    async fn an_app_written_total_cannot_disarm_the_expunge_gate() {
        let dir = scratch_dir("app_written_total");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 20, "precondition: a warm cache");

        // The app's own sync lands first: the fresh count, and a reconcile stamp
        // so the timed reconcile is NOT what rescues this test.
        app_wrote_meta(
            &engine,
            "INBOX",
            serde_json::json!({"totalEmails": 19, "lastReconcile": now_ms()}),
        );

        let mut smaller = synthetic_mailbox("INBOX", 20);
        smaller.messages.retain(|m| m.uid != 6);
        let shrunk = &warm;
        shrunk.reset_scenario(Scenario::new().mailbox(smaller));
        let result = engine.sync_account(&account_for(&shrunk), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert!(
            !cached_uid_set(&engine, "INBOX").contains(&6),
            "the expunged message must be pruned even though the app already \
             wrote the post-delete total into the shared metadata"
        );
        assert_eq!(cached_count(&engine, "INBOX"), 19);

        let _ = fs::remove_dir_all(&dir);
    }

    /// The same disarm on a mailbox the cache only holds part of — the shape the
    /// cold path leaves on a large mailbox, where it caches the newest 500 of
    /// 15,000. Rows are FEWER than EXISTS here, so the cheap "more rows than the
    /// server has" half of the gate cannot see it: only the daemon-owned count
    /// baseline can.
    #[tokio::test]
    async fn a_partly_cached_mailbox_still_notices_an_expunge() {
        let dir = scratch_dir("partial_expunge");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;

        let keep: Vec<u32> = (10..=20).collect();
        drop_cached(&engine, "INBOX", &keep);
        assert_eq!(cached_count(&engine, "INBOX"), 11, "precondition: a partial cache");

        app_wrote_meta(
            &engine,
            "INBOX",
            serde_json::json!({"totalEmails": 19, "lastReconcile": now_ms()}),
        );

        // uid 15 is gone from the server and IS one of the rows still cached.
        let mut smaller = synthetic_mailbox("INBOX", 20);
        smaller.messages.retain(|m| m.uid != 15);
        let shrunk = &warm;
        shrunk.reset_scenario(Scenario::new().mailbox(smaller));
        let result = engine.sync_account(&account_for(&shrunk), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert!(!cached_uid_set(&engine, "INBOX").contains(&15), "expunged row must be pruned");
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A reconcile that was NEEDED and did not complete must not advance the
    /// daemon's count baseline. Adopting the unexplained total would make the
    /// next sync agree with itself and forget the divergence until the 6h
    /// timer — the same "the gate reads a number that does not describe what it
    /// accounted for" bug, one layer in.
    ///
    /// Only a partly-cached mailbox can prove it: with a full cache the
    /// more-rows-than-EXISTS half re-fires on the next sync regardless.
    #[tokio::test]
    async fn a_failed_reconcile_does_not_advance_the_count_baseline() {
        let dir = scratch_dir("withheld_baseline");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;

        let keep: Vec<u32> = (10..=20).collect();
        drop_cached(&engine, "INBOX", &keep);
        app_wrote_meta(
            &engine,
            "INBOX",
            serde_json::json!({"totalEmails": 19, "lastReconcile": now_ms()}),
        );

        // uid 15 is expunged, the count gate fires — and the listing is poisoned.
        // UIDNEXT is unchanged, so the reconcile's `UID FETCH 1:*` is the only
        // FETCH this sync issues; if another one creeps in it eats the fault and
        // this test silently stops testing anything.
        let mut smaller = synthetic_mailbox("INBOX", 20);
        smaller.messages.retain(|m| m.uid != 15);
        let poisoned = &warm;
        poisoned.reset_scenario(
            Scenario::new()
                .mailbox(smaller.clone())
                .fault(Trigger::on("FETCH"), Action::InjectMidLine("* OK Still here\r\n".into())),
        );
        let _ = engine.sync_account(&account_for(&poisoned), "INBOX").await;
        assert_eq!(
            poisoned.count_commands("UID FETCH"),
            1,
            "the reconcile's listing must be the only fetch: {:?}",
            poisoned.commands()
        );
        assert!(
            cached_uid_set(&engine, "INBOX").contains(&15),
            "precondition: the failed listing pruned nothing"
        );

        // Next sync, healthy server, nothing else changed: the divergence is
        // still unaccounted for, so it must be retried now rather than in 6h.
        let healthy = &warm;
        healthy.reset_scenario(Scenario::new().mailbox(smaller));
        let result = engine.sync_account(&account_for(&healthy), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert!(
            !cached_uid_set(&engine, "INBOX").contains(&15),
            "a sync that could not reconcile must not leave the next one agreeing \
             with the count it never explained"
        );
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        let _ = fs::remove_dir_all(&dir);
    }

    /// The cost ceiling on all of the above: a mailbox whose cache is merely
    /// INCOMPLETE — 10 rows of 50, nothing deleted — must not list its UIDs.
    /// Comparing the row count against EXISTS would do exactly that, on every
    /// sync, for every large mailbox, which is why the gate compares counts the
    /// server reported instead.
    #[tokio::test]
    async fn a_partly_cached_mailbox_does_not_list_uids_every_sync() {
        let dir = scratch_dir("partial_no_listing");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));
        let engine = engine_for(&dir);

        // Ten actual native headers, with the app's metadata and no daemon baseline.
        let account = account_for(&server);
        app_fetched_headers(&engine, &account, "INBOX", &(41..=50).collect::<Vec<_>>(), serde_json::json!({
            "totalEmails": 50, "uidValidity": 1, "uidNext": 51, "highestModseq": 1, "lastReconcile": now_ms(),
        })).await;
        server.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));

        for pass in 1..=2 {
            let result = engine.sync_account(&account, "INBOX").await;
            assert!(result.success, "sync {} failed: {:?}", pass, result.error);
            assert_eq!(result.total_emails, 50, "sync {} never reached the server", pass);
        }
        assert!(
            server.count_commands("SELECT") >= 2,
            "both syncs must really have run the delta path, or this test proves nothing: {:?}",
            server.commands()
        );

        assert_eq!(
            server.count_commands("UID FETCH 1:*"),
            0,
            "an incomplete cache is not an expunge — no UID listing may be issued: {:?}",
            server.commands()
        );
        assert_eq!(cached_count(&engine, "INBOX"), 10, "nothing fetched, nothing pruned");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The sibling of the count baseline: the app writes `uidNext` into the same
    /// shared metadata, from its own STATUS. A page-1 refresh that saw five
    /// arrivals but cached only the newest two still moved the marker past all
    /// five, and the daemon — reading that marker — fetched none of them, so
    /// three messages had nowhere left to come from. The same write also made
    /// the count gate fire for an arrival the daemon never accounted for, which
    /// costs a full `UID FETCH 1:*` of the whole mailbox on every such refresh.
    #[tokio::test]
    async fn an_app_written_uidnext_cannot_hide_an_arrival_from_the_daemon() {
        let dir = scratch_dir("app_written_uidnext");
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 20, "precondition: a warm cache");

        // Five arrived; the app fetched the newest two from that same endpoint.
        let server = &warm;
        server.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 25)));
        app_fetched_headers(&engine, &account_for(server), "INBOX", &[24, 25], serde_json::json!({
            "totalEmails": 25, "uidNext": 26, "lastReconcile": now_ms(),
        })).await;
        server.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 25)));
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let cached = cached_uid_set(&engine, "INBOX");
        for uid in [21u32, 22, 23] {
            assert!(cached.contains(&uid), "uid {} had nowhere else to come from", uid);
        }
        assert_eq!(cached_count(&engine, "INBOX"), 25);

        // Only the three the cache did not already hold are a delivery: the two
        // the app cached are already on screen, and announcing them again is a
        // second banner for one message.
        assert_eq!(result.new_emails, 5, "all five are re-read");
        assert_eq!(result.arrivals, 3, "only the ones the cache did not hold are announced");

        // And the count gate is satisfied by the arrivals it fetched itself.
        assert_eq!(
            server.count_commands("UID FETCH 1:*"),
            0,
            "an arrival the daemon fetched is not a divergence — no UID listing: {:?}",
            server.commands()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// The third key in that blob. The app writes `highestModseq` too, and the
    /// daemon treats "modseq unchanged" as "no flags moved" — so an app refresh
    /// that moved the marker made every flag change below it permanently
    /// invisible to the daemon, on rows the app's own window does not cover.
    #[tokio::test]
    async fn an_app_written_modseq_cannot_hide_a_flag_change_from_the_daemon() {
        let dir = scratch_dir("app_written_modseq");
        let engine = engine_for(&dir);
        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        app_wrote_meta(
            &engine,
            "INBOX",
            serde_json::json!({"totalEmails": 10, "highestModseq": 50, "lastReconcile": now_ms()}),
        );

        // uid 5 was read and starred elsewhere since.
        let mut changed = synthetic_mailbox("INBOX", 10);
        {
            let msg = changed.by_uid_mut(5).expect("uid 5");
            msg.flags = vec!["\\Seen".to_string(), "\\Flagged".to_string()];
            msg.modseq = 50;
        }
        changed.highest_modseq = 50;
        let second = &first;
        second.reset_scenario(Scenario::new().mailbox(changed));

        let result = engine.sync_account(&account_for(&second), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let uid5 = with_store(&engine, |c| {
            mailvault_core::custody::cache::load_by_uids(c, "acc1", "INBOX", &[5]).unwrap()
        })
        .remove(0);
        assert_eq!(
            uid5["flags"],
            serde_json::json!(["\\Seen", "\\Flagged"]),
            "the app moving the modseq marker must not make the change invisible"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A UIDVALIDITY change re-issues the whole UID space: every cached UID now
    /// points at a different message. The old generation has to go.
    #[tokio::test]
    async fn uidvalidity_change_clears_the_stale_generation() {
        let dir = scratch_dir("uidvalidity");
        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 15)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 15);

        let reissued = &first;
        reissued.reset_scenario(
            Scenario::new().mailbox(synthetic_mailbox("INBOX", 4).with_uid_validity(99)),
        );
        let result = engine.sync_account(&account_for(&reissued), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!((result.arrivals, result.arrival_uids.as_slice()), (0, &[][..]),
            "a reissued UID space is historical fill, not a real arrival");

        assert_eq!(
            cached_count(&engine, "INBOX"),
            4,
            "stale UID generation must be dropped, not merged"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A mailbox whose cache holds only part of the mailbox is invisible to the
    /// delta gate (UIDNEXT matches, so "nothing new"). Backfill is what fills
    /// the hole — and it must fetch only the missing UIDs.
    #[tokio::test]
    async fn backfill_fetches_only_the_uids_the_cache_is_missing() {
        let dir = scratch_dir("backfill_partial");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));
        let account = account_for(&server);
        let engine = engine_for(&dir);

        // Ten actual native headers, the state after an aborted native load.
        app_fetched_headers(&engine, &account, "INBOX", &(41..=50).collect::<Vec<_>>(), serde_json::json!({
            "totalEmails": 50, "uidValidity": 1, "uidNext": 51,
        })).await;
        server.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));

        engine.backfill_mailbox(&account, "INBOX").await;

        assert_eq!(cached_count(&engine, "INBOX"), 50, "backfill should complete the mailbox");
        assert!(!engine.is_backfilling("acc1").await, "in-flight flag must clear");
        let fetches: Vec<_> = server.commands().into_iter().filter(|line| line.contains("UID FETCH") && line.contains("BODY.PEEK[HEADER.FIELDS")).collect();
        assert_eq!(fetches.len(), 1, "only the missing native headers are fetched: {fetches:?}");
        assert!(fetches[0].contains("UID FETCH 1:40 "), "retained proved UIDs must not be fetched again: {fetches:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn native_legacy_backfill_fetches_retained_unproved_uids_before_binding() {
        let dir = scratch_dir("legacy_backfill_proof");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 50)));
        let account = account_for(&server);
        let engine = engine_for(&dir);
        app_wrote_meta(&engine, "INBOX", serde_json::json!({"emails": [{"uid": 50, "subject": "unproved stale row"}], "totalEmails": 50}));
        engine.backfill_mailbox(&account, "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 50);
        let rows = with_store(&engine, |c| mailvault_core::custody::cache::load_by_uids(c, "acc1", "INBOX", &[50]).unwrap());
        assert_ne!(rows[0]["subject"], "unproved stale row");
        assert!(engine.cache_ctx("acc1", "INBOX").native_seed(&account.imap_config).unwrap().matches(&imap::NativeHeaderIdentity::new(&account.imap_config, "acc1", "INBOX", Some(1))));
        let _ = fs::remove_dir_all(&dir);
    }

    /// A failed backfill must clear its in-flight flag. The app pauses its own
    /// pagination while `backfilling` is set — a stuck flag left the mailbox
    /// polling once a second forever with nothing downloading.
    #[tokio::test]
    async fn a_failed_backfill_clears_the_in_flight_flag() {
        let dir = scratch_dir("backfill_failed");
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 30))
                .fault(Trigger::on("FETCH"), Action::DropConnection),
        );
        let engine = engine_for(&dir);

        engine.backfill_mailbox(&account_for(&server), "INBOX").await;

        assert!(
            !engine.is_backfilling("acc1").await,
            "a failed backfill that keeps reporting in-flight strands the mailbox"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// One unreadable FETCH line used to fail the page and needed a reconnect
    /// per skipped UID, three per call. The parser now reads past it, so the
    /// backfill writes every readable header on the first pass. The poison
    /// stays missing from the cache; the next tick asks for it alone, gets
    /// nothing, and puts the mailbox to rest for the session — which is the
    /// existing "nothing fetched" rule, not a new one.
    #[tokio::test]
    async fn a_poisoned_item_in_a_backfill_costs_only_itself() {
        let dir = scratch_dir("backfill_poisoned_item");
        let key = format!("acc1\u{1}INBOX");

        // Prime a fully cached 3-message mailbox, then lose two rows.
        let warm = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        let engine = engine_for(&dir);
        engine.sync_account(&account_for(&warm), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 3, "precondition: a fully cached mailbox");
        drop_cached(&engine, "INBOX", &[1]);

        // Same mailbox on a server whose header line for UID 2 is unreadable,
        // every time.
        let poisoned = &warm;
        poisoned.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 3))
                .fault(Trigger::with("FETCH", "BODYSTRUCTURE"), Action::PoisonFetchUid(2)),
        );
        let account = account_for(&poisoned);

        engine.backfill_mailbox(&account, "INBOX").await;

        assert_eq!(cached_count(&engine, "INBOX"), 2, "uid 3 must arrive on the first pass; uid 2 is the poison");
        assert!(
            !engine.backfill_gave_up.lock().await.contains_key(&key),
            "a pass that wrote headers is progress, not a give-up"
        );
        assert_eq!(
            poisoned.connection_count(),
            1,
            "one connection to this server; a reconnect would make it two: {:?}",
            poisoned.commands()
        );

        // Only the poison is missing now. Asking for it yields nothing, and
        // nothing fetched rests the mailbox for the session, as it always has.
        engine.backfill_mailbox(&account, "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 2);
        assert!(engine.backfill_gave_up.lock().await.contains_key(&key));

        let _ = fs::remove_dir_all(&dir);
    }

    /// Negative control for the test above: an error that is NOT the strict
    /// collector's "unparseable" page — a dropped connection — must still
    /// give the mailbox up, exactly as before this fix. Without this, the
    /// retryable carve-out could swallow every backfill failure, not just a
    /// poisoned page.
    #[tokio::test]
    async fn a_dropped_connection_still_gives_up_the_backfill() {
        let dir = scratch_dir("backfill_gives_up_control");
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 30))
                .fault(Trigger::on("FETCH"), Action::DropConnection),
        );
        let engine = engine_for(&dir);

        engine.backfill_mailbox(&account_for(&server), "INBOX").await;

        assert!(
            engine.backfill_gave_up.lock().await.contains_key(&format!("acc1\u{1}INBOX")),
            "a dropped connection is not a poisoned page — it must still give up"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// A UID the server lists but never serves a header for used to keep the
    /// mailbox "partial" for good: the give-up lived in memory, so every
    /// launch listed the whole mailbox and asked for the dead UIDs again, and
    /// the probe never trusted the cache (`partial-cache`). It is remembered
    /// in the cache's own metadata now, counted as accounted for, and never
    /// asked for again by the backfill.
    #[tokio::test]
    async fn an_unfetchable_uid_is_remembered_across_a_restart_and_not_asked_for_again() {
        let dir = scratch_dir("backfill_dead_uid_restart");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
        {
            let engine = engine_for(&dir);
            engine.sync_account(&account_for(&server), "INBOX").await;
            assert_eq!(cached_count(&engine, "INBOX"), 3, "precondition: a fully cached mailbox");
            drop_cached(&engine, "INBOX", &[1, 3]);
            server.reset_scenario(
                Scenario::new()
                    .mailbox(synthetic_mailbox("INBOX", 3))
                    .fault(Trigger::with("FETCH", "BODYSTRUCTURE"), Action::PoisonFetchUid(2)),
            );
            engine.backfill_mailbox(&account_for(&server), "INBOX").await;
            assert_eq!(cached_count(&engine, "INBOX"), 2, "uid 2 is the poison");

            let meta = with_store(&engine, |c| mailvault_core::custody::cache::load_meta(c, "acc1", "INBOX").unwrap().unwrap());
            let meta: serde_json::Value = serde_json::from_str(&meta).unwrap();
            assert_eq!(meta["unfetchable"], serde_json::json!(1), "the dead uid is counted: {meta}");
            assert_eq!(meta["totalCached"], serde_json::json!(2), "totalCached stays the exact row count: {meta}");
            assert!(meta.get("unfetchableUids").is_none(), "the uid list stays inside the daemon: {meta}");
            assert_eq!(mailvault_core::sync_policy::cache_preflight(Some(&meta)), None,
                "every message the server can serve is cached: not partial");
            assert_eq!(engine.sidecar_shortfall("acc1", "INBOX", 3).await, 0, "nothing left to backfill");
        }

        // A restart: a new engine over the same store, nothing in memory.
        let engine = engine_for(&dir);
        let before = server.commands().len();
        engine.backfill_mailbox(&account_for(&server), "INBOX").await;
        let refetched: Vec<_> = server.commands()[before..].iter()
            .filter(|line| line.contains("BODY.PEEK[HEADER.FIELDS")).cloned().collect();
        assert!(refetched.is_empty(), "the dead uid is not asked for again after a restart: {refetched:?}");
        assert_eq!(cached_count(&engine, "INBOX"), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    /// One backfill chunk the server answers with nothing used to end the
    /// walk (`break`), so every older chunk was never asked for and the cache
    /// stayed short however many times the backfill ran.
    #[tokio::test]
    async fn an_empty_backfill_chunk_does_not_stop_the_older_chunks() {
        let dir = scratch_dir("backfill_empty_chunk");
        let n = BACKFILL_CHUNK as u32 + 100;
        let mut scenario = Scenario::new().mailbox(synthetic_mailbox("INBOX", n));
        // uid n is cached, so the newest missing chunk is 100..=n-1; it comes
        // back empty, sub-fetch by sub-fetch. The older chunk is 1..=99.
        let floor = n - BACKFILL_CHUNK as u32;
        let mut top = n - 1;
        while top >= floor {
            let low = top.saturating_sub(199).max(floor);
            scenario = scenario.fault(
                Trigger::with("FETCH", &format!("{low}:{top} ")),
                Action::Respond("OK".into(), "FETCH completed".into()),
            );
            top = low - 1;
        }
        let server = MockImap::start(scenario);
        let account = account_for(&server);
        let engine = engine_for(&dir);
        app_fetched_headers(&engine, &account, "INBOX", &[n], serde_json::json!({
            "totalEmails": n, "uidValidity": 1, "uidNext": n + 1,
        })).await;

        engine.backfill_mailbox(&account, "INBOX").await;

        let cached = cached_uid_set(&engine, "INBOX");
        assert!((1..floor).all(|uid| cached.contains(&uid)),
            "the older chunk is still fetched after an empty one: {} cached", cached.len());

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Dead pooled socket ──────────────────────────────────────────────
    //
    // A pooled session the peer closed while it sat idle answers its first
    // command with `Broken pipe`, and the tick used to hand that to the user
    // as the server refusing — fifteen times in one morning's daemon log. The
    // app's reads already ask again on a new connection (`ImapPool::run_read`);
    // the sync, which carries the traffic, must too.

    /// How many SELECTs one cold sync issues — measured, not hardcoded, so the
    /// fault below lands on the *pooled* session's first command whatever the
    /// sync does on the way there.
    async fn selects_per_cold_sync() -> usize {
        let dir = scratch_dir("select_count_probe");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
        let result = engine_for(&dir).sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "probe sync failed: {:?}", result.error);
        let _ = fs::remove_dir_all(&dir);
        server.count_commands("SELECT")
    }

    #[tokio::test]
    async fn a_sync_whose_pooled_socket_died_retries_once_on_a_new_connection() {
        let dir = scratch_dir("dead_socket_retry");
        let cold = selects_per_cold_sync().await;
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 5))
                // The first command the second sync sends on the pooled session.
                .fault(Trigger::nth("SELECT", cold + 1), Action::DropConnection),
        );
        let account = account_for(&server);
        let engine = engine_for(&dir);

        let first = engine.sync_account(&account, "INBOX").await;
        assert!(first.success, "precondition: a healthy session in the pool: {:?}", first.error);
        assert_eq!(server.connection_count(), 1);

        let second = engine.sync_account(&account, "INBOX").await;

        assert!(
            second.success,
            "the retry must finish the sync the dead socket failed: {:?}",
            second.error
        );
        assert_eq!(
            server.connection_count(),
            2,
            "the retry must open a NEW connection, not reuse the dead one"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// Negative control: with every SELECT dying the retry cannot succeed, so
    /// the green above is the retry working, not the fault failing to fire.
    /// And it happens once — two connections, not a loop.
    #[tokio::test]
    async fn a_sync_that_keeps_losing_the_socket_fails_after_exactly_one_retry() {
        let dir = scratch_dir("dead_socket_control");
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 5))
                .fault(Trigger::on("SELECT"), Action::DropConnection),
        );
        let engine = engine_for(&dir);

        let result = engine.sync_account(&account_for(&server), "INBOX").await;

        assert!(!result.success);
        let err = result.error.unwrap_or_default();
        assert!(
            imap::pool::is_connection_lost(&err),
            "the error that drives the retry must be recognisable as one: {err}"
        );
        assert_eq!(server.connection_count(), 2, "one attempt, one retry, no loop");

        let _ = fs::remove_dir_all(&dir);
    }

    /// THE regression behind the report. A socket the peer closed cleanly
    /// (FIN, not RST) answers SELECT with EOF, and async-imap parses EOF as an
    /// EMPTY mailbox — EXISTS 0, no error. The reconcile then agreed with it
    /// (0 UIDs against EXISTS 0) and pruned the cache: 1399 INBOX headers in
    /// one tick on 2026-09-03. The sync may fail; it must not delete mail.
    #[tokio::test]
    async fn a_dead_socket_never_prunes_the_cache() {
        let dir = scratch_dir("dead_socket_prune");
        let healthy = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
        let engine = engine_for(&dir);
        let warm = engine.sync_account(&account_for(&healthy), "INBOX").await;
        assert!(warm.success, "precondition: a warm cache to lose: {:?}", warm.error);
        assert_eq!(cached_count(&engine, "INBOX"), 5);
        let dead = &healthy;
        dead.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 5))
                .fault(Trigger::on("SELECT"), Action::DropConnection),
        );
        let result = engine.sync_account(&account_for(&dead), "INBOX").await;

        assert!(!result.success, "EOF on SELECT is not an empty mailbox");
        assert!(dead.count_commands("SELECT") > 0, "the negative control must actually exercise SELECT EOF");
        assert_eq!(cached_count(&engine, "INBOX"), 5, "a dead socket must not prune the cache");

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Ticketed sync.wait ──────────────────────────────────────────────
    //
    // A wait used to be keyed by account and answered with the last result the
    // account produced, forever. Two mailboxes syncing at once answered each
    // other's waits, and every activation after the first read a stale result.

    /// INBOX and Sent sync concurrently in production (activateAccount and
    /// AccountPipeline fire together). INBOX is held back here so it finishes
    /// last — the old per-account watcher would hand its waiter Sent's result.
    #[tokio::test]
    async fn a_wait_returns_the_result_of_the_sync_it_was_issued_for() {
        let dir = scratch_dir("ticket_pairing");
        let mut sent = synthetic_mailbox("Sent", 2);
        sent.attrs.push("\\Sent".to_string());
        let server = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 3))
                .mailbox(sent)
                .fault(
                    Trigger::with("SELECT", "INBOX"),
                    Action::Delay(Duration::from_millis(400)),
                ),
        );
        let engine = Arc::new(engine_for(&dir));
        let account = account_for(&server);

        let t_inbox = engine.begin("acc1", "INBOX");
        let t_sent = engine.begin("acc1", "Sent");
        for (ticket, mailbox) in [(t_inbox, "INBOX"), (t_sent, "Sent")] {
            let engine = Arc::clone(&engine);
            let account = account.clone();
            tokio::spawn(async move { engine.run_ticket(ticket, &account, mailbox).await });
        }

        let inbox = engine.wait_for_ticket(t_inbox, 5000).await.expect("INBOX wait");
        assert_eq!(inbox.mailbox, "INBOX");
        assert_eq!(inbox.new_emails, 3, "the INBOX waiter must not be served Sent's result");

        let sent = engine.wait_for_ticket(t_sent, 5000).await.expect("Sent wait");
        assert_eq!(sent.mailbox, "Sent");
        assert_eq!(sent.new_emails, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    /// `sync.now` and `sync.wait` are two round trips; the sync can finish in
    /// between. The result has to still be there when the waiter arrives.
    #[tokio::test]
    async fn a_late_waiter_still_gets_its_result() {
        let dir = scratch_dir("late_waiter");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 4)));
        let engine = engine_for(&dir);

        let ticket = engine.begin("acc1", "INBOX");
        engine.run_ticket(ticket, &account_for(&server), "INBOX").await;

        let result = engine.wait_for_ticket(ticket, 1000).await.expect("late wait");
        assert_eq!(result.new_emails, 4);

        let _ = fs::remove_dir_all(&dir);
    }

    /// THE regression. The old wait read the account's last completed result
    /// before waiting for anything, so a second sync answered instantly with
    /// the first one's result — the app re-read its cache before the new sync
    /// had written a byte, and a recovered server still looked broken.
    #[tokio::test]
    async fn a_second_sync_is_not_answered_by_the_first_ones_result() {
        let dir = scratch_dir("stale_wait");
        let engine = Arc::new(engine_for(&dir));

        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 6)));
        let t1 = engine.begin("acc1", "INBOX");
        engine.run_ticket(t1, &account_for(&first), "INBOX").await;
        assert!(engine.wait_for_ticket(t1, 1000).await.is_ok(), "precondition: one completed sync");

        let second = &first;
        second.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 6))
                .fault(
                    Trigger::with("SELECT", "INBOX"),
                    Action::Delay(Duration::from_millis(600)),
                ),
        );
        let account = account_for(&second);
        let t2 = engine.begin("acc1", "INBOX");
        {
            let engine = Arc::clone(&engine);
            let account = account.clone();
            tokio::spawn(async move { engine.run_ticket(t2, &account, "INBOX").await });
        }

        assert_eq!(
            engine.wait_for_ticket(t2, 150).await.unwrap_err(),
            "Sync timed out",
            "a wait on a sync still in flight must block, not hand back the previous result"
        );
        assert!(engine.wait_for_ticket(t2, 5000).await.is_ok(), "and then answer when it lands");

        let _ = fs::remove_dir_all(&dir);
    }

    /// `sync.status` is what the app shows while a sync runs. Entering Syncing
    /// used to blank the last timestamp and the mailbox totals, so every
    /// refresh flashed "never synced, 0 messages" for the whole duration.
    #[tokio::test]
    async fn a_running_sync_keeps_the_previous_result_visible() {
        let dir = scratch_dir("state_carryover");
        let engine = Arc::new(engine_for(&dir));

        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 30)));
        engine.sync_account(&account_for(&first), "INBOX").await;
        let settled = engine.get_state("acc1").await.expect("a completed sync records a state");
        let t1 = settled.last_sync.expect("a completed sync stamps last_sync");
        assert_eq!(settled.total_emails, 30);

        let second = &first;
        second.reset_scenario(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 30))
                .fault(
                    Trigger::with("SELECT", "INBOX"),
                    Action::Delay(Duration::from_millis(600)),
                ),
        );
        let account = account_for(&second);
        let ticket = engine.begin("acc1", "INBOX");
        {
            let engine = Arc::clone(&engine);
            let account = account.clone();
            tokio::spawn(async move { engine.run_ticket(ticket, &account, "INBOX").await });
        }

        tokio::time::sleep(Duration::from_millis(150)).await;
        let running = engine.get_state("acc1").await.expect("a running sync has a state");
        assert_eq!(running.status, SyncStatus::Syncing, "precondition: the second sync is in flight");
        assert_eq!(
            running.last_sync,
            Some(t1),
            "the last successful sync time must survive the next sync"
        );
        assert_eq!(
            running.total_emails, 30,
            "so must the mailbox total — the app shows it while the sync runs"
        );

        engine.wait_for_ticket(ticket, 5000).await.expect("the second sync must finish");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unknown_ticket_is_an_error() {
        let dir = scratch_dir("unknown_ticket");
        let engine = engine_for(&dir);

        let err = engine.wait_for_ticket(4242, 10).await.unwrap_err();
        assert!(err.contains("Unknown sync ticket"), "unexpected error: {err}");

        let _ = fs::remove_dir_all(&dir);
    }

    /// A sync past a spent daily limit is an ordinary sync: it finishes its
    /// ticket with a normal result and leaves no error behind in `sync.status`.
    #[tokio::test]
    async fn a_sync_past_the_daily_limit_finishes_its_ticket_normally() {
        let dir = scratch_dir("cap_ticket");
        let engine = engine_for(&dir);
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
        let account = account_for(&server);

        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        mailvault_core::app_db::with(&dir, |c| {
            mailvault_core::app_db::stats::add(c, "acc1", &today, "daemon", 200 * MB, 0)
        })
        .unwrap();
        fs::write(
            dir.join("frontend-settings.json"),
            serde_json::json!({
                "mailvault-settings": { "state": { "transferLimits": { "acc1": {
                    "capEnabled": true,
                    "warnEnabled": true,
                    "dailyDownLimitBytes": 100 * MB,
                }}}}
            })
            .to_string(),
        )
        .unwrap();

        let ticket = engine.begin("acc1", "INBOX");
        engine.run_ticket(ticket, &account, "INBOX").await;

        let result = engine.wait_for_ticket(ticket, 1000).await.expect("the ticket must resolve");
        assert!(result.success, "unexpected error: {:?}", result.error);

        let state = engine.get_state("acc1").await.expect("a sync records a state");
        assert_eq!(state.status, SyncStatus::Idle);
        assert!(state.last_error.is_none(), "no cap error may reach sync.status: {:?}", state.last_error);

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Characterization: the live delta paths nothing pinned ────────────
    //
    // These describe what the engine does today. They exist so a refactor of
    // the flag/prune/gap paths cannot quietly change behaviour.

    /// With CONDSTORE the engine asks CHANGEDSINCE for exactly the UIDs whose
    /// flags moved and patches the sidecars in place — no re-download.
    #[tokio::test]
    async fn condstore_flag_changes_are_patched_into_cached_sidecars() {
        let dir = scratch_dir("condstore_flags");
        let engine = engine_for(&dir);

        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 10)));
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        // Same ten messages; uid 5 was read and starred since.
        let mut changed = synthetic_mailbox("INBOX", 10);
        {
            let msg = changed.by_uid_mut(5).expect("uid 5");
            msg.flags = vec!["\\Seen".to_string(), "\\Flagged".to_string()];
            msg.modseq = 50;
        }
        changed.highest_modseq = 50;
        let second = &first;
        second.reset_scenario(Scenario::new().mailbox(changed));

        let result = engine.sync_account(&account_for(&second), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert!(
            second.count_commands("CHANGEDSINCE") >= 1,
            "the flag patch must ride CHANGEDSINCE, not a re-fetch: {:?}",
            second.commands()
        );
        let uid5 = with_store(&engine, |c| {
            mailvault_core::custody::cache::load_by_uids(c, "acc1", "INBOX", &[5]).unwrap()
        })
        .remove(0);
        assert_eq!(uid5["flags"], serde_json::json!(["\\Seen", "\\Flagged"]));

        let _ = fs::remove_dir_all(&dir);
    }

    /// Without CONDSTORE nothing would ever refresh read/star state on cached
    /// mail, so the engine re-reads flags (no headers) for the recent window.
    #[tokio::test]
    async fn flags_are_refreshed_without_condstore() {
        let dir = scratch_dir("no_condstore_flags");
        let engine = engine_for(&dir);

        let first = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 10))
                .without_cap("CONDSTORE"),
        );
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        let mut changed = synthetic_mailbox("INBOX", 10);
        changed.by_uid_mut(5).expect("uid 5").flags = vec!["\\Seen".to_string()];
        let second = &first;
        second.reset_scenario(Scenario::new().mailbox(changed).without_cap("CONDSTORE"));

        let result = engine.sync_account(&account_for(&second), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(
            second.count_commands("CHANGEDSINCE"),
            0,
            "a server without CONDSTORE must never be asked for CHANGEDSINCE"
        );
        assert!(
            second
                .commands()
                .iter()
                .any(|c| c.to_uppercase().contains("UID FETCH") && c.to_uppercase().contains("FLAGS")),
            "the fallback is a flags-only UID FETCH: {:?}",
            second.commands()
        );
        let uid5 = with_store(&engine, |c| {
            mailvault_core::custody::cache::load_by_uids(c, "acc1", "INBOX", &[5]).unwrap()
        })
        .remove(0);
        assert_eq!(uid5["flags"], serde_json::json!(["\\Seen"]));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A mailbox emptied server-side must leave nothing behind — the prune
    /// guard only protects against a *short* UID listing, not an honest zero.
    #[tokio::test]
    async fn an_emptied_mailbox_prunes_every_cached_header() {
        let dir = scratch_dir("emptied_mailbox");
        let engine = engine_for(&dir);

        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 12)));
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 12);

        let emptied = &first;
        emptied.reset_scenario(Scenario::new().mailbox(Mailbox::new("INBOX")));
        let result = engine.sync_account(&account_for(&emptied), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(cached_count(&engine, "INBOX"), 0, "every sidecar must go");
        assert_eq!(Some(cached_meta(&engine, "INBOX")).unwrap().total_emails, Some(0));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A UIDNEXT gap wider than the range limit is cheaper as a page fetch than
    /// as a 695-UID range. The page only covers 500, so the backfill is what
    /// actually finishes the mailbox.
    #[tokio::test]
    async fn a_uidnext_gap_beyond_the_range_limit_falls_back_to_a_page_and_backfill_completes_it() {
        let dir = scratch_dir("uidnext_gap");
        let engine = engine_for(&dir);

        let first = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
        engine.sync_account(&account_for(&first), "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 5);

        let second = &first;
        second.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 700)));
        let account = account_for(&second);
        let result = engine.sync_account(&account, "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.new_emails, 500, "a gap over the limit falls back to one 500-header page");
        assert_eq!(
            result.arrivals, 500,
            "every header on that page is above the cached UIDNEXT, so all of it did arrive"
        );

        engine.backfill_mailbox(&account, "INBOX").await;
        assert_eq!(cached_count(&engine, "INBOX"), 700, "backfill must finish what the page started");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The first sync of a mailbox writes its whole first page. None of it
    /// *arrived* — there was no earlier cache to arrive against — and the app
    /// turns the announced number straight into a "N new emails" banner, so a
    /// cold sync must announce nothing.
    #[tokio::test]
    async fn a_cold_sync_writes_headers_but_announces_no_arrivals() {
        let dir = scratch_dir("cold_sync_arrivals");
        let engine = engine_for(&dir);

        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 40)));
        let account = account_for(&server);
        let result = engine.sync_account(&account, "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(result.new_emails, 40, "the page is still written");
        assert_eq!(result.arrivals, 0, "a backfill is not new mail");

        // …and the next sync, now that there is a cache to compare against,
        // counts what really landed.
        let grown = &server;
        grown.reset_scenario(Scenario::new().mailbox(synthetic_mailbox("INBOX", 43)));
        let result = engine.sync_account(&account_for(&grown), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(result.arrivals, 3);

        let _ = fs::remove_dir_all(&dir);
    }

    // ── The change feed ─────────────────────────────────────────────────
    // What the IDLE watchers push into and the app long-polls out of. A caller
    // that is already behind must not be parked for 25 seconds.

    #[tokio::test]
    async fn wait_changes_returns_at_once_when_behind_and_waits_when_current() {
        let dir = scratch_dir("changes");
        let engine = engine_for(&dir);
        let g0 = engine.change_gen();
        let (g, recs) = engine.wait_changes(g0, 50).await;          // nothing yet → times out
        assert_eq!((g, recs.len()), (g0, 0));

        let g1 = engine.note_change("acc1", "INBOX", 2, 0);
        let (g, recs) = engine.wait_changes(g0, 10_000).await;      // already behind → immediate
        assert_eq!(g, g1);
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].new_emails, 2);

        let engine = Arc::new(engine);
        let e2 = Arc::clone(&engine);
        let waiter = tokio::spawn(async move { e2.wait_changes(g1, 10_000).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        engine.note_change("acc1", "INBOX", 1, 3);
        let (g, recs) = waiter.await.unwrap();
        assert_eq!(g, g1 + 1);
        assert_eq!(recs[0].updated_flags, 3);

        let _ = fs::remove_dir_all(&dir);
    }

    /// `gen` restarts at 0 in every new process, so after a daemon restart the
    /// app comes back holding a cursor from the *previous* one. Parking it for
    /// the full timeout — for ever, poll after poll — is the bug; answering
    /// with the generation we actually have lets it re-adopt ours.
    #[tokio::test]
    async fn wait_changes_answers_at_once_when_the_cursor_is_ahead_of_a_restarted_daemon() {
        let dir = scratch_dir("changes_restart");
        let engine = engine_for(&dir);

        let started = std::time::Instant::now();
        let (g, recs) = engine.wait_changes(1_000_000, 5_000).await;
        assert_eq!(g, engine.change_gen());
        assert!(recs.is_empty(), "nothing happened, so there is nothing to report");
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "a cursor from a dead process must not park the poll: took {:?}",
            started.elapsed()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Holes: rows the cache lost while the server still lists them ─────
    //
    // The reconcile used to only prune. A row the app took off (its body pass
    // reads an empty fetch as "gone", `_pruneIfGone`) while the server kept
    // counting and listing the uid stayed missing for good: the cache sat one
    // short of EXISTS, and the vault's generation repair, which waits for a
    // cache naming every message, never ran for that mailbox again.

    /// The app's own prune, the way it reaches the cache: `removedUids`, which
    /// is also what bumps its `appRemovedSinceSync` tally.
    fn app_pruned(engine: &SyncEngine, mailbox: &str, uids: &[u32]) {
        app_wrote_meta(engine, mailbox, serde_json::json!({"removedUids": uids}));
    }

    /// A server mutation the user confirmed and the app has not finished
    /// (`pending_ops` in the app dir, which `engine_for` shares with the vault).
    fn journal(dir: &Path, op: &str, uids: &[u32], arg: serde_json::Value) {
        mailvault_core::op_journal::queue(
            dir,
            mailvault_core::op_journal::OpEntry {
                id: 0,
                op: op.into(),
                account_id: "acc1".into(),
                mailbox: "INBOX".into(),
                uids: uids.to_vec(),
                arg,
                at: 0,
                ..Default::default()
            },
        )
        .unwrap();
    }

    /// Header fetches only: not the UID listing, not a flag refresh.
    fn header_fetches(server: &MockImap) -> Vec<String> {
        server.commands().into_iter().filter(|l| l.contains("BODYSTRUCTURE")).collect()
    }

    /// The next sync's timed reconcile is due.
    fn reconcile_overdue(engine: &SyncEngine) {
        app_wrote_meta(engine, "INBOX", serde_json::json!({"lastReconcile": 1}));
    }

    #[tokio::test]
    async fn a_listing_puts_back_a_row_the_server_still_lists() {
        let dir = scratch_dir("heal_listed_hole");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        app_pruned(&engine, "INBOX", &[12]);
        reconcile_overdue(&engine);
        assert_eq!(cached_count(&engine, "INBOX"), 19, "precondition: one row short of EXISTS");
        let (before, generation) = (header_fetches(&server).len(), engine.change_gen());

        let result = engine.sync_account_announcing(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert!(cached_uid_set(&engine, "INBOX").contains(&12), "the server still lists uid 12");
        assert_eq!(cached_count(&engine, "INBOX"), 20);
        let fetched = header_fetches(&server)[before..].to_vec();
        assert_eq!(fetched.len(), 1, "one header fetch, for the missing uid alone: {fetched:#?}");
        assert!(fetched[0].contains("UID FETCH 12 ("), "{fetched:#?}");
        // A row put back is not mail that arrived.
        assert_eq!((result.arrivals, result.new_emails, result.announced), (0, 0, false));
        assert_eq!(engine.change_gen(), generation, "nothing announced for a restored row");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The count gate cannot see this hole: the server count did not move, so
    /// `syncTotalEmails` still agrees with EXISTS. What says "look" is the app
    /// having taken rows off since the last sync while the count stood still.
    #[tokio::test]
    async fn an_app_prune_the_server_count_did_not_follow_is_listed_on_the_next_sync() {
        let dir = scratch_dir("heal_trigger");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;

        // Negative control: nothing removed, counts agree, reconcile not due.
        let listings = full_listings(&server);
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(full_listings(&server), listings, "a quiet sync lists nothing");

        app_pruned(&engine, "INBOX", &[12]);
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(full_listings(&server), listings + 1, "{:#?}", server.commands());
        assert!(cached_uid_set(&engine, "INBOX").contains(&12));

        // Once: the sync resets the tally, and a whole cache gives no reason.
        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert_eq!(full_listings(&server), listings + 1, "{:#?}", server.commands());

        let _ = fs::remove_dir_all(&dir);
    }

    /// A queued move or delete took the row off on purpose, and the server
    /// still holds the message only because the op has not run yet (offline,
    /// or refused and kept for the replay). A flag op never removes a row.
    #[tokio::test]
    async fn a_uid_owed_a_queued_move_or_delete_is_never_put_back() {
        let dir = scratch_dir("heal_journal");
        let server = MockImap::start(
            Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)).mailbox(Mailbox::new("Archive")),
        );
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        app_pruned(&engine, "INBOX", &[5, 12, 14]);
        journal(&dir, "move", &[5], serde_json::json!({"target": "Archive"}));
        journal(&dir, "delete", &[12], serde_json::json!({}));
        journal(&dir, "flag", &[14], serde_json::json!({"flags": ["\\Seen"], "action": "add"}));
        reconcile_overdue(&engine);
        let before = header_fetches(&server).len();

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let cached = cached_uid_set(&engine, "INBOX");
        assert!(!cached.contains(&5), "uid 5 is owed a move");
        assert!(!cached.contains(&12), "uid 12 is owed a delete");
        assert!(cached.contains(&14), "a flag op removes nothing");
        let fetched = header_fetches(&server)[before..].to_vec();
        assert_eq!(fetched.len(), 1, "an owed uid is not even fetched: {fetched:#?}");
        assert!(fetched[0].contains("UID FETCH 14 ("), "{fetched:#?}");

        let _ = fs::remove_dir_all(&dir);
    }

    /// Another client flagged it `\Deleted` and has not expunged yet: listed,
    /// but on its way out. Not a row to bring back.
    #[tokio::test]
    async fn a_uid_flagged_deleted_on_the_server_is_not_put_back() {
        let dir = scratch_dir("heal_flagged_deleted");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        server.mutate(|st| {
            st.find_mut("INBOX").unwrap().by_uid_mut(12).unwrap().flags.push("\\Deleted".into());
        });
        app_pruned(&engine, "INBOX", &[12]);
        reconcile_overdue(&engine);

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);
        assert!(!cached_uid_set(&engine, "INBOX").contains(&12));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A partly cached mailbox (the cold path's newest page, an interrupted
    /// backfill) is missing its older uids by design: filling those is the
    /// backfill's job. Only a hole inside the span the cache holds is healed.
    #[tokio::test]
    async fn a_partial_cache_heals_a_hole_in_its_span_and_leaves_the_rest_to_the_backfill() {
        let dir = scratch_dir("heal_partial");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 20)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        let keep: Vec<u32> = (10..=20).collect();
        drop_cached(&engine, "INBOX", &keep);
        app_pruned(&engine, "INBOX", &[15]);
        reconcile_overdue(&engine);
        let before = header_fetches(&server).len();

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let cached = cached_uid_set(&engine, "INBOX");
        assert!(cached.contains(&15), "a hole inside the cached span is healed");
        assert!((1..10).all(|u| !cached.contains(&u)), "below the span is the backfill's: {cached:?}");
        assert_eq!(cached.len(), 11);
        let fetched = header_fetches(&server)[before..].to_vec();
        assert_eq!(fetched.len(), 1, "{fetched:#?}");
        assert!(fetched[0].contains("UID FETCH 15 ("), "{fetched:#?}");

        let _ = fs::remove_dir_all(&dir);
    }

    /// Bounded: one sync puts back at most `HEAL_MAX_PER_SYNC` rows, newest
    /// first, so a cache that lost most of a large mailbox is refilled a slice
    /// per listing rather than in one envelope fetch of everything.
    #[tokio::test]
    async fn one_sync_heals_at_most_the_cap_newest_first() {
        let n = HEAL_MAX_PER_SYNC as u32 + 30;
        let dir = scratch_dir("heal_cap");
        let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", n)));
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        assert_eq!(cached_count(&engine, "INBOX"), n as usize);
        // Everything but the oldest and newest ten.
        let lost: Vec<u32> = (11..=n - 10).collect();
        app_pruned(&engine, "INBOX", &lost);
        reconcile_overdue(&engine);

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        let cached = cached_uid_set(&engine, "INBOX");
        assert_eq!(cached.len(), 20 + HEAL_MAX_PER_SYNC, "the cap, no more");
        let newest_lost = n - 10;
        let lowest_healed = newest_lost - HEAL_MAX_PER_SYNC as u32 + 1;
        assert!((lowest_healed..=newest_lost).all(|u| cached.contains(&u)), "the newest first");
        assert!((11..lowest_healed).all(|u| !cached.contains(&u)));

        let _ = fs::remove_dir_all(&dir);
    }

    /// A real delete on a QRESYNC server with a partly cached mailbox: the
    /// count moves, QRESYNC explains it, and the app's tally of that same
    /// delete must not turn it into a listing of every uid.
    #[tokio::test]
    async fn an_app_delete_the_server_count_followed_stays_on_the_qresync_path() {
        let dir = scratch_dir("heal_qresync");
        let server = MockImap::start(
            Scenario::new()
                .with_cap("QRESYNC")
                .mailbox(synthetic_mailbox("INBOX", 20))
                .mailbox(Mailbox::new("Archive")),
        );
        let engine = engine_for(&dir);
        warm(&engine, &server).await;
        let keep: Vec<u32> = (10..=20).collect();
        drop_cached(&engine, "INBOX", &keep);
        server.mutate(|st| st.expunge("INBOX", &[15]));
        app_pruned(&engine, "INBOX", &[15]);
        let (listings, before) = (full_listings(&server), header_fetches(&server).len());

        let result = engine.sync_account(&account_for(&server), "INBOX").await;
        assert!(result.success, "sync failed: {:?}", result.error);

        assert_eq!(full_listings(&server), listings, "QRESYNC answered: {:#?}", server.commands());
        assert_eq!(header_fetches(&server).len(), before, "nothing to put back");
        assert_eq!(cached_count(&engine, "INBOX"), 10);

        let _ = fs::remove_dir_all(&dir);
    }
}
