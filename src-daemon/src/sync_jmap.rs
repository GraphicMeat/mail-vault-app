//! Account-level JMAP sync: `sync_jmap` (the engine's sync of a JMAP account,
//! `SyncEngine::do_sync`) and `delta_only` (the bridge's status RPCs run it
//! first, so `uidNext` and `highestModseq` are current).
//!
//! JMAP reports changes per account (`Email/changes`), not per mailbox, so
//! one run applies them to every mailbox the daemon tracks, under one lock
//! per account (`jmap\x01<account>` in the engine's `sync_locks`). The app
//! syncs INBOX and Sent at once; two runs reading one stored state would
//! apply the delta twice and announce its arrivals twice.
//!
//! - *Cached*: the mailbox has a header cache (a meta row or header rows).
//!   Header rows are written only there; a mailbox nobody opened stays cold.
//! - *Tracked*: cached, or its JMAP ledger has issued a uid. The delta issues
//!   uids for new members of a tracked mailbox and bumps its counter
//!   (`JmapMeta::bump`) on arrivals, flag changes and removals: that counter
//!   is the status RPC's `highestModseq`, which `syncProbe.js` compares first.
//! - *Cold* (no stored state, or `cannotCalculateChanges`): the requested
//!   mailbox and every cached one get their header rows rebuilt from the
//!   newest `COLD_PAGE`, and lose the rows whose email left. A cold run is a
//!   backfill and announces nothing. A requested mailbox with no header cache
//!   gets the same first fill after the delta.
//! - Never: a `cur/` file touched, a ledger row removed. The Email state
//!   lives in `JmapMeta` (custody.db meta rows) only.
//!
//! Every mailbox a run touched is published (`note_change`), the requested
//! one included: the run that applies an arrival is the only one that ever
//! sees it, and the app raises its banners from the change feed
//! (`useEmailScheduler` `onSyncChange`), never from a `sync.now` result.

use crate::handlers::common::{blocking, vault_root, with_vault_write};
use crate::imap::{EmailHeader, ImapConfig};
use crate::jmap_sessions::{in_mailbox, jmap_ledger_path, AccountJmap, JmapMeta, Mailboxes};
use crate::state::DaemonState;
use crate::sync_engine::{cache_io, cache_io_strict, CacheCtx, SyncAccount, SyncEngine, SyncResult};
use crate::account_lifecycle::AccountStamp;
use mailvault_core::custody::{cache, Connection};
use mailvault_core::graph_ledger::{self, Ledger};
use mailvault_core::jmap::headers::{keywords_to_flags, to_header, HEADER_PROPS};
use mailvault_core::jmap::{EmailChanges, EmailsGot, JmapError};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use tracing::{info, warn};

/// The newest emails a cold run lists per mailbox (the IMAP cold page).
const COLD_PAGE: usize = 500;

async fn cache_step<T: Send + 'static>(state: &Arc<DaemonState>, io: &CacheCtx,
    cfg: &ImapConfig, strict: bool,
    f: impl FnOnce(CacheCtx) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    if strict {
        cache_io_strict(state, io, &mailvault_core::bulk_worker::origin_hash(cfg), f).await
    } else {
        cache_io(io, f).await
    }
}

/// The account-wide lock's key in the engine's `sync_locks`. Folder locks are
/// `<account>\x01<mailbox>`; the prefix keeps the two apart.
fn account_lock_key(account_id: &str) -> String {
    format!("jmap\x01{account_id}")
}

/// What one run changed in one mailbox.
#[derive(Default)]
struct Touch {
    /// Header rows written.
    written: usize,
    /// The deliveries among the new members (`is_arrival`), by uid.
    arrival_uids: Vec<u32>,
    /// Header rows whose flags were patched.
    flags: usize,
    /// Every uid the run changed here: what `JmapMeta::bump` logs.
    uids: BTreeSet<u32>,
}

struct Run {
    touched: BTreeMap<String, Touch>,
    /// The requested mailbox's path and server count, when one was asked for.
    requested: Option<(String, u32, String)>,
}

/// Sync a JMAP account, reported for `mailbox` (a path, or a role name such
/// as "Sent"). Runs inside `sync_account_with`, which already registered the
/// gate host, took the folder lock and set `SyncStatus::Syncing`.
///
/// `announce` is not consulted: a JMAP run always publishes what it touched
/// (module doc), so `announced` is set whenever there are arrivals and an
/// announcing caller never publishes them a second time.
pub async fn sync_jmap(engine: &SyncEngine, account: &SyncAccount, mailbox: &str, announce: bool, stamp: &AccountStamp, strict_origin: bool,
    evidence: Option<&crate::sync_observation::TicketEvidence>) -> SyncResult {
    let _ = announce;
    let failed = |error: String| SyncResult {
        account_id: account.id.clone(),
        mailbox: mailbox.to_string(),
        new_emails: 0,
        arrivals: 0,
        updated_flags: 0,
        total_emails: 0,
        success: false,
        error: Some(error),
        offline: false,
        error_code: None,
        arrival_uids: Vec::new(),
        announced: false,
    };
    let Some(state) = engine.daemon_state() else {
        return failed("JMAP sync: the daemon state is not attached".to_string());
    };
    let config = &account.imap_config;
    let lock = engine.lock_for(&account_lock_key(&account.id)).await;
    let _account_guard = lock.lock().await;
    // An expired or revoked session: forget it and run once more on a fresh
    // connect, as the bridge's `answer_with_retry` does.
    let run = match run_once(&state, engine, config, &account.id, Some(mailbox), stamp, strict_origin).await {
        Err(e) if is_auth_failure(&e) => {
            state.jmap.forget(config);
            run_once(&state, engine, config, &account.id, Some(mailbox), stamp, strict_origin).await
        }
        other => other,
    };
    let run = match run {
        Ok(run) => run,
        Err(e) => return failed(e),
    };
    let Some((path, total, mailbox_id)) = run.requested.clone() else {
        return failed(format!("E_JMAP_PROTOCOL: no mailbox {mailbox}"));
    };
    if !strict_origin {
        publish(engine, &account.id, &run);
        wake_workers(&state, &run, None);
    }
    if let Err(e) = write_meta(&state, engine, config, &account.id, &path, &mailbox_id, total, stamp, strict_origin).await {
        return failed(e);
    }
    if strict_origin {
        let origin = match crate::sync_observation::origin(&state, stamp.clone()).await {
            Ok(origin) if origin.hash == mailvault_core::bulk_worker::origin_hash(config) => origin,
            _ => return failed("errors.bulkIdentityChanged".into()),
        };
        let mut changes = Vec::new();
        for (path, touch) in run.touched.iter().filter(|(path, touch)|
            !touch.uids.is_empty() && *path != &run.requested.as_ref().unwrap().0) {
            let (_, source) = match crate::sync_observation::source(&state, &origin, path).await {
                Ok(source) => source,
                Err(error) => return failed(error),
            };
            if source.cache_owner.as_ref().is_some_and(|owner| owner.origin_hash != origin.hash) {
                return failed("errors.bulkIdentityChanged".into());
            }
            changes.push((source, touch.arrival_uids.clone(), touch.flags));
        }
        #[cfg(test)]
        source_write_test_pause::before_write(&state, "strict-publish").await;
        let Some(evidence) = evidence else { return failed("errors.bulkIdentityUncertain".into()); };
        if let Err(error) = crate::sync_observation::publish_sources(&state, evidence, changes).await {
            return failed(error);
        }
        wake_workers(&state, &run, Some(&path));
    }
    let mine = run.touched.get(&path);
    let arrival_uids = mine.map(|t| t.arrival_uids.clone()).unwrap_or_default();
    let result = SyncResult {
        account_id: account.id.clone(),
        mailbox: path.clone(),
        new_emails: mine.map_or(0, |t| t.written),
        arrivals: arrival_uids.len(),
        updated_flags: mine.map_or(0, |t| t.flags),
        total_emails: total,
        success: true,
        error: None,
        offline: false,
        error_code: None,
        // A strict run leaves the requested folder's own record to its caller.
        announced: !strict_origin && !arrival_uids.is_empty(),
        arrival_uids,
    };
    info!(
        "[sync] JMAP sync for {} ({}): {} new, {} arrivals, {} flag updates, {} mailboxes touched",
        account.email,
        path,
        result.new_emails,
        result.arrivals,
        result.updated_flags,
        run.touched.values().filter(|t| !t.uids.is_empty()).count()
    );
    result
}

