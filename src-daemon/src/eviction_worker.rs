//! Eviction worker (Track H, task H3): deletes working-cache copies of mail
//! the account's download mode no longer keeps on this computer (On Demand:
//! all of them; Keep Recent: older than the window; Index Only: once the
//! search index holds the body). Level-triggered like `auto_tag_worker.rs`:
//! every pass re-derives what to delete from the vault, a FRESH server
//! listing and the header cache; nothing is queued. Woken daily and by the
//! `storage.fetch_mode_changed` RPC; never on the click path.
//!
//! A non-archived cache copy can be the LAST copy of a message: a server
//! expunge prunes the header cache, never the `.eml`. So a copy is deleted
//! only when all of these hold, else it stays:
//! - the uid is in a server listing taken in this pass, on the background
//!   lane, under the same UIDVALIDITY the header cache records;
//! - the header cache lists the uid with the file's own Message-ID (the
//!   search index keeps an evicted message's row only while it does);
//! - the copy's CURRENT name carries neither `A` nor `D` (re-read at delete
//!   time by `vault_files::evict_files`), and it is in `cur/`, not `orphaned/`.
//!
//! Any error (settings unreadable, listing failed, header cache unreadable,
//! vault unlistable) evicts nothing in that scope and logs once. Hoarder,
//! Keep Recent with window 0 and hidden accounts evict nothing. Graph
//! accounts are skipped: no Graph listing is built here, so their copies
//! stay.
//!
//! A JMAP account's listing (`jmap_listing`) is the folder's ids from
//! `Email/query` read against its JMAP ledger, never the IMAP pool: a uid is
//! on the server when the ledger names it and that id is in the listing.
//! The ledger is only read: an id it never issued a uid to has no vault copy
//! to evict. Ledger uids are never renumbered, so the generation is 1, the
//! UIDVALIDITY the JMAP sync records.

use crate::credentials;
use crate::handlers::common::{blocking, with_mailbox_write};
use crate::imap::{self, ImapConfig};
use crate::state::DaemonState;
use mailvault_core::custody::cache;
use mailvault_core::fetch_mode::{eviction_plan, FetchMode, FetchPolicy};
use mailvault_core::search_index::text::vault_dir_name;
use mailvault_core::vault_files;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};
#[cfg(test)]
static P2_EVICT_GATES: crate::test_gates::Gates<std::path::PathBuf> = crate::test_gates::Gates::new();
#[cfg(test)]
fn p2_before_evict(path: &std::path::Path) {
    P2_EVICT_GATES.pause(path);
}
#[cfg(test)]
static JUDGED_GATES: crate::test_gates::Gates<std::path::PathBuf> = crate::test_gates::Gates::new();

/// The first pass waits out the launch (sync, backfill, the user's first
/// clicks); a mode change wakes it at once.
const FIRST_PASS_DELAY: Duration = Duration::from_secs(10 * 60);
const PASS_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// Files judged and deleted per `with_mailbox_write`: the mailbox lock and
/// the vault gate are held for one chunk, never a whole large folder, so a
/// click's auto-cache in the same folder waits for at most one chunk.
const CHUNK: usize = 256;
/// How long a downloaded copy is kept before the mode's rule applies to it.
const KEEP_FRESH: Duration = Duration::from_secs(24 * 60 * 60);
/// Ceiling on one folder's uid listing, connect and permit wait included.
const LISTING_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone)]
pub struct EvictionWorkerState {
    pub notify: Arc<tokio::sync::Notify>,
}

impl Default for EvictionWorkerState {
    fn default() -> Self {
        Self { notify: Arc::new(tokio::sync::Notify::new()) }
    }
}

impl EvictionWorkerState {
    /// `storage.fetch_mode_changed`: the app saved a new mode or window.
    pub fn wake(&self) {
        self.notify.notify_one();
    }
}

pub(crate) fn start(state: Arc<DaemonState>) {
    if disabled_by(std::env::var(DISABLE_ENV).ok().as_deref()) {
        info!("[evict] worker not started: {DISABLE_ENV}=1");
        return;
    }
    tokio::spawn(async move { run(state).await });
}

/// Set by the e2e harness (`wdio.conf.js`) for its long-lived daemons: a
/// seeded vault's cache copies must not vanish mid-suite, and the pass's
/// extra `UID FETCH 1:*` must not show up in specs that count commands.
/// Honoured in every build: it can only switch deletion off.
const DISABLE_ENV: &str = "MAILVAULT_DISABLE_EVICTION";