/// Fill every older JMAP page under the refresh's original account epoch.
/// The regular sync has already written the newest cold page and metadata;
/// each page below keeps its observed owner and refuses partial provider data.
///
/// The account lock (`jmap\x01<account>`) is taken per page, around the uid
/// allocation and the write only: the provider calls of a walk that can take
/// minutes never hold it, so an INBOX delta is not queued behind a Sent walk.
///
/// `prune` (an explicit `sync.now { complete: true }` fill): a walk that ran to
/// the end listed exactly the provider's total, so the folder IS the listed
/// set; rows cached before the walk that it did not list are gone from the
/// provider and leave the cache (`CacheCtx::finish_native_walk`). A uid the op
/// journal owes a delete or move is neither written nor pruned.
pub(crate) async fn complete_headers_with_stamp(state: &Arc<DaemonState>, account: &SyncAccount,
    mailbox: &str, stamp: &AccountStamp, expected_total: u32, prune: bool) -> Result<(), String> {
    const PAGE: usize = 200;
    const PAGE_ATTEMPTS: usize = 3;
    let engine = &state.sync_engine;
    let cfg = &account.imap_config;
    let acct = state.jmap.get(cfg).await.map_err(|error| error.to_string())?;
    let mailbox_id = acct.mailbox_id(mailbox).await.map_err(|error| error.to_string())?;
    let io = engine.cache_ctx_with_stamp(&account.id, mailbox, Ok(stamp.clone()))
        .for_jmap_source(cfg, &mailbox_id).strict_origin(true);
    let seed = engine.prepare_native_seed(&io, cfg).await?;
    let io = io.expect_native_seed(&seed);
    if !seed.matches(&mailvault_core::imap::NativeHeaderIdentity::new(cfg, &account.id, mailbox, Some(1))
        .with_jmap_mailbox(&mailbox_id)) {
        return Err("errors.bulkIdentityChanged".into());
    }
    // What a prune may take: the rows there were before the first provider call.
    let asked_at = mailvault_core::people::model::now_ms();
    let baseline = if prune {
        cache_step(state, &io, cfg, true, |io| Ok(io.cached_uids())).await?
    } else { HashSet::new() };
    let mut protect: HashSet<u32> = HashSet::new();
    let mut unwritten: HashSet<u32> = HashSet::new();
    let mut listed = HashSet::new();
    let total = expected_total as usize;
    let jmap_account = acct.client.account_id().to_string();
    let email_state = || {
        let (aid, ja) = (account.id.clone(), jmap_account.clone());
        custody_read(state, move |c| Ok(JmapMeta::email_state(c, &aid, &ja)))
    };
    for position in (0..total).step_by(PAGE) {
        let take = PAGE.min(total - position);
        // A page is read with no lock held. A delta that ran meanwhile may have
        // applied a destroy the page still lists, and never applies it again:
        // when the account's stored Email state moved between the read and the
        // write, the page is read again.
        let mut settled = false;
        for _attempt in 0..PAGE_ATTEMPTS {
            let current = crate::sync_observation::origin(state, stamp.clone()).await?;
            if current.hash != mailvault_core::bulk_worker::origin_hash(cfg) {
                return Err("errors.bulkIdentityChanged".into());
            }
            let state_before = email_state().await?;
            let (ids, reported) = acct.client.query_mailbox(&mailbox_id, position, take)
                .await.map_err(|error| error.to_string())?;
            if reported != Some(total) || ids.len() != take {
                return Err("errors.syncHeadersIncomplete".into());
            }
            #[cfg(test)]
            if position + take == total {
                source_write_test_pause::before_write(state, "complete-before-get").await;
            }
            let got = acct.client.get_emails(&ids, HEADER_PROPS).await.map_err(|error| error.to_string())?;
            if !got.not_found.is_empty() || got.list.len() != ids.len() {
                return Err("errors.syncHeadersIncomplete".into());
            }
            #[cfg(test)]
            if position + take == total {
                source_write_test_pause::before_write(state, "complete-get").await;
            }
            let lock = engine.lock_for(&account_lock_key(&account.id)).await;
            let account_guard = lock.lock().await;
            if email_state().await? != state_before { continue; }
            let owner = state.account_lifecycle.try_operation(std::slice::from_ref(stamp))
                .map_err(|_| "errors.keychainBusy".to_owned())?;
            let oldest: Vec<String> = ids.iter().rev().cloned().collect();
            let uids = acct.ids_to_uids_strict(state, stamp.clone(), &account.id, mailbox, &oldest,
                &mailvault_core::bulk_worker::origin_hash(cfg), seed.expected_owner()?,
                seed.identity().clone(), Some(owner)).await?;
            let by_uid: HashMap<String, u32> = oldest.into_iter().zip(uids).collect();
            let mut by_id: HashMap<String, Value> = got.list.into_iter().map(|email|
                (email_id(&email), email)).collect();
            // Read where the write is: a delete queued while the walk ran counts.
            let owed = if prune { engine.owed_uids(&account.id, mailbox).await? } else { HashSet::new() };
            let mut headers = Vec::with_capacity(ids.len());
            for id in &ids {
                let email = by_id.remove(id).ok_or("errors.syncHeadersIncomplete")?;
                if !in_mailbox(&email, &mailbox_id) { return Err("errors.syncHeadersIncomplete".into()); }
                let uid = *by_uid.get(id).ok_or("errors.syncHeadersIncomplete")?;
                listed.insert(uid);
                if owed.contains(&uid) {
                    unwritten.insert(uid);
                    continue;
                }
                headers.push(to_header(&email, uid));
            }
            protect.extend(owed);
            let page_seed = seed.clone();
            cache_step(state, &io, cfg, true, move |io| io.write_bound_headers(&headers, &page_seed, Some(1))).await?;
            drop(account_guard);
            settled = true;
            break;
        }
        if !settled { return Err("errors.syncHeadersIncomplete".into()); }
        #[cfg(test)]
        if position == 0 && position + take < total {
            source_write_test_pause::before_write(state, "complete-first-page").await;
        }
        #[cfg(test)]
        if position >= 400 && position + take < total {
            source_write_test_pause::before_write(state, "complete-midpage").await;
        }
        tokio::task::yield_now().await;
    }
    if listed.len() != total { return Err("errors.syncHeadersIncomplete".into()); }
    if prune { protect.extend(engine.owed_uids(&account.id, mailbox).await?); }
    let walk = prune.then(|| crate::sync_engine::WalkPrune { baseline, protect, asked_at });
    let gone = cache_step(state, &io, cfg, true,
        move |io| io.finish_native_walk(&seed, &listed, &unwritten, walk.as_ref())).await?;
    if !gone.is_empty() {
        // The counter the status RPC reports moves: the app's probe syncs.
        let (aid, path) = (account.id.clone(), mailbox.to_string());
        custody_write(state, stamp, Some(mailvault_core::bulk_worker::origin_hash(cfg)),
            move |c| JmapMeta::bump(c, &aid, &path, &gone).map(|_| ())).await?;
    }
    Ok(())
}

/// The account's delta, for the bridge's status RPCs: afterwards the ledger
/// (`uidNext`) and the counter (`highestModseq`) of every tracked mailbox are
/// current. It publishes what it touched and writes no mailbox's cache meta,
/// so the app's probe still sees the counter move past its meta and syncs.
pub async fn delta_only(state: &Arc<DaemonState>, cfg: &ImapConfig, account_id: &str) -> Result<(), String> {
    let stamp = state.account_lifecycle.capture(account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    delta_only_with_stamp(state, cfg, account_id, &stamp).await
}

/// A status observation carries its original account epoch through the
/// account-wide delta and its finite cache children.
pub(crate) async fn delta_only_with_stamp(state: &Arc<DaemonState>, cfg: &ImapConfig,
    account_id: &str, stamp: &AccountStamp) -> Result<(), String> {
    let engine = &state.sync_engine;
    let lock = engine.lock_for(&account_lock_key(account_id)).await;
    let _account_guard = lock.lock().await;
    let run = run_once(state, engine, cfg, account_id, None, stamp, false).await?;
    let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(stamp))
        .map_err(|_| "errors.keychainBusy".to_owned())?;
    publish(engine, account_id, &run);
    wake_workers(state, &run, None);
    Ok(())
}

fn is_auth_failure(e: &str) -> bool {
    e.starts_with(&format!("{}:", JmapError::Unauthorized.code()))
}

/// `note_change` for every mailbox the run changed, with its arrivals and
/// patched flags. Called after every write and the stored state, so a woken
/// app reads what changed.
fn publish(engine: &SyncEngine, account_id: &str, run: &Run) {
    for (path, touch) in run.touched.iter().filter(|(_, t)| !t.uids.is_empty()) {
        engine.note_change(account_id, path, touch.arrival_uids.len(), touch.flags);
    }
}

/// The workers a run's changes wake, for every mailbox it touched, not only
/// the requested one: one run applies the whole account's delta, and the
/// caller's own wakes (`handle_sync_now`, `jmap_push`) see only the
/// requested mailbox. Arrivals wake the hoarder; header rows written wake
/// Auto Tags (the signal `handle_sync_now` sends on `new_emails`).
fn wake_workers(state: &DaemonState, run: &Run, skip: Option<&str>) {
    let mut touched = run.touched.iter().filter(|(path, _)| skip != Some(path.as_str()));
    if touched.clone().any(|(_, t)| !t.arrival_uids.is_empty()) {
        state.hoarder_worker.wake();
    }
    if touched.any(|(_, t)| t.written > 0) {
        state.auto_tag_worker.wake();
    }
}

/// One run: the delta from the stored Email state (or the cold rebuild), the
/// counters bumped, the new state stored. Holds no lock itself: the callers
/// hold the account lock around it.
async fn run_once(
    state: &Arc<DaemonState>,
    engine: &SyncEngine,
    cfg: &ImapConfig,
    account_id: &str,
    wanted: Option<&str>,
    stamp: &AccountStamp,
    strict: bool,
) -> Result<Run, String> {
    let acct = state.jmap.get(cfg).await.map_err(|e| e.to_string())?;
    let boxes = acct.current().await.map_err(|e| e.to_string())?;
    let requested = match wanted {
        Some(w) => Some(resolve(&boxes, w).ok_or_else(|| format!("E_JMAP_PROTOCOL: no mailbox {w}"))?),
        None => None,
    };
    let jmap_account = acct.client.account_id().to_string();
    let cached = cached_mailboxes(state, account_id).await?;
    let mut bound = true;
    for path in &cached {
        let Some(mailbox_id) = boxes.ids.get(path) else { bound = false; continue };
        let io = engine.cache_ctx_with_stamp(account_id, path, Ok(stamp.clone())).for_jmap_source(cfg, mailbox_id);
        let config = cfg.clone();
        let seed = cache_io(&io, move |io| io.native_seed(&config)).await?;
        let identity = mailvault_core::imap::NativeHeaderIdentity::new(cfg, account_id, path, Some(1)).with_jmap_mailbox(mailbox_id);
        if !seed.matches(&identity) { bound = false; }
    }
    let stored = {
        let (aid, ja) = (account_id.to_string(), jmap_account.clone());
        custody_read(state, move |c| Ok(JmapMeta::email_state(c, &aid, &ja))).await?
    };
    let changes = match stored.filter(|_| bound) {
        None => None,
        Some(since) => match acct.client.email_changes(&since).await {
            Ok(changes) => Some(changes),
            Err(JmapError::CannotCalculateChanges) => {
                warn!("[jmap] {}: cannot calculate changes since {}: rebuilding the header cache", account_id, since);
                None
            }
            Err(e) => return Err(e.to_string()),
        },
    };
    let mut touched: BTreeMap<String, Touch> = BTreeMap::new();
    let new_state = match changes {
        Some(changes) => {
            apply_delta(state, engine, &acct, cfg, account_id, &boxes, &cached, &changes, &mut touched, stamp, strict).await?;
            // A requested mailbox with no header cache yet gets its first
            // fill. The account's state stays the delta's.
            if let Some((path, _, _)) = requested.as_ref().filter(|(p, _, _)| !cached.contains(p)) {
                rebuild(state, engine, &acct, cfg, account_id, &boxes, path, &mut touched, stamp, strict).await?;
            }
            changes.new_state
        }
        None => {
            // Taken before the listings: a message that lands while they run
            // is replayed by the next delta (and found written), never lost.
            let before = acct.client.email_state().await.map_err(|e| e.to_string())?;
            let mut targets: BTreeSet<String> = cached.iter().filter(|p| boxes.ids.contains_key(*p)).cloned().collect();
            if let Some((path, _, _)) = &requested {
                targets.insert(path.clone());
            }
            for path in &targets {
                rebuild(state, engine, &acct, cfg, account_id, &boxes, path, &mut touched, stamp, strict).await?;
            }
            before
        }
    };
    #[cfg(test)]
    delta_test_pause::before_state_write(state).await;
    let owner_targets: Vec<_> = if strict {
        touched.keys().filter_map(|path| boxes.ids.get(path).map(|mailbox_id| {
            (path.clone(), mailvault_core::imap::NativeHeaderIdentity::new(cfg,
                account_id, path, Some(1)).with_jmap_mailbox(mailbox_id))
        })).collect()
    } else { Vec::new() };
    let hash = strict.then(|| mailvault_core::bulk_worker::origin_hash(cfg));
    bump(state, account_id, &touched, stamp, hash.clone(), owner_targets.clone()).await?;
    let (aid, ja) = (account_id.to_string(), jmap_account);
    custody_write(state, stamp, hash, move |c| {
        check_owner_targets(c, &aid, &owner_targets)?;
        JmapMeta::set_email_state(c, &aid, &ja, &new_state)
    }).await?;
    Ok(Run { touched, requested })
}

#[cfg(test)]
pub(crate) mod source_write_test_pause {
    use super::DaemonState;
    use std::sync::{Arc, Mutex, OnceLock};
    use tokio::sync::oneshot;

    struct Gate {
        state: usize,
        phase: &'static str,
        entered: oneshot::Sender<()>,
        release: oneshot::Receiver<()>,
    }
    static GATE: OnceLock<Mutex<Option<Gate>>> = OnceLock::new();

    pub(crate) fn install(state: &Arc<DaemonState>, phase: &'static str)
        -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let slot = GATE.get_or_init(|| Mutex::new(None));
        let mut guard = slot.lock().unwrap_or_else(|error| error.into_inner());
        assert!(guard.is_none(), "one held original-bound JMAP write at a time");
        *guard = Some(Gate { state: Arc::as_ptr(state) as usize, phase,
            entered: entered_tx, release: release_rx });
        (entered_rx, release_tx)
    }

    pub(crate) async fn before_write(state: &Arc<DaemonState>, phase: &'static str) {
        let slot = GATE.get_or_init(|| Mutex::new(None));
        let gate = {
            let mut guard = slot.lock().unwrap_or_else(|error| error.into_inner());
            if guard.as_ref().is_some_and(|gate|
                gate.state == Arc::as_ptr(state) as usize && gate.phase == phase) {
                guard.take()
            } else { None }
        };
        if let Some(gate) = gate {
            let _ = gate.entered.send(());
            let _ = gate.release.await;
        }
    }
}

#[cfg(test)]
mod delta_test_pause {
    use super::DaemonState;
    use std::sync::{Arc, Mutex, OnceLock};
    use tokio::sync::oneshot;

    struct Gate {
        state: usize,
        entered: oneshot::Sender<()>,
        release: oneshot::Receiver<()>,
    }

    static GATE: OnceLock<Mutex<Option<Gate>>> = OnceLock::new();

    pub(super) fn install(state: &Arc<DaemonState>) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let slot = GATE.get_or_init(|| Mutex::new(None));
        let mut guard = slot.lock().unwrap_or_else(|error| error.into_inner());
        assert!(guard.is_none(), "one held JMAP delta at a time");
        *guard = Some(Gate { state: Arc::as_ptr(state) as usize,
            entered: entered_tx, release: release_rx });
        (entered_rx, release_tx)
    }

    pub(super) async fn before_state_write(state: &Arc<DaemonState>) {
        let slot = GATE.get_or_init(|| Mutex::new(None));
        let pause = {
            let mut guard = slot.lock().unwrap_or_else(|error| error.into_inner());
            if guard.as_ref().is_some_and(|gate| gate.state == Arc::as_ptr(state) as usize) {
                guard.take()
            } else { None }
        };
        if let Some(gate) = pause {
            let _ = gate.entered.send(());
            let _ = gate.release.await;
        }
    }
}

/// `wanted`'s path in this account and its server count: the path itself,
/// else the mailbox whose role it names ("Sent" is role sent), as the IMAP
/// sync resolves a generic name.
fn resolve(boxes: &Mailboxes, wanted: &str) -> Option<(String, u32, String)> {
    let path = if boxes.ids.contains_key(wanted) {
        wanted.to_string()
    } else {
        let role = wanted.trim();
        let id = &boxes.list.iter().find(|m| m.role.as_deref().is_some_and(|r| r.eq_ignore_ascii_case(role)))?.id;
        boxes.ids.iter().find(|(_, v)| *v == id)?.0.clone()
    };
    let id = boxes.ids.get(&path)?;
    let total = boxes.list.iter().find(|m| &m.id == id).map_or(0, |m| m.total_emails);
    Some((path, total, id.clone()))
}