fn disabled_by(value: Option<&str>) -> bool {
    value == Some("1")
}

async fn run(state: Arc<DaemonState>) {
    info!("[evict] worker started");
    let mut wait = FIRST_PASS_DELAY;
    loop {
        // `Notify` keeps one permit, so a wake during a pass runs one more.
        tokio::select! {
            _ = state.eviction_worker.notify.notified() => {}
            _ = tokio::time::sleep(wait) => {}
        }
        wait = PASS_EVERY;
        // Needs no network: parts extracted for On Demand messages kept
        // nowhere on this computer, a day after they were written.
        crate::raw_message::prune_attachment_cache(&state, std::time::SystemTime::now() - Duration::from_secs(24 * 60 * 60)).await;
        // Offline every listing would fail anyway; a blocked keychain would
        // fail every credential read. The credential reads themselves never
        // prompt (`resolve_account_credentials_quiet`).
        if !state.net.is_online() || credentials::GATE.is_blocked() {
            info!("[evict] pass skipped: offline or keychain locked");
            continue;
        }
        sweep(&state).await;
    }
}

/// One pass over every account the header cache knows.
pub(crate) async fn sweep(state: &Arc<DaemonState>) {
    let app_dir = state.app_dir.clone();
    let settings = match blocking(move || crate::handlers::imap::read_settings_state(&app_dir)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) | Err(e) => {
            warn!("[evict] nothing evicted this pass: {e}");
            return;
        }
    };
    let st = Arc::clone(state);
    let rows = match blocking(move || crate::custody::with_conn(&st, |c| cache::mailboxes_with_headers(c, None))).await {
        Ok(Ok(rows)) => rows,
        Ok(Err(e)) | Err(e) => {
            warn!("[evict] nothing evicted this pass: header cache unreadable: {e}");
            return;
        }
    };
    let mut accounts: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (account_id, mailbox) in rows {
        accounts.entry(account_id).or_default().push(mailbox);
    }
    let now = crate::handlers::imap::now_ms();
    for (account_id, mailboxes) in accounts {
        let Ok(stamp) = state.account_lifecycle.capture(&account_id) else { continue };
        // Hidden: no policy at all.
        let Some(policy) = FetchPolicy::from_settings(&settings, &account_id) else { continue };
        if policy.mode == FetchMode::Hoarder || (policy.mode == FetchMode::KeepRecent && policy.window_months == 0) {
            continue;
        }
        // Index Only with no body index evicts nothing: said once per
        // account, before any folder is looked at.
        if policy.mode == FetchMode::IndexOnly {
            if let Err(e) = crate::search_index::indexes_bodies(&state.search_index) {
                info!("[evict] {account_id}: evicted=0 skipped_reason=index_unavailable: {e}");
                continue;
            }
        }
        // Interaction off: a daily background pass must never be what
        // raises the keychain prompt. A locked keychain skips the account.
        let config = match crate::oauth_tokens::resolve(state, &account_id, crate::oauth_tokens::Read::Quiet).await {
            Ok(c) => c,
            Err(e) => {
                warn!("[evict] {account_id}: nothing evicted, credentials unavailable: {e}");
                continue;
            }
        };
        if config.uses_graph() {
            info!("[evict] {account_id}: skipped_reason=graph_account");
            continue;
        }
        // Two server folders filed under one vault folder: a uid would not
        // say which folder's message it is. Keep both.
        let mut per_dir: HashMap<String, usize> = HashMap::new();
        for mailbox in &mailboxes {
            *per_dir.entry(vault_dir_name(mailbox)).or_default() += 1;
        }
        for mailbox in &mailboxes {
            if per_dir[&vault_dir_name(mailbox)] > 1 {
                info!("[evict] {account_id} {mailbox}: evicted=0 skipped_reason=shared_vault_folder");
                continue;
            }
            evict_mailbox_stamped(state, &config, &account_id, mailbox, &policy, now, stamp.clone()).await;
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Outcome {
    pub evicted: usize,
    pub kept: usize,
    pub skipped: Option<String>,
}

/// One mailbox. Logs one `info!` line with what it did and returns it.
pub(crate) async fn evict_mailbox(
    state: &Arc<DaemonState>,
    config: &ImapConfig,
    account_id: &str,
    mailbox: &str,
    policy: &FetchPolicy,
    now_ms: i64,
) -> Outcome {
    let Ok(stamp) = state.account_lifecycle.capture(account_id) else {
        return Outcome { evicted: 0, kept: 0, skipped: Some("errors.keychainBusy".into()) };
    };
    evict_mailbox_stamped(state, config, account_id, mailbox, policy, now_ms, stamp).await
}

async fn evict_mailbox_stamped(
    state: &Arc<DaemonState>,
    config: &ImapConfig,
    account_id: &str,
    mailbox: &str,
    policy: &FetchPolicy,
    now_ms: i64,
    stamp: crate::account_lifecycle::AccountStamp,
) -> Outcome {
    let outcome = evict_mailbox_inner(state, config, account_id, mailbox, policy, now_ms, stamp).await;
    info!(
        "[evict] {account_id} {mailbox}: evicted={} kept={} skipped_reason={}",
        outcome.evicted,
        outcome.kept,
        outcome.skipped.as_deref().unwrap_or("none")
    );
    outcome
}

async fn evict_mailbox_inner(
    state: &Arc<DaemonState>,
    config: &ImapConfig,
    account_id: &str,
    mailbox: &str,
    policy: &FetchPolicy,
    now_ms: i64,
    stamp: crate::account_lifecycle::AccountStamp,
) -> Outcome {
    let skip = |kept: usize, reason: String| Outcome { evicted: 0, kept, skipped: Some(reason) };

    // One listing, with no mailbox lock (opening the folder waits on it):
    // each chunk checks its files against a fresh one under the lock before
    // anything goes.
    let (st, acct, mb) = (Arc::clone(state), account_id.to_string(), mailbox.to_string());
    let listed = blocking(move || crate::handlers::common::vault_root(&st).and_then(|root| vault_files::cache_entries(&root, &acct, &mb))).await;
    let entries = match listed {
        Ok(Ok(entries)) => entries,
        Ok(Err(e)) | Err(e) => return skip(0, format!("vault_unreadable: {e}")),
    };
    // A copy just downloaded stays a day, however old its mail is: reopening it, or its
    // attachments, must not download it again. On Demand promises to keep nothing.
    let day_ago = std::time::UNIX_EPOCH + Duration::from_millis(now_ms.max(0) as u64).saturating_sub(KEEP_FRESH);
    let fresh: HashSet<u32> = entries
        .iter()
        .filter(|e| policy.mode != FetchMode::OnDemand && !e.kept() && e.written_since(day_ago))
        .map(|e| e.uid)
        .collect();
    let mut cache_uids: Vec<u32> = entries
        .iter()
        .filter(|e| !e.kept() && !fresh.contains(&e.uid))
        .map(|e| e.uid)
        .collect();
    cache_uids.sort_unstable();
    cache_uids.dedup();
    if cache_uids.is_empty() {
        return skip(0, "no_cache_copies".into());
    }
    let total = cache_uids.len();

    // Index Only evicts only what the index already holds the body of.
    let indexed = if policy.mode == FetchMode::IndexOnly {
        match crate::search_index::body_indexed_uids(&state.search_index, account_id, mailbox) {
            Ok(uids) => uids,
            Err(e) => return skip(total, format!("index_unavailable: {e}")),
        }
    } else {
        HashSet::new()
    };

    // The fresh listing, on the background lane, with its UIDVALIDITY.
    let listing = if config.uses_jmap() {
        tokio::time::timeout(LISTING_TIMEOUT, jmap_listing(state, config, account_id, mailbox)).await
    } else {
        let mb = mailbox.to_string();
        let fetch = state.imap_pool.run_read(config, false, |mut session| {
            let mb = mb.clone();
            async move {
                let (validity, rows) = imap::search_all_uid_flags_in_generation(&mut session, &mb).await?;
                Ok(((validity, rows.into_iter().map(|(uid, _)| uid).collect::<HashSet<u32>>()), session, Some(mb)))
            }
        });
        tokio::time::timeout(LISTING_TIMEOUT, fetch).await
    };
    let (server_validity, server) = match listing {
        Ok(Ok(listed)) => listed,
        Ok(Err(e)) => return skip(total, format!("server_listing_failed: {e}")),
        Err(_) => return skip(total, "server_listing_timed_out".into()),
    };

    // The header cache's uids must belong to the generation just listed.
    let (st, acct, mb) = (Arc::clone(state), account_id.to_string(), mailbox.to_string());
    let cached_validity = match blocking(move || crate::custody::with_conn(&st, |c| cache::sync_meta(c, &acct, &mb))).await {
        Ok(Ok((validity, _))) => validity,
        Ok(Err(e)) | Err(e) => return skip(total, format!("header_cache_unreadable: {e}")),
    };
    if server_validity.is_none() || server_validity != cached_validity {
        return skip(total, format!("uidvalidity server={server_validity:?} header_cache={cached_validity:?}"));
    }

    #[cfg(test)] p2_before_evict(&state.app_dir);

    let on_server: Vec<u32> = cache_uids.into_iter().filter(|uid| server.contains(uid)).collect();
    // Read and judged here, with no lock: a chunk's hold is a listing and
    // the deletes, not a header read per file.
    let wanted: HashSet<u32> = on_server.iter().copied().collect();
    let judged = match blocking(move || vault_files::judge_copies(&entries, &wanted)).await {
        Ok(judged) => judged,
        Err(e) => return skip(total, format!("vault_unreadable: {e}")),
    };
    #[cfg(test)] JUDGED_GATES.pause(&state.app_dir);
    let mut judged_by_uid: HashMap<u32, Vec<(vault_files::CacheEntry, mailvault_core::fetch_mode::CachedCopy)>> = HashMap::new();
    for (entry, copy) in judged {
        judged_by_uid.entry(entry.uid).or_default().push((entry, copy));
    }
    let judged_by_uid = Arc::new(judged_by_uid);
    let mut evicted = 0usize;
    let server = Arc::new(server);
    let indexed = Arc::new(indexed);
    for chunk in on_server.chunks(CHUNK) {
        let chunk: Vec<u32> = chunk.to_vec();
        let (st, acct, mb) = (Arc::clone(state), account_id.to_string(), mailbox.to_string());
        let (server, indexed, policy, judged) = (Arc::clone(&server), Arc::clone(&indexed), policy.clone(), Arc::clone(&judged_by_uid));
        let original = stamp.clone();
        let pass = blocking(move || {
            let _permit = st.account_lifecycle.try_commit(&[original]).map_err(|_| "errors.keychainBusy".to_owned())?;
            with_mailbox_write(&st, &acct, &mb, |root| {
                let now = vault_files::cache_entries(root, &acct, &mb)?;
                // A uid is judged only while its files are exactly the ones read
                // (same paths, same flags): one archived, renamed, removed or
                // joined by another file since stays.
                let mut files_now: HashMap<u32, HashSet<(&std::path::Path, &str)>> = HashMap::new();
                for e in &now {
                    files_now.entry(e.uid).or_default().insert((e.path.as_path(), e.name.as_str()));
                }
                let unchanged: Vec<u32> = chunk
                    .iter()
                    .copied()
                    .filter(|uid| {
                        let read: HashSet<(&std::path::Path, &str)> = judged.get(uid).into_iter().flatten().map(|(e, _)| (e.path.as_path(), e.name.as_str())).collect();
                        !read.is_empty() && files_now.get(uid) == Some(&read)
                    })
                    .collect();
                let copies: Vec<_> = unchanged.iter().flat_map(|uid| judged[uid].iter().map(|(_, copy)| copy.clone())).collect();
                let vault_dir = vault_dir_name(&mb);
                let listed = crate::custody::with_conn(&st, |c| cache::listed_message_ids(c, &acct, &vault_dir, &unchanged))?;
                let plan: HashSet<u32> = eviction_plan(&copies, &policy, now_ms, &server, &listed, &indexed).into_iter().collect();
                if plan.is_empty() {
                    return Ok(0);
                }
                vault_files::evict_listed(&st.vault_registry, root, &acct, &mb, &plan, now).map(|gone| gone.len())
            })
        })
        .await;
        match pass {
            Ok(Ok(n)) => evicted += n,
            Ok(Err(e)) | Err(e) => {
                return Outcome { evicted, kept: total.saturating_sub(evicted), skipped: Some(format!("stopped: {e}")) };
            }
        }
    }
    Outcome { evicted, kept: total.saturating_sub(evicted), skipped: None }
}

/// A JMAP folder's listing: the uids of the folder's JMAP ledger whose id is
/// in it now (`all_email_ids`), under generation 1. Read-only: nothing is
/// allocated, so an id the ledger never issued a uid to is left out (no vault
/// copy can carry a uid it never had).
async fn jmap_listing(
    state: &Arc<DaemonState>,
    config: &ImapConfig,
    account_id: &str,
    mailbox: &str,
) -> Result<(Option<u32>, HashSet<u32>), String> {
    let acct = state.jmap.get(config).await.map_err(|e| e.to_string())?;
    let mailbox_id = acct.mailbox_id(mailbox).await.map_err(|e| e.to_string())?;
    let ids: HashSet<String> = acct.client.all_email_ids(&mailbox_id).await.map_err(|e| e.to_string())?.into_iter().collect();
    let path = crate::jmap_sessions::jmap_ledger_path(&crate::handlers::common::vault_root(state)?, account_id, mailbox);
    let ledger = blocking(move || mailvault_core::graph_ledger::load(&path)).await??;
    Ok((Some(1), ledger.into_iter().filter(|(_, id)| ids.contains(id)).map(|(uid, _)| uid).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::maildir::INFO_PREFIX;
    use mock_imap::state::{Mailbox, Message};
    use mock_imap::{Action, MockImap, Scenario, Trigger};
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};

    const ACCT: &str = "acc1";

    fn raw(uid: u32) -> String {
        format!(
            "From: a@example.com\r\nSubject: Msg {uid}\r\nDate: Thu, 01 Jan 2015 00:00:00 +0000\r\nMessage-ID: <m{uid}@example.com>\r\n\r\nBody {uid}\r\n"
        )
    }

    /// A server INBOX holding `uids`, under UIDVALIDITY `validity`.
    fn server(uids: &[u32], validity: u32) -> Scenario {
        let mut inbox = Mailbox::new("INBOX").with_uid_validity(validity);
        for &uid in uids {
            inbox.add(Message::new(uid, raw(uid)));
        }
        Scenario::new().mailbox(inbox)
    }

    fn config(server: &MockImap) -> ImapConfig {
        serde_json::from_value(json!({
            "email": "user@example.com", "password": "hunter2",
            "imapHost": server.host(), "imapPort": server.port(),
        }))
        .unwrap()
    }

    /// A daemon with custody open, the vault holding cache copies of uids 1
    /// and 2 and an archived copy of uid 3, and a header cache listing
    /// `listed` under UIDVALIDITY 1.
    fn state(listed: &[u32]) -> (PathBuf, Arc<DaemonState>) {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let dir = std::env::temp_dir().join(format!("mv-evict-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = DaemonState::for_test(dir.clone(), dir.clone(), true);
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"acc1"},{"id":"b"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&dir)).unwrap());
        crate::custody::open_into(&s).unwrap();
        let cur = cur(&dir);
        std::fs::create_dir_all(&cur).unwrap();
        for (uid, flags) in [(1, "S"), (2, "S"), (3, "AS")] {
            std::fs::write(cur.join(format!("{uid}{INFO_PREFIX}{flags}.eml")), raw(uid)).unwrap();
        }
        let emails: Vec<Value> = listed.iter().map(|uid| json!({"uid": uid, "messageId": format!("<m{uid}@example.com>")})).collect();
        let data = json!({"emails": emails, "uidValidity": 1, "totalEmails": listed.len()}).to_string();
        crate::custody::with_conn(&s, |c| cache::save_headers(c, ACCT, "INBOX", &data)).unwrap();
        (dir, s)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2_retired_account_does_not_delete_cache_after_fresh_listing() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, state) = state(&[1, 2, 3]);
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"acc1"},{"id":"b"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&dir)).unwrap());
        let b_cur = vault_files::cur_path(&dir, "b", "INBOX");
        std::fs::create_dir_all(&b_cur).unwrap();
        std::fs::write(b_cur.join(format!("1{INFO_PREFIX}S.eml")), raw(1)).unwrap();
        let b_headers = json!({"emails": [{"uid":1,"messageId":"<m1@example.com>"}], "uidValidity":1, "totalEmails":1}).to_string();
        crate::custody::with_conn(&state, |c| cache::save_headers(c, "b", "INBOX", &b_headers)).unwrap();
        let (entered_rx, release_tx) = P2_EVICT_GATES.hold(dir.clone());
        let old = tokio::spawn({
            let (state, config) = (Arc::clone(&state), config(&mock));
            async move { evict_mailbox(&state, &config, ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await }
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).expect("fresh server listing and generation check completed");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: [ACCT.to_owned()].into(), ..Default::default() },
        );
        let mut claim = state.account_lifecycle.try_close(lease, ACCT).unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
        release_tx.send(()).unwrap();
        let old_outcome = old.await.unwrap();
        let a_files = on_disk(&dir);
        let b_outcome = evict_mailbox(&state, &config(&mock), "b", "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        let b_exists = b_cur.join(format!("1{INFO_PREFIX}S.eml")).exists();
        assert_eq!(a_files, vec![1, 2, 3], "retired A cache deleted after its listing: outcome={old_outcome:?}, files={a_files:?}, B={b_outcome:?}");
        assert_eq!(b_outcome.evicted, 1, "independent B eviction remains available: {b_outcome:?}, exists={b_exists}");
        assert!(!b_exists);
    }

    fn cur(dir: &Path) -> PathBuf {
        vault_files::cur_path(dir, ACCT, "INBOX")
    }

    /// The uids whose file is still in `cur/`.
    fn on_disk(dir: &Path) -> Vec<u32> {
        let mut uids: Vec<u32> = std::fs::read_dir(cur(dir))
            .unwrap()
            .flatten()
            .filter_map(|e| mailvault_core::maildir::vault_filename_uid(&e.file_name().to_string_lossy()))
            .collect();
        uids.sort_unstable();
        uids
    }

    fn policy(mode: FetchMode, window_months: u32) -> FetchPolicy {
        FetchPolicy { mode, window_months, hoarder_premium: false }
    }

    /// Past the day a fresh copy is kept.
    fn a_day_on() -> i64 {
        now() + 25 * 60 * 60 * 1000
    }

    fn now() -> i64 {
        crate::handlers::imap::now_ms()
    }

    #[tokio::test]
    async fn on_demand_evicts_the_cache_copies_the_server_still_has_and_never_the_archived_one() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out, Outcome { evicted: 2, kept: 0, skipped: None });
        assert_eq!(on_disk(&dir), vec![3], "the A copy stays");
    }

    /// The copies are read and judged with the mailbox lock free (opening the
    /// folder waits on it), then each is checked again under it: a copy
    /// archived since, or a uid with a file added since, stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn copies_are_judged_without_the_mailbox_lock_and_rechecked_under_it() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let (entered_rx, release_tx) = JUDGED_GATES.hold(dir.clone());
        let run = tokio::spawn({
            let (s, config) = (Arc::clone(&s), config(&mock));
            async move { evict_mailbox(&s, &config, ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await }
        });
        tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(5))).await.unwrap().expect("judged");
        let (tx, rx) = std::sync::mpsc::channel();
        let other = Arc::clone(&s);
        std::thread::spawn(move || other.vault_registry.serialized(ACCT, "INBOX", || tx.send(()).unwrap()));
        let free = rx.recv_timeout(Duration::from_secs(2)).is_ok();
        // Changed after the judgement: uid 1 archived, uid 2 given a second file.
        std::fs::rename(cur(&dir).join(format!("1{INFO_PREFIX}S.eml")), cur(&dir).join(format!("1{INFO_PREFIX}AS.eml"))).unwrap();
        std::fs::write(cur(&dir).join(format!("2{INFO_PREFIX}FS.eml")), raw(2)).unwrap();
        release_tx.send(()).unwrap();
        let out = run.await.unwrap();
        assert!(free, "the mailbox lock is held while copies are read");
        assert_eq!(out.evicted, 0, "{out:?}");
        assert_eq!(on_disk(&dir), vec![1, 2, 2, 3]);
    }

    /// The last-copy guard: uid 2 is gone from the server but the header
    /// cache has not been pruned yet. Its file may be the only copy left.
    #[tokio::test]
    async fn a_copy_the_fresh_server_listing_lacks_is_never_evicted() {
        let mock = MockImap::start(server(&[1, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out.evicted, 1);
        assert_eq!(on_disk(&dir), vec![2, 3]);
    }

    /// Search keeps an evicted message only while the header cache lists it
    /// (H2): a uid the header cache does not list stays on disk.
    #[tokio::test]
    async fn a_copy_the_header_cache_does_not_list_is_never_evicted() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out.evicted, 1);
        assert_eq!(on_disk(&dir), vec![2, 3]);
    }

    #[tokio::test]
    async fn a_failed_server_listing_evicts_nothing() {
        let mock = MockImap::start(
            server(&[1, 2, 3], 1).fault(Trigger::with("FETCH", "1:*"), Action::Respond("NO".into(), "not today".into())),
        );
        let (dir, s) = state(&[1, 2, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out.evicted, 0);
        assert!(out.skipped.as_deref().is_some_and(|r| r.starts_with("server_listing_failed")), "{out:?}");
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);
    }

    /// The server's uids belong to another generation than the header
    /// cache's: uid 1 on the server may be a different message now.
    #[tokio::test]
    async fn a_uidvalidity_the_header_cache_does_not_share_evicts_nothing() {
        let mock = MockImap::start(server(&[1, 2, 3], 7));
        let (dir, s) = state(&[1, 2, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out.evicted, 0);
        assert!(out.skipped.as_deref().is_some_and(|r| r.starts_with("uidvalidity")), "{out:?}");
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);
    }

    /// The header cache cannot be read (custody closed: startup, a vault
    /// switch): no proof, so nothing goes, even with the server listing in.
    #[tokio::test]
    async fn an_unreadable_header_cache_evicts_nothing() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        *mailvault_core::custody::lock(&s.custody.db) = None;
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;
        assert_eq!(out.evicted, 0);
        assert!(out.skipped.as_deref().is_some_and(|r| r.starts_with("header_cache_unreadable")), "{out:?}");
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);
    }

    #[tokio::test]
    async fn hoarder_and_keep_recent_window_zero_evict_nothing() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        for p in [policy(FetchMode::Hoarder, 3), policy(FetchMode::KeepRecent, 0)] {
            let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &p, now()).await;
            assert_eq!(out.evicted, 0, "{p:?}");
        }
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);
    }

    /// The copies are dated 2015: Keep Recent evicts them by age.
    #[tokio::test]
    async fn keep_recent_evicts_copies_older_than_the_window() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let out = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::KeepRecent, 3), a_day_on()).await;
        assert_eq!(out.evicted, 2);
        assert_eq!(on_disk(&dir), vec![3]);
    }

    /// An old message the user opened today was just downloaded: it stays a
    /// day, so reopening it (or its attachments) downloads nothing.
    #[tokio::test]
    async fn a_copy_downloaded_today_stays_a_day_whatever_its_mail_is_dated() {
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let today = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::KeepRecent, 3), now()).await;
        assert_eq!(today.evicted, 0);
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);
        let tomorrow = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::KeepRecent, 3), a_day_on()).await;
        assert_eq!(tomorrow.evicted, 2);
    }

    /// Index Only evicts only the bodies the index holds; with body
    /// indexing off it evicts nothing.
    #[tokio::test]
    async fn index_only_evicts_only_what_the_index_holds_the_body_of() {
        use mailvault_core::search_index::{db, lock, reconcile::IndexConfig};
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        let si = &s.search_index;
        *lock(&si.db) = Some(db::open(&dir).unwrap());
        for (uid, body_state) in [(1, 1), (2, 0)] {
            lock(&si.db)
                .as_ref()
                .unwrap()
                .execute(
                    "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, body_state) VALUES (?1, 'INBOX', ?2, ?3, 1, 1, 1, ?4)",
                    rusqlite::params![ACCT, uid, format!("{uid}{INFO_PREFIX}S.eml"), body_state],
                )
                .unwrap();
        }
        *si.enabled.lock().unwrap() = Some(true);
        *si.config.lock().unwrap() = Some(IndexConfig { bodies: false, attachments: false, image_text: false });
        let off = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::IndexOnly, 3), a_day_on()).await;
        assert_eq!(off.evicted, 0);
        assert!(off.skipped.as_deref().is_some_and(|r| r.starts_with("index_unavailable")), "{off:?}");
        assert_eq!(on_disk(&dir), vec![1, 2, 3]);

        *si.config.lock().unwrap() = Some(IndexConfig { bodies: true, attachments: false, image_text: false });
        let on = evict_mailbox(&s, &config(&mock), ACCT, "INBOX", &policy(FetchMode::IndexOnly, 3), a_day_on()).await;
        assert_eq!(on.evicted, 1);
        assert_eq!(on_disk(&dir), vec![2, 3], "uid 2's body is not indexed yet");
    }

    fn write_settings(dir: &Path, state: Value) {
        std::fs::write(dir.join("frontend-settings.json"), json!({"mailvault-settings": {"state": state}}).to_string()).unwrap();
    }

    fn write_credentials(dir: &Path, mock: &MockImap) {
        let account = json!({
            "id": ACCT, "email": "user@example.com", "password": "hunter2",
            "imapHost": mock.host(), "imapPort": mock.port(),
        })
        .to_string();
        let creds = dir.join("credentials.json");
        std::fs::write(&creds, json!({ ACCT: account }).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &creds);
    }

    /// The whole pass: settings that cannot be read, or say nothing about
    /// the state, evict nothing (never the defaults, which evict); a hidden
    /// account evicts nothing; readable On Demand settings then do evict.
    #[tokio::test]
    async fn a_sweep_evicts_nothing_on_unreadable_settings_or_a_hidden_account() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mock = MockImap::start(server(&[1, 2, 3], 1));
        let (dir, s) = state(&[1, 2, 3]);
        write_credentials(&dir, &mock);

        sweep(&s).await;
        assert_eq!(on_disk(&dir), vec![1, 2, 3], "no settings file");
        std::fs::write(dir.join("frontend-settings.json"), "{\"mailvault-settings\": {\"sta").unwrap();
        sweep(&s).await;
        assert_eq!(on_disk(&dir), vec![1, 2, 3], "a settings file caught mid-write");
        std::fs::write(dir.join("frontend-settings.json"), "{}").unwrap();
        sweep(&s).await;
        assert_eq!(on_disk(&dir), vec![1, 2, 3], "no state object is not an empty (evicting) state");
        write_settings(&dir, json!({"fetchMode": "onDemand", "hiddenAccounts": {ACCT: true}}));
        sweep(&s).await;
        assert_eq!(on_disk(&dir), vec![1, 2, 3], "a hidden account");
        write_settings(&dir, json!({"fetchMode": "hoarder", "localCacheDurationMonths": 0}));
        sweep(&s).await;
        assert_eq!(on_disk(&dir), vec![1, 2, 3], "Hoarder");

        write_settings(&dir, json!({"fetchMode": "onDemand"}));
        sweep(&s).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(on_disk(&dir), vec![3], "On Demand, readable: the cache copies go, the archived copy stays");
    }

    #[tokio::test]
    async fn fetch_mode_changed_wakes_the_worker() {
        let (_dir, s) = state(&[]);
        let resp = crate::test_support::handle_request_for_test(&s, "storage.fetch_mode_changed", json!({})).await;
        assert_eq!(resp.result, Some(json!({"ok": true})));
        tokio::time::timeout(Duration::from_secs(1), s.eviction_worker.notify.notified())
            .await
            .expect("the RPC leaves a wake permit for the worker");
    }

    #[test]
    fn only_the_value_1_switches_the_worker_off() {
        assert!(disabled_by(Some("1")));
        assert!(!disabled_by(None));
        assert!(!disabled_by(Some("0")));
        assert!(!disabled_by(Some("")));
    }

    /// The INBOX ledger of a JMAP account, as its listings left it.
    fn jmap_ledger(dir: &Path, pairs: &[(u32, &str)]) {
        let ledger: mailvault_core::graph_ledger::Ledger = pairs.iter().map(|(uid, id)| (*uid, id.to_string())).collect();
        let path = crate::jmap_sessions::jmap_ledger_path(dir, ACCT, "INBOX");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, serde_json::to_vec(&ledger).unwrap()).unwrap();
    }

    /// A JMAP account (Task 9c): the listing is the folder's ids from
    /// `Email/query` read against its ledger, never the IMAP pool. uid 1
    /// (e1, on the server) goes; uid 2's email is gone from the server, so
    /// its copy may be the last one and stays; uid 3 is archived and stays.
    #[tokio::test]
    async fn jmap_eviction_lists_through_the_ledger_and_keeps_the_archived_copy() {
        use crate::jmap_test_support as support;
        let m = mock_jmap::MockJmap::start(support::scenario());
        let (trap, port) = support::imap_trap();
        let (dir, s) = state(&[1, 2, 3]);
        jmap_ledger(&dir, &[(1, "e1"), (2, "gone"), (3, "e2")]);

        let out = evict_mailbox(&s, &support::config(&m, port), ACCT, "INBOX", &policy(FetchMode::OnDemand, 3), now()).await;

        assert_eq!(out, Outcome { evicted: 1, kept: 1, skipped: None });
        assert_eq!(on_disk(&dir), vec![2, 3]);
        assert!(m.count_calls("Email/query") >= 1, "listed over JMAP");
        let ledger = mailvault_core::graph_ledger::load(&crate::jmap_sessions::jmap_ledger_path(&dir, ACCT, "INBOX")).unwrap();
        assert_eq!(ledger.len(), 3, "the listing allocated nothing");
        assert!(trap.accept().is_err(), "no IMAP dial");
    }
}