/// `f` on the custody connection, on a blocking thread.
async fn custody_read<T: Send + 'static>(
    state: &Arc<DaemonState>,
    f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let st = Arc::clone(state);
    blocking(move || crate::custody::with_conn(&st, f)).await?
}

/// `custody_read` for an original-stamp write: under the vault gate, so a
/// vault close drains it and a retired account cannot publish after a wait.
async fn custody_write<T: Send + 'static>(
    state: &Arc<DaemonState>,
    stamp: &AccountStamp,
    strict_hash: Option<String>,
    f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let st = Arc::clone(state);
    let original = stamp.clone();
    blocking(move || {
        let _lease = strict_hash.as_ref().map(|hash|
            crate::sync_observation::source_lease_waiting(&st, &original, hash)).transpose()?;
        let _permit = st.account_lifecycle.try_commit(std::slice::from_ref(&original))
            .map_err(|_| "errors.keychainBusy".to_owned())?;
        with_vault_write(&st, |_| crate::custody::with_conn(&st, f))
    }).await?
}

/// Every mailbox of the account with a header cache: a meta row (a synced
/// folder, even an empty one) or header rows. One index seek per mailbox.
pub(crate) async fn cached_mailboxes(state: &Arc<DaemonState>, account_id: &str) -> Result<HashSet<String>, String> {
    let aid = account_id.to_string();
    custody_read(state, move |c| {
        let mut out: HashSet<String> = cache::mailboxes_with_meta(c, &aid)?.into_iter().collect();
        let mut after: Option<String> = None;
        while let Some(path) = cache::next_mailbox_with_headers(c, &aid, after.as_deref())? {
            out.insert(path.clone());
            after = Some(path);
        }
        Ok(out)
    })
    .await
}

async fn load_ledger(state: &Arc<DaemonState>, account_id: &str, path: &str) -> Result<Ledger, String> {
    let file = jmap_ledger_path(&vault_root(state)?, account_id, path);
    blocking(move || graph_ledger::load(&file)).await?
}

fn email_id(email: &Value) -> String {
    email["id"].as_str().unwrap_or_default().to_string()
}

/// A delivery: new this delta (`created`), into the inbox or a user folder
/// (no role), not a draft, and not put there by this daemon (`is_own`).
fn is_arrival(email: &Value, id: &str, role: Option<&str>, created: &HashSet<&str>, own: bool) -> bool {
    let inbox_or_folder = role.is_none() || role.is_some_and(|r| r.eq_ignore_ascii_case("inbox"));
    let draft = email["keywords"]
        .as_object()
        .is_some_and(|k| k.iter().any(|(name, on)| name.eq_ignore_ascii_case("$draft") && on.as_bool() == Some(true)));
    created.contains(id) && inbox_or_folder && !draft && !own
}

/// Every mailbox as (path, id, role), the inbox first: an email that lands in
/// the inbox and a folder at once is announced once, as an inbox arrival.
fn by_priority(boxes: &Mailboxes) -> Vec<(String, String, Option<String>)> {
    let role_of: HashMap<&str, Option<String>> = boxes.list.iter().map(|m| (m.id.as_str(), m.role.clone())).collect();
    let mut out: Vec<(String, String, Option<String>)> = boxes
        .ids
        .iter()
        .map(|(path, id)| (path.clone(), id.clone(), role_of.get(id.as_str()).cloned().flatten()))
        .collect();
    out.sort_by_key(|(path, _, role)| (!role.as_deref().is_some_and(|r| r.eq_ignore_ascii_case("inbox")), path.clone()));
    out
}

/// The delta, every tracked mailbox. `notFound` ids count as destroyed.
#[allow(clippy::too_many_arguments)]
async fn apply_delta(
    state: &Arc<DaemonState>,
    engine: &SyncEngine,
    acct: &AccountJmap,
    cfg: &ImapConfig,
    account_id: &str,
    boxes: &Mailboxes,
    cached: &HashSet<String>,
    changes: &EmailChanges,
    touched: &mut BTreeMap<String, Touch>,
    stamp: &AccountStamp,
    strict: bool,
) -> Result<(), String> {
    let mut seeds = HashMap::new();
    for path in cached {
        let Some(mailbox_id) = boxes.ids.get(path) else { continue };
        let io = engine.cache_ctx_with_stamp(account_id, path, Ok(stamp.clone())).for_jmap_source(cfg, mailbox_id);
        seeds.insert(path.clone(), engine.prepare_native_seed(&io, cfg).await?);
    }
    let wanted: Vec<String> = changes.created.iter().chain(&changes.updated).cloned().collect();
    let got: EmailsGot = if wanted.is_empty() {
        EmailsGot::default()
    } else {
        acct.client.get_emails(&wanted, HEADER_PROPS).await.map_err(|e| e.to_string())?
    };
    #[cfg(test)]
    source_write_test_pause::before_write(state, "delta-get").await;
    let mut gone: HashSet<String> = changes.destroyed.iter().cloned().collect();
    gone.extend(got.not_found);
    let mut emails = got.list;
    if emails.is_empty() && gone.is_empty() {
        return Ok(());
    }
    // Oldest first: the uids one delta issues follow arrival, as a listing's do.
    emails.sort_by_key(|e| (e["receivedAt"].as_str().unwrap_or_default().to_string(), email_id(e)));
    let created: HashSet<&str> = changes.created.iter().map(String::as_str).collect();
    let mut announced: HashSet<String> = HashSet::new();
    for (path, mailbox_id, role) in by_priority(boxes) {
        let is_cached = cached.contains(&path);
        let ledger = load_ledger(state, account_id, &path).await?;
        if !is_cached && ledger.is_empty() {
            continue;
        }
        let here = Here { path: &path, mailbox_id: &mailbox_id, role: role.as_deref(), cached: is_cached };
        let touch = apply_to_mailbox(state, engine, acct, cfg, account_id, &here, ledger, &emails, &gone, &created, &mut announced, seeds.get(&path), stamp, strict).await?;
        let entry = touched.entry(path.clone()).or_default();
        entry.written += touch.written;
        entry.arrival_uids.extend(touch.arrival_uids);
        entry.flags += touch.flags;
        entry.uids.extend(touch.uids);
    }
    Ok(())
}

/// The mailbox `apply_to_mailbox` works on.
struct Here<'a> {
    path: &'a str,
    mailbox_id: &'a str,
    role: Option<&'a str>,
    cached: bool,
}

/// The delta in one tracked mailbox:
/// 1. A member with nothing here yet (no header row in a cached mailbox, no
///    ledger uid in one tracked by its ledger alone) gets its uid from the
///    ledger (an id seen before keeps its uid) and, when cached, a header row.
/// 2. A header row whose email is destroyed or left the mailbox is removed;
///    the ledger row stays. In a mailbox tracked by its ledger alone, a
///    destroyed email's uid moves the counter; an email that left does not
///    (the ledger cannot tell when it left, and would move it on every later
///    change to that email).
/// 3. A cached row whose flags differ from the keywords is patched. In a
///    mailbox tracked by its ledger alone, every changed member moves the
///    counter: `imap_fetch_changed_flags` answers its flags.
#[allow(clippy::too_many_arguments)]
async fn apply_to_mailbox(
    state: &Arc<DaemonState>,
    engine: &SyncEngine,
    acct: &AccountJmap,
    cfg: &ImapConfig,
    account_id: &str,
    here: &Here<'_>,
    ledger: Ledger,
    emails: &[Value],
    gone: &HashSet<String>,
    created: &HashSet<&str>,
    announced: &mut HashSet<String>,
    seed: Option<&crate::sync_engine::NativeBatchSeed>,
    stamp: &AccountStamp,
    strict: bool,
) -> Result<Touch, String> {
    // id -> uid as the ledger issued it before this run (the lower uid of a
    // duplicate, as `graph_ledger::allocate` resolves one).
    let mut uid_of: HashMap<String, u32> = HashMap::new();
    for (uid, id) in ledger {
        uid_of.entry(id).or_insert(uid);
    }
    let by_id: HashMap<String, &Value> = emails.iter().map(|e| (email_id(e), e)).collect();
    let named: Vec<(String, u32)> = by_id
        .keys()
        .chain(gone.iter())
        .filter_map(|id| uid_of.get(id).map(|uid| (id.clone(), *uid)))
        .collect();
    // The header rows those uids have here, with their flags.
    let rows: HashMap<u32, BTreeSet<String>> = if here.cached && !named.is_empty() {
        let (aid, mb) = (account_id.to_string(), here.path.to_string());
        let uids: Vec<u32> = named.iter().map(|(_, uid)| *uid).collect();
        custody_read(state, move |c| cache::load_by_uids(c, &aid, &mb, &uids))
            .await?
            .into_iter()
            .filter_map(|row| {
                let uid = row["uid"].as_u64().and_then(|u| u32::try_from(u).ok())?;
                let flags = row["flags"]
                    .as_array()
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                Some((uid, flags))
            })
            .collect()
    } else {
        HashMap::new()
    };
    let io = engine.cache_ctx_with_stamp(account_id, here.path, Ok(stamp.clone()))
        .for_jmap_source(cfg, here.mailbox_id).strict_origin(strict);
    let io = if strict {
        match seed { Some(seed) => io.expect_native_seed(seed), None => io }
    } else { io };
    let mut touch = Touch::default();

    // 1. New here.
    let fresh: Vec<&Value> = emails
        .iter()
        .filter(|e| in_mailbox(e, here.mailbox_id))
        .filter(|e| match uid_of.get(&email_id(e)) {
            None => true,
            Some(uid) => here.cached && !rows.contains_key(uid),
        })
        .collect();
    if !fresh.is_empty() {
        let ids: Vec<String> = fresh.iter().map(|e| email_id(e)).collect();
        let uids = if strict {
            let target = mailvault_core::imap::NativeHeaderIdentity::new(cfg, account_id, here.path, Some(1))
                .with_jmap_mailbox(here.mailbox_id);
            let expected = seed.map(|seed| seed.expected_owner()).transpose()?.flatten();
            acct.ids_to_uids_strict(state, stamp.clone(), account_id, here.path, &ids,
                &mailvault_core::bulk_worker::origin_hash(cfg), expected, target, None).await?
        } else {
            acct.ids_to_uids(state, stamp.clone(), account_id, here.path, &ids).await?
        };
        let mut headers: Vec<EmailHeader> = Vec::new();
        for (email, uid) in fresh.iter().zip(uids) {
            let id = email_id(email);
            let own = state.jmap.is_own(cfg, &id);
            if is_arrival(email, &id, here.role, created, own) && announced.insert(id) {
                touch.arrival_uids.push(uid);
            }
            touch.uids.insert(uid);
            if here.cached {
                headers.push(to_header(email, uid));
            }
        }
        touch.written = headers.len();
        if !headers.is_empty() {
            let seed = seed.ok_or("errors.bulkIdentityUncertain")?.clone();
            cache_step(state, &io, cfg, strict, move |io| io.write_bound_headers(&headers, &seed, Some(1))).await?;
        }
    }

    // 2 and 3. Known here.
    let mut removed: Vec<u32> = Vec::new();
    let mut patches: Vec<(u32, Vec<String>)> = Vec::new();
    for (id, uid) in &named {
        let email = by_id.get(id).copied();
        let member = email.is_some_and(|e| in_mailbox(e, here.mailbox_id));
        if !here.cached {
            if gone.contains(id) || member {
                touch.uids.insert(*uid);
            }
            continue;
        }
        if !member {
            if rows.contains_key(uid) {
                removed.push(*uid);
            }
            continue;
        }
        let (Some(email), Some(held)) = (email, rows.get(uid)) else { continue };
        let flags = keywords_to_flags(&email["keywords"]);
        if flags.iter().cloned().collect::<BTreeSet<String>>() != *held {
            patches.push((*uid, flags));
        }
    }
    if !removed.is_empty() {
        let uids = removed.clone();
        cache_step(state, &io, cfg, strict, move |io| io.remove(&uids)).await?;
        touch.uids.extend(removed);
    }
    if !patches.is_empty() {
        touch.uids.extend(patches.iter().map(|(uid, _)| *uid));
        touch.flags = cache_step(state, &io, cfg, strict, move |io| io.patch_flags(&patches)).await?;
    }
    Ok(touch)
}

/// A mailbox's header rows from the server's newest `COLD_PAGE`, and the
/// cached rows whose email is no longer here taken away. Uids come from the
/// ledger (an id it knows keeps its uid); `cur/` and the ledger lose nothing.
async fn rebuild(
    state: &Arc<DaemonState>,
    engine: &SyncEngine,
    acct: &AccountJmap,
    cfg: &ImapConfig,
    account_id: &str,
    boxes: &Mailboxes,
    path: &str,
    touched: &mut BTreeMap<String, Touch>,
    stamp: &AccountStamp,
    strict: bool,
) -> Result<(), String> {
    let mailbox_id = boxes.ids.get(path).cloned().ok_or_else(|| format!("E_JMAP_PROTOCOL: no mailbox {path}"))?;
    let io = engine.cache_ctx_with_stamp(account_id, path, Ok(stamp.clone()))
        .for_jmap_source(cfg, &mailbox_id).strict_origin(strict);
    let seed = engine.prepare_native_seed(&io, cfg).await?;
    let io = if strict { io.expect_native_seed(&seed) } else { io };
    let (ids, _) = acct.client.query_mailbox(&mailbox_id, 0, COLD_PAGE).await.map_err(|e| e.to_string())?;
    // A page lists newest first; the ledger takes it oldest first, so the
    // uids one listing issues follow arrival.
    let oldest_first: Vec<String> = ids.iter().rev().cloned().collect();
    let uids = if strict {
        acct.ids_to_uids_strict(state, stamp.clone(), account_id, path, &oldest_first,
            &mailvault_core::bulk_worker::origin_hash(cfg), seed.expected_owner()?,
            seed.identity().clone(), None).await?
    } else {
        acct.ids_to_uids(state, stamp.clone(), account_id, path, &oldest_first).await?
    };
    let uid_of: HashMap<String, u32> = oldest_first.into_iter().zip(uids).collect();
    let got = if ids.is_empty() {
        Vec::new()
    } else {
        acct.client.get_emails(&ids, HEADER_PROPS).await.map_err(|e| e.to_string())?.list
    };
    let headers: Vec<EmailHeader> = got
        .iter()
        .filter(|e| in_mailbox(e, &mailbox_id))
        .filter_map(|e| Some(to_header(e, *uid_of.get(e["id"].as_str()?)?)))
        .collect();
    let listed: BTreeSet<u32> = headers.iter().map(|h| h.uid).collect();
    let held = cache_io(&io, |io| Ok(io.cached_uids())).await?;
    let older: Vec<u32> = held.into_iter().filter(|uid| !listed.contains(uid)).collect();
    // Rows the page does not name stay while their email is still here: one
    // `Email/get` re-checks them (`uid_to_id` with `recheck`). Never the page
    // alone: the app pages older mail into the same cache.
    let stale: Vec<u32> = if older.is_empty() {
        Vec::new()
    } else {
        acct.uid_to_id(state, account_id, path, &older, true)
            .await?
            .into_iter()
            .filter(|(_, id)| id.is_none())
            .map(|(uid, _)| uid)
            .collect()
    };
    let written = headers.len();
    cache_step(state, &io, cfg, strict, move |io| io.write_bound_headers(&headers, &seed, Some(1))).await?;
    if !stale.is_empty() {
        let uids = stale.clone();
        cache_step(state, &io, cfg, strict, move |io| io.remove(&uids)).await?;
    }
    let touch = touched.entry(path.to_string()).or_default();
    touch.written += written;
    touch.uids.extend(listed);
    touch.uids.extend(stale);
    Ok(())
}

fn check_owner_targets(c: &Connection, account_id: &str,
    targets: &[(String, mailvault_core::imap::NativeHeaderIdentity)]) -> Result<(), String> {
    for (path, target) in targets {
        let current = cache::native_identity(c, account_id, path)?;
        if current.as_ref().is_some_and(|owner| owner != target) {
            return Err("errors.bulkIdentityChanged".into());
        }
    }
    Ok(())
}

/// `JmapMeta::bump` for every mailbox the run changed, in one custody step.
async fn bump(state: &Arc<DaemonState>, account_id: &str, touched: &BTreeMap<String, Touch>, stamp: &AccountStamp,
    strict_hash: Option<String>, owner_targets: Vec<(String, mailvault_core::imap::NativeHeaderIdentity)>) -> Result<(), String> {
    let work: Vec<(String, Vec<u32>)> = touched
        .iter()
        .filter(|(_, t)| !t.uids.is_empty())
        .map(|(path, t)| (path.clone(), t.uids.iter().copied().collect()))
        .collect();
    if work.is_empty() {
        return Ok(());
    }
    let aid = account_id.to_string();
    custody_write(state, stamp, strict_hash, move |c| {
        check_owner_targets(c, &aid, &owner_targets)?;
        for (path, uids) in &work {
            JmapMeta::bump(c, &aid, path, uids)?;
        }
        Ok(())
    })
    .await
}

/// The requested mailbox's cache meta, as the IMAP sync writes it: the server
/// count, `uidValidity` 1 (ledger uids are never renumbered), the ledger's
/// `uidNext` and the mailbox's counter, so `syncProbe.js` compares them like
/// for like with `imap_check_mailbox_status`.
async fn write_meta(state: &Arc<DaemonState>, engine: &SyncEngine, config: &ImapConfig, account_id: &str, path: &str, mailbox_id: &str, total: u32, stamp: &AccountStamp, strict: bool) -> Result<(), String> {
    let ledger = load_ledger(state, account_id, path).await?;
    let uid_next = ledger.keys().next_back().map_or(1, |uid| uid.saturating_add(1));
    let (aid, mb) = (account_id.to_string(), path.to_string());
    let modseq = custody_read(state, move |c| Ok(JmapMeta::modseq(c, &aid, &mb))).await?;
    let io = engine.cache_ctx_with_stamp(account_id, path, Ok(stamp.clone()))
        .for_jmap_source(config, mailbox_id).strict_origin(strict);
    let identity = mailvault_core::imap::NativeHeaderIdentity::new(config, account_id, path, Some(1)).with_jmap_mailbox(mailbox_id);
    let seed = engine.prepare_native_seed(&io, config).await?;
    if strict && seed.expected_owner()?.as_ref().is_some_and(|owner| owner != &identity) {
        return Err("errors.bulkIdentityChanged".into());
    }
    let io = if strict { io.expect_native_seed(&seed) } else { io };
    cache_step(state, &io, config, strict, move |io| io.write_meta_for(total, Some(1), Some(uid_next), Some(modseq), None, Some(total), Some(&identity))).await
}

#[cfg(test)]
mod tests {
    use crate::handlers::common::vault_root;
    use crate::jmap_sessions::{jmap_ledger_path, JmapMeta};
    use crate::state::DaemonState;
    use crate::sync_engine::{SyncAccount, SyncResult};
    use mailvault_core::custody::cache;
    use mailvault_core::graph_ledger;
    use mailvault_core::jmap::ImportResult;
    use mock_jmap::{Fault, Limits, MockJmap, Scenario, ScenarioAccount, ScenarioEmail, ScenarioMailbox};
    use serde_json::{json, Value};
    use std::collections::BTreeMap;
    use std::sync::Arc;

    // ── helpers ────────────────────────────────────────────────────────────

    /// A plain message with a Message-ID of `<{id}@x>`.
    fn email(id: &str, subject: &str, received_at: &str) -> ScenarioEmail {
        ScenarioEmail {
            id: id.into(),
            raw: format!("Message-ID: <{id}@x>\r\nSubject: {subject}\r\n\r\nbody of {subject}"),
            keywords: vec![],
            received_at: received_at.into(),
            also_in: vec![],
        }
    }

    /// One account: Inbox (e1 seen, e2), Work (e1 as a second label), Sent
    /// (role sent, empty), Trash. Also lets this process send credentials to
    /// the mock's loopback http.
    fn scenario() -> Scenario {
        mailvault_core::jmap::base::allow_loopback_for_tests();
        let mut e1 = email("e1", "one", "2026-10-01T10:00:00Z");
        e1.keywords = vec!["$seen".into()];
        e1.also_in = vec!["mb-work".into()];
        let e2 = email("e2", "two", "2026-10-02T10:00:00Z");
        let mailbox = |id: &str, name: &str, role: Option<&str>, emails: Vec<ScenarioEmail>| ScenarioMailbox {
            id: id.into(),
            name: name.into(),
            parent_id: None,
            role: role.map(str::to_string),
            emails,
        };
        Scenario {
            accounts: vec![ScenarioAccount {
                username: "alice@example.test".into(),
                password: "pw".into(),
                token: Some("tok".into()),
                identities: vec![("alice@example.test".into(), "Alice".into())],
                mailboxes: vec![
                    mailbox("mb-inbox", "Inbox", Some("inbox"), vec![e1, e2]),
                    mailbox("mb-work", "Work", None, vec![]),
                    mailbox("mb-sent", "Sent", Some("sent"), vec![]),
                    mailbox("mb-trash", "Trash", Some("trash"), vec![]),
                ],
            }],
            faults: vec![],
            limits: Limits::default(),
        }
    }

    /// The JMAP account as the app sends it (Basic: the address + "pw").
    fn account_json(m: &MockJmap) -> Value {
        json!({
            "id": "acct-1",
            "email": "alice@example.test",
            "authType": "password",
            "jmapSessionUrl": m.session_url(),
            "jmapAuth": "basic",
            "password": "pw",
            "imapHost": "127.0.0.1",
        })
    }

    fn sync_account(config: Value) -> SyncAccount {
        serde_json::from_value(json!({"id": "acct-1", "email": "alice@example.test", "imapConfig": config})).unwrap()
    }

    /// A daemon state on a scratch vault (vault root = data dir), and the mock.
    async fn setup() -> (tempfile::TempDir, Arc<DaemonState>, MockJmap, SyncAccount) {
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(dir.path().to_path_buf(), dir.path().to_path_buf(), true);
        std::fs::write(dir.path().join("accounts.json"), r#"[{"id":"acct-1"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&state.app_dir)).unwrap());
        let m = MockJmap::start(scenario());
        let account = sync_account(account_json(&m));
        (dir, state, m, account)
    }

    /// A local port that counts as an IMAP server: anything that dials
    /// `imapHost:imapPort` lands in its backlog.
    fn imap_trap() -> (std::net::TcpListener, u16) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        (listener, port)
    }

    async fn sync(state: &Arc<DaemonState>, account: &SyncAccount, mailbox: &str) -> SyncResult {
        let r = state.sync_engine.sync_account(account, mailbox).await;
        assert!(r.success, "sync {mailbox}: {:?}", r.error);
        r
    }

    /// The mailbox's header rows, by uid.
    fn rows(state: &Arc<DaemonState>, mailbox: &str) -> BTreeMap<u32, Value> {
        crate::custody::with_conn(state, |c| cache::all_headers(c, "acct-1", mailbox))
            .unwrap()
            .into_iter()
            .map(|row| (row["uid"].as_u64().unwrap() as u32, row))
            .collect()
    }

    fn ledger(state: &Arc<DaemonState>, mailbox: &str) -> graph_ledger::Ledger {
        graph_ledger::load(&jmap_ledger_path(&vault_root(state).unwrap(), "acct-1", mailbox)).unwrap()
    }

    fn uid_of(state: &Arc<DaemonState>, mailbox: &str, id: &str) -> u32 {
        ledger(state, mailbox).into_iter().find(|(_, v)| v == id).map(|(uid, _)| uid).unwrap()
    }

    /// Write a vault copy of `uid` by hand, as an opened message leaves one.
    fn vault_file(state: &Arc<DaemonState>, mailbox: &str, uid: u32) -> std::path::PathBuf {
        let cur = mailvault_core::vault_files::cur_path(&vault_root(state).unwrap(), "acct-1", mailbox);
        std::fs::create_dir_all(&cur).unwrap();
        let file = cur.join(format!("{uid}:2,S.eml"));
        std::fs::write(&file, b"Message-ID: <e1@x>\r\n\r\nkept").unwrap();
        file
    }

    // ── the brief's list ───────────────────────────────────────────────────

    #[tokio::test]
    async fn cold_sync_fills_only_the_requested_mailbox_without_announcing() {
        let (_dir, state, m, _) = setup().await;
        // The JMAP sync never reaches the IMAP pool: `imapHost:imapPort` is a
        // trap that must stay untouched.
        let (trap, port) = imap_trap();
        let mut config = account_json(&m);
        config["imapPort"] = json!(port);
        let account = sync_account(config);
        let gen0 = state.sync_engine.change_gen();
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.arrivals, 0, "a cold fill is a backfill");
        assert_eq!(r.new_emails, 2);
        assert_eq!(r.total_emails, 2);
        assert_eq!(r.mailbox, "INBOX");
        let inbox = rows(&state, "INBOX");
        assert_eq!(inbox.len(), 2);
        let identity = crate::custody::with_conn(&state, |c| cache::native_identity(c, "acct-1", "INBOX")).unwrap().unwrap();
        assert_eq!(identity.jmap_mailbox_id.as_deref(), Some("mb-inbox"));
        assert_eq!(inbox[&uid_of(&state, "INBOX", "e1")]["messageId"], json!("<e1@x>"));
        let (work_rows, work_meta, stored) = crate::custody::with_conn(&state, |c| {
            Ok((
                cache::count(c, "acct-1", "Work")?,
                cache::load_meta(c, "acct-1", "Work")?,
                JmapMeta::email_state(c, "acct-1", "acc1"),
            ))
        })
        .unwrap();
        assert_eq!((work_rows, work_meta), (0, None), "Work has no header cache");
        assert!(stored.is_some(), "the account's Email state is stored");
        let (_, records) = state.sync_engine.wait_changes(gen0, 0).await;
        assert!(records.iter().all(|r| r.new_emails == 0), "nothing announced: {records:?}");
        assert!(trap.accept().is_err(), "no IMAP dial");
    }

    #[tokio::test]
    async fn delta_sync_announces_new_arrival_once() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let gen0 = state.sync_engine.change_gen();
        m.mutate(|s| s.add_email("acc1", "mb-inbox", email("e9", "nine", "2026-10-04T10:00:00Z")));
        let r = sync(&state, &account, "INBOX").await;
        let e9 = uid_of(&state, "INBOX", "e9");
        assert_eq!((r.arrivals, r.new_emails, r.arrival_uids.clone()), (1, 1, vec![e9]));
        assert_eq!(rows(&state, "INBOX")[&e9]["messageId"], json!("<e9@x>"));
        let (_, records) = state.sync_engine.wait_changes(gen0, 0).await;
        assert_eq!(records.len(), 1, "{records:?}");
        assert_eq!((records[0].mailbox.as_str(), records[0].new_emails), ("INBOX", 1));
        let again = sync(&state, &account, "INBOX").await;
        assert_eq!((again.arrivals, again.new_emails), (0, 0));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_inbox_and_sent_syncs_apply_the_delta_once() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        sync(&state, &account, "Sent").await;
        let gen0 = state.sync_engine.change_gen();
        m.mutate(|s| s.add_email("acc1", "mb-inbox", email("e9", "nine", "2026-10-04T10:00:00Z")));
        let (a, b) = tokio::join!(
            state.sync_engine.sync_account(&account, "INBOX"),
            state.sync_engine.sync_account(&account, "Sent"),
        );
        assert!(a.success && b.success, "{:?} {:?}", a.error, b.error);
        let (_, records) = state.sync_engine.wait_changes(gen0, 0).await;
        let announced: Vec<_> = records.iter().filter(|r| r.new_emails > 0).collect();
        assert_eq!(announced.len(), 1, "{records:?}");
        assert_eq!((announced[0].mailbox.as_str(), announced[0].new_emails), ("INBOX", 1));
        assert_eq!(rows(&state, "INBOX").values().filter(|r| r["messageId"] == json!("<e9@x>")).count(), 1);
    }

    #[tokio::test]
    async fn own_imports_are_not_arrivals() {
        let (_dir, state, _m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let gen0 = state.sync_engine.change_gen();
        let raw = b"Message-ID: <mine@x>\r\nSubject: mine\r\n\r\nbody";
        let imported = state.jmap.import_raw(&account.imap_config, raw, "mb-inbox", &["$seen".to_string()], None).await.unwrap();
        let ImportResult::Created(imported) = imported else { panic!("expected a new email, got {imported:?}") };
        assert!(state.jmap.is_own(&account.imap_config, &imported.id));
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!((r.arrivals, r.new_emails), (0, 1), "written, not announced");
        assert!(rows(&state, "INBOX").values().any(|row| row["messageId"] == json!("<mine@x>")));
        let (_, records) = state.sync_engine.wait_changes(gen0, 0).await;
        assert!(records.iter().all(|r| r.new_emails == 0), "{records:?}");
    }

    #[tokio::test]
    async fn removing_label_drops_only_that_mailbox_row() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        sync(&state, &account, "Work").await;
        let (inbox_uid, work_uid) = (uid_of(&state, "INBOX", "e1"), uid_of(&state, "Work", "e1"));
        assert!(rows(&state, "Work").contains_key(&work_uid), "Work's first fill");
        m.mutate(|s| s.remove_from_mailbox("acc1", "e1", "mb-work"));
        sync(&state, &account, "INBOX").await;
        assert!(!rows(&state, "Work").contains_key(&work_uid), "the Work row is gone");
        assert_eq!(ledger(&state, "Work").get(&work_uid).map(String::as_str), Some("e1"), "its ledger row stays");
        assert!(rows(&state, "INBOX").contains_key(&inbox_uid), "INBOX keeps e1");
        m.mutate(|s| s.add_to_mailbox("acc1", "e1", "mb-work"));
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.arrivals, 0, "a label added back is not a delivery");
        assert_eq!(rows(&state, "Work")[&work_uid]["messageId"], json!("<e1@x>"), "the same Work uid as before");
    }

    #[tokio::test]
    async fn keyword_change_patches_flags() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let e1 = uid_of(&state, "INBOX", "e1");
        m.mutate(|s| s.set_keywords("acc1", "e1", &["$seen", "$flagged"]));
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.updated_flags, 1);
        let flags = rows(&state, "INBOX")[&e1]["flags"].clone();
        assert!(flags.as_array().unwrap().contains(&json!("\\Flagged")), "{flags}");
        assert!(flags.as_array().unwrap().contains(&json!("\\Seen")), "{flags}");
    }

    #[tokio::test]
    async fn cannot_calculate_changes_rebuilds_without_touching_vault_files() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let e1 = uid_of(&state, "INBOX", "e1");
        let file = vault_file(&state, "INBOX", e1);
        m.mutate(|s| {
            s.add_email("acc1", "mb-inbox", email("e9", "nine", "2026-10-04T10:00:00Z"));
            s.faults.push(Fault::CannotCalculateChanges);
        });
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.arrivals, 0, "a rebuild announces nothing");
        assert!(file.exists(), "the vault copy is untouched");
        assert_eq!(uid_of(&state, "INBOX", "e1"), e1, "e1 keeps its uid");
        let inbox = rows(&state, "INBOX");
        assert!(inbox.contains_key(&e1), "{inbox:?}");
        assert!(inbox.contains_key(&uid_of(&state, "INBOX", "e2")));
        assert!(inbox.contains_key(&uid_of(&state, "INBOX", "e9")), "the rebuild lists what came in");
    }

    #[tokio::test]
    async fn destroyed_email_leaves_vault_copy() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        sync(&state, &account, "Work").await;
        let (e1, work_e1) = (uid_of(&state, "INBOX", "e1"), uid_of(&state, "Work", "e1"));
        let file = vault_file(&state, "INBOX", e1);
        m.mutate(|s| s.destroy_email("acc1", "e1"));
        sync(&state, &account, "INBOX").await;
        assert!(!rows(&state, "INBOX").contains_key(&e1), "INBOX row gone");
        assert!(!rows(&state, "Work").contains_key(&work_e1), "Work row gone");
        assert!(file.exists(), "the vault copy stays");
        assert_eq!(ledger(&state, "INBOX").get(&e1).map(String::as_str), Some("e1"), "the ledger row stays");
    }

    // ── engine wiring ──────────────────────────────────────────────────────

    #[tokio::test]
    async fn jmap_sync_registers_the_session_host_on_443() {
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test_with_probe(
            dir.path().to_path_buf(),
            dir.path().to_path_buf(),
            true,
            Arc::new(|| Box::pin(async { false })),
        );
        state.seed_accounts_for_test(&["acct-1"]);
        assert!(!state.net.note_failure("network is unreachable").await, "the gate is shut");
        let account = sync_account(json!({
            "id": "acct-1",
            "email": "alice@example.test",
            "authType": "password",
            "jmapSessionUrl": "https://jmap.example.test/jmap/session",
            "jmapAuth": "bearer",
            "password": "tok",
            "imapHost": "jmap.example.test",
        }));
        let r = state.sync_engine.sync_account(&account, "INBOX").await;
        assert!(r.offline, "{r:?}");
        assert_eq!(state.net.registered_hosts(), vec![("jmap.example.test".to_string(), 443)]);
    }

    #[tokio::test]
    async fn backfill_never_dials_imap_for_a_jmap_account() {
        let (_dir, state, m, _) = setup().await;
        let (trap, port) = imap_trap();
        let mut config = account_json(&m);
        config["imapPort"] = json!(port);
        let account = sync_account(config);
        // Bounded: without the guard the pool dials the trap and then waits
        // for a greeting that never comes.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), state.sync_engine.backfill_mailbox(&account, "INBOX")).await;
        assert!(trap.accept().is_err(), "no IMAP dial");
        assert!(m.requests().is_empty(), "and nothing over JMAP either");
    }

    /// `imap_check_mailbox_status` through the bridge.
    async fn status(state: &Arc<DaemonState>, m: &MockJmap) -> Value {
        let params = json!({"account": account_json(m), "mailbox": "INBOX"});
        crate::handlers::jmap_bridge::intercept(state, "imap_check_mailbox_status", &json!(1), &params)
            .await
            .expect("intercepted")
            .result
            .expect("a status")
    }

    #[tokio::test]
    async fn status_probe_reuses_the_mailbox_list_while_nothing_changed() {
        let (_dir, state, m, _) = setup().await;
        let first = status(&state, &m).await;
        let gets = m.count_calls("Mailbox/get");
        let second = status(&state, &m).await;
        assert_eq!(first, second);
        assert_eq!(m.count_calls("Mailbox/get"), gets, "no Mailbox/get while nothing changed");
        assert!(m.count_calls("Mailbox/changes") >= 1);
        m.mutate(|s| s.add_email("acc1", "mb-inbox", email("e9", "nine", "2026-10-04T10:00:00Z")));
        let third = status(&state, &m).await;
        assert_eq!(third["exists"], json!(3), "a count that moved is fetched");
    }

    #[tokio::test]
    async fn observed_delta_cannot_write_counter_or_state_after_original_account_retirement() {
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let original = state.account_lifecycle.capture("acct-1").unwrap();
        let before = crate::custody::with_conn(&state, |conn| Ok((
            JmapMeta::modseq(conn, "acct-1", "INBOX"),
            JmapMeta::email_state(conn, "acct-1", "acc1"),
        ))).unwrap();
        m.mutate(|server| server.add_email("acc1", "mb-inbox",
            email("e9", "nine", "2026-10-04T10:00:00Z")));

        // This gate is after the real provider delta and its cache children,
        // immediately before the account-wide counter and state custody writes.
        let (entered, release) = super::delta_test_pause::install(&state);
        let held_state = Arc::clone(&state);
        let config = account.imap_config.clone();
        let held = tokio::spawn(async move {
            super::delta_only_with_stamp(&held_state, &config, "acct-1", &original).await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), entered)
            .await.expect("real JMAP delta must reach the state-write boundary")
            .expect("state-write gate must signal");
        state.account_lifecycle.apply_committed_membership(None,
            &mailvault_core::accounts_doc::MembershipDelta {
                removed: ["acct-1".to_owned()].into(), ..Default::default()
            });
        release.send(()).expect("release the held delta");
        assert!(held.await.unwrap().is_err(), "retired original stamp cannot publish a status");
        let after = crate::custody::with_conn(&state, |conn| Ok((
            JmapMeta::modseq(conn, "acct-1", "INBOX"),
            JmapMeta::email_state(conn, "acct-1", "acc1"),
        ))).unwrap();
        assert_eq!(after, before,
            "retired original stamp must fence both actual JMAP custody publications");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn started_jmap_cache_child_keeps_original_permit_after_waiter_abort() {
        let (_dir, state, _mock, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        let original = state.account_lifecycle.capture("acct-1").unwrap();
        let io = state.sync_engine
            .cache_ctx_with_stamp("acct-1", "INBOX", Ok(original))
            .for_jmap_source(&account.imap_config, "mb-inbox");
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let waiter = tokio::spawn(async move {
            super::cache_io(&io, move |owned| {
                let _actual_child_owner = owned;
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                done_tx.send(()).unwrap();
                Ok(())
            }).await
        });
        tokio::task::spawn_blocking(move ||
            entered_rx.recv_timeout(std::time::Duration::from_secs(5))
        ).await.unwrap().expect("real JMAP cache child must start");
        waiter.abort();
        assert!(waiter.await.is_err(), "only the waiter is cancelled");

        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope {
                ids: ["acct-1".to_owned()].into(), ..Default::default()
            });
        let mut claim = state.account_lifecycle.try_close(lease, "acct-1")
            .expect("Closing claim may start while a local child is held");
        let mut drain = Box::pin(claim.wait_local_until(tokio::time::Instant::now()
            + std::time::Duration::from_secs(5)));
        assert!(futures::poll!(drain.as_mut()).is_pending(),
            "original local permit must keep the actual Closing drain pending");
        release_tx.send(()).unwrap();
        tokio::task::spawn_blocking(move ||
            done_rx.recv_timeout(std::time::Duration::from_secs(5))
        ).await.unwrap().expect("blocking child must finish");
        let drained = tokio::time::timeout(std::time::Duration::from_secs(5), drain)
            .await.expect("Closing must drain after child completion").unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
        assert!(state.account_lifecycle.capture("acct-1").is_err());
    }

    #[tokio::test]
    async fn native_observation_routes_use_jmap_without_an_imap_dial() {
        struct RestoreEnv {
            credentials: Option<std::ffi::OsString>,
            plaintext: Option<std::ffi::OsString>,
        }
        impl Drop for RestoreEnv {
            fn drop(&mut self) {
                match self.credentials.take() {
                    Some(value) => std::env::set_var("MAILVAULT_TEST_CREDENTIALS", value),
                    None => std::env::remove_var("MAILVAULT_TEST_CREDENTIALS"),
                }
                match self.plaintext.take() {
                    Some(value) => std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", value),
                    None => std::env::remove_var("MAILVAULT_IMAP_PLAINTEXT"),
                }
            }
        }
        let _env_lock = crate::credentials::test_env_lock().lock()
            .unwrap_or_else(|error| error.into_inner());
        let _env = RestoreEnv {
            credentials: std::env::var_os("MAILVAULT_TEST_CREDENTIALS"),
            plaintext: std::env::var_os("MAILVAULT_IMAP_PLAINTEXT"),
        };
        let (_dir, state, mock, _) = setup().await;
        let (trap, port) = imap_trap();
        let mut stored = account_json(&mock);
        stored["imapPort"] = json!(port);
        let account = sync_account(stored.clone());
        let mut document_row = stored.clone();
        document_row.as_object_mut().unwrap().remove("password");
        std::fs::write(state.app_dir.join("accounts.json"),
            json!([document_row]).to_string()).unwrap();
        let credentials = state.app_dir.join("credentials.json");
        std::fs::write(&credentials,
            json!({"acct-1": stored.to_string()}).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", credentials);
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        sync(&state, &account, "INBOX").await;

        let probe = crate::handlers::sync_observation::route(&state, "sync.probe",
            json!({"op": "check", "accountId": "acct-1", "mailbox": "INBOX"}), json!(1)).await;
        let decision = probe.result.expect("JMAP observation probe must answer");
        assert_eq!(decision["reason"], json!("modseq-match"));
        assert!(decision["verificationRef"].as_str().is_some());
        let folders = crate::handlers::sync_observation::route(&state, "folders.status",
            json!({"op": "refresh", "accountId": "acct-1", "activeMailbox": "INBOX",
                "mailboxes": [{"path": "INBOX"}, {"path": "Work"}]}), json!(2)).await;
        let rows = folders.result.expect("JMAP folder observation must answer")["rows"]
            .as_array().unwrap().clone();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["path"], json!("Work"));
        assert!(mock.count_calls("Email/changes") > 0,
            "the observation must use the JMAP account delta");
        assert!(trap.accept().is_err(), "no IMAP connection for either JMAP observation");
    }

    /// An arrival in a cached mailbox other than the requested one wakes the
    /// hoarder (Task 9c): one run applies the whole account's delta, and
    /// `handle_sync_now` sees only the requested mailbox's arrivals.
    #[tokio::test]
    async fn jmap_an_arrival_in_any_cached_mailbox_wakes_the_hoarder() {
        use futures::FutureExt;
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        sync(&state, &account, "Work").await;
        let woken = || state.hoarder_worker.notify.notified().now_or_never().is_some();
        let _ = woken();
        let quiet = sync(&state, &account, "INBOX").await;
        assert_eq!(quiet.arrivals, 0);
        assert!(!woken(), "no arrival, no wake");

        m.mutate(|s| s.add_email("acc1", "mb-work", email("e7", "seven", "2026-10-07T10:00:00Z")));
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.arrivals, 0, "nothing arrived in INBOX");
        assert!(woken(), "the Work arrival wakes the hoarder");
    }

    /// Rows written in a cached mailbox other than the requested one wake
    /// Auto Tags (Task 9c): the requested mailbox's `new_emails`, all
    /// `handle_sync_now` and the push see, is 0.
    #[tokio::test]
    async fn jmap_rows_written_in_any_cached_mailbox_wake_auto_tags() {
        use futures::FutureExt;
        let (_dir, state, m, account) = setup().await;
        sync(&state, &account, "INBOX").await;
        sync(&state, &account, "Work").await;
        let woken = || state.auto_tag_worker.notify.notified().now_or_never().is_some();
        let _ = woken();
        let quiet = sync(&state, &account, "INBOX").await;
        assert_eq!(quiet.new_emails, 0);
        assert!(!woken(), "nothing written, no wake");

        m.mutate(|s| s.add_email("acc1", "mb-work", email("e7", "seven", "2026-10-07T10:00:00Z")));
        let r = sync(&state, &account, "INBOX").await;
        assert_eq!(r.new_emails, 0, "nothing written in INBOX");
        assert!(woken(), "the Work row wakes Auto Tags");
    }
}
