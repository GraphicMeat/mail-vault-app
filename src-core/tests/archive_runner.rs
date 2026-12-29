//! Task 3.2 Step 4: core-only tests for `mailvault_core::archive`. The app
//! crate never had these: it never called the gate at all (inventory N7:
//! `archive.rs` was one of the five ungated app writers), and a synthetic
//! custody-sink failure needed a live daemon round trip to reproduce. Now
//! that both are injected, the runner itself can be driven directly against
//! the mock IMAP server already used by the other `src-core/tests` files.

mod common;
mod common_jmap;

use common::{config_for, eml, pool};
use mailvault_core::archive::{self, ArchiveCtx, ArchiveGate, ArchiveSinks};
use mailvault_core::maildir::INFO_PREFIX;
use mailvault_core::vault_registry::VaultRegistry;
use mock_imap::state::{synthetic_mailbox, Mailbox};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn inbox_with_one(uid: u32) -> Mailbox {
    let mut mb = Mailbox::new("INBOX");
    mb.add(mock_imap::Message::new(uid, eml("Subject", "sender@example.com", "body")));
    mb
}

/// `config_for` returns an `ImapConfig` (`Deserialize` only, no `Serialize`
/// impl, nothing else needed one), so the account JSON `run`/`bulk_delete`
/// want is rebuilt from its public fields rather than round-tripped through
/// the struct itself. Same shape `common::config_for` builds.
fn account_json(server: &MockImap) -> String {
    let cfg = config_for(server);
    serde_json::json!({
        "email": cfg.email,
        "password": cfg.password,
        "imapHost": cfg.host,
        "imapPort": cfg.port,
        "imapSecure": cfg.secure,
    })
    .to_string()
}

fn noop_sinks() -> ArchiveSinks {
    ArchiveSinks {
        emit: Arc::new(|_, _| {}),
        custody_append: Arc::new(|_, _, _| Ok(0)),
    }
}

/// A registry for `root`, its file in a tempdir of its own.
fn registry_for(root: &std::path::Path) -> (tempfile::TempDir, Arc<VaultRegistry>) {
    let app = tempfile::tempdir().expect("tempdir");
    let reg = Arc::new(VaultRegistry::open(app.path(), root));
    (app, reg)
}

fn always_open_gate() -> ArchiveGate {
    Arc::new(|work| work())
}

fn cur_dir(root: &std::path::Path, account_id: &str, mailbox: &str) -> std::path::PathBuf {
    mailvault_core::vault_files::cur_path(root, account_id, mailbox)
}

fn file_names(dir: &std::path::Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

// ── (a) a custody_append failure does not fail the run ──────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn a_custody_append_failure_does_not_fail_the_run() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());

    let mut sinks = noop_sinks();
    // The daemon's real sink can fail (custody.db locked, disk full, etc.); the
    // run must still report the write as completed: a failed custody append
    // is logged and swallowed, not propagated (same continue-on-failure arms
    // `daemon_call_blocking`'s three-way match had before the move).
    sinks.custody_append = Arc::new(|_account, _mailbox, _entries_json| {
        Err("custody store unavailable: test".to_string())
    });

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks,
        registry: Arc::clone(&registry),
    });

    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run itself does not error");

    assert_eq!(result.completed, 1, "the vault write succeeded independently of custody");
    assert_eq!(result.errors, 0, "a custody sink failure is not a per-uid error");

    let written = file_names(&cur_dir(root.path(), "acct", "INBOX"));
    assert_eq!(written.len(), 1, "the .eml still landed on disk: {written:?}");
}

// ── (b) the gate holds across the write, it is not a check-then-write ───────

#[tokio::test(flavor = "multi_thread")]
async fn the_gate_wraps_the_write_entry_and_exit_bracket_it() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());

    let order: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let order_for_gate = Arc::clone(&order);
    let gate: ArchiveGate = Arc::new(move |work| {
        order_for_gate.lock().unwrap().push("gate-enter");
        let r = work();
        order_for_gate.lock().unwrap().push("gate-exit");
        r
    });

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate,
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });

    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run does not error");

    assert_eq!(result.completed, 1);
    // The write is the closure `work()` itself: by the time `gate-exit` is
    // recorded, `work()` (and therefore the write) has already returned, so
    // the file was necessarily created while the gate was held, not before
    // or after it.
    assert_eq!(*order.lock().unwrap(), vec!["gate-enter", "gate-exit"]);
    assert_eq!(file_names(&cur_dir(root.path(), "acct", "INBOX")).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gate_that_refuses_leaves_no_file_on_disk() {
    // The negative control for the test above: if the write ever ran outside
    // the gate's control (a "checked once, then wrote regardless" bug), this
    // gate's refusal would not stop it and a file would still appear.
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());

    let gate: ArchiveGate = Arc::new(|_work| Err("E_VAULT_UNAVAILABLE: closed for a move".to_string()));

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate,
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });

    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run does not error: the per-uid task reports the gate's refusal as a normal fetch error");

    assert_eq!(result.completed, 0);
    assert_eq!(result.errors, 1);
    assert!(
        file_names(&cur_dir(root.path(), "acct", "INBOX")).is_empty(),
        "a refusing gate must leave the write undone"
    );
}

// ── (c) remove_existing = false skips the per-message listing lookup ────────

#[tokio::test(flavor = "multi_thread")]
async fn remove_existing_false_leaves_a_stale_legacy_file_in_place() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    let dir = cur_dir(root.path(), "acct", "INBOX");
    std::fs::create_dir_all(&dir).unwrap();
    // A pre-existing vault file for uid 1 under a different flag letter than
    // the freshly fetched (unflagged) message will get, so the fresh write's
    // filename cannot collide with it.
    std::fs::write(dir.join(&format!("1{INFO_PREFIX}S.eml")), b"stale").unwrap();

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });

    let result = archive::run_with_backup(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1],
        Arc::new(AtomicBool::new(false)),
        None,
        None,
        false, // remove_existing
        "archive",
        false,
        None,
    )
    .await
    .expect("run does not error");

    assert_eq!(result.completed, 1);
    let names = file_names(&dir);
    assert!(
        names.contains(&format!("1{INFO_PREFIX}S.eml")),
        "remove_existing=false must never look the uid up to remove it: {names:?}"
    );
    assert_eq!(names.len(), 2, "the stale file and the fresh write both survive: {names:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn remove_existing_true_removes_the_stale_legacy_file() {
    // Contrast for the test above, so it is not vacuously true regardless of
    // the flag: the plain archive path (remove_existing=true) does look the
    // uid up and replaces what it finds.
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    let dir = cur_dir(root.path(), "acct", "INBOX");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(&format!("1{INFO_PREFIX}S.eml")), b"stale").unwrap();

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });

    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run does not error");

    assert_eq!(result.completed, 1);
    let names = file_names(&dir);
    assert!(
        !names.contains(&format!("1{INFO_PREFIX}S.eml")),
        "remove_existing=true replaces the stale file it finds: {names:?}"
    );
    assert_eq!(names.len(), 1, "only the fresh write remains: {names:?}");
}

// ── (c2) a JMAP vault: the run writes records and replaces a Maildir copy ──

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_run_in_a_jmap_vault_writes_records() {
    use mailvault_core::message_store::{self, Format};
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");
    message_store::set_vault_format(root.path(), Format::Jmap).unwrap();
    let (_app, registry) = registry_for(root.path());
    let dir = cur_dir(root.path(), "acct", "INBOX");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(&format!("1{INFO_PREFIX}S.eml")), b"stale").unwrap();

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });
    let result = archive::run(ctx, "acct".to_string(), account_json(&server), "INBOX".to_string(), vec![1], Arc::new(AtomicBool::new(false)), false)
        .await
        .expect("run does not error");

    assert_eq!(result.completed, 1);
    assert!(file_names(&dir).is_empty(), "the Maildir copy is replaced: {:?}", file_names(&dir));
    let record = message_store::find(root.path(), "acct", "INBOX", 1).expect("archived");
    assert_eq!(record.name, "1.json");
    assert!(record.flags.contains(&"archived".to_string()));
    assert_ne!(message_store::read_raw(root.path(), "acct", "INBOX", 1).unwrap(), Some(b"stale".to_vec()));
    assert_eq!(registry.uid_sets(root.path(), "acct", "INBOX"), Some((vec![1], vec![1])));
}

// ── (d) the vault registry holds every stored uid without a relisting ───────

#[tokio::test(flavor = "multi_thread")]
async fn a_run_leaves_its_rows_in_a_verified_registry_without_a_relisting() {
    let mut mb = Mailbox::new("INBOX");
    for uid in [1, 2] {
        mb.add(mock_imap::Message::new(uid, eml("Subject", "sender@example.com", "body")));
    }
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    // Verified before the run: an empty tempdir root lists as an empty folder.
    assert_eq!(registry.uid_sets(root.path(), "acct", "INBOX"), Some((vec![], vec![])));
    assert_eq!(registry.listing_count(), 1);

    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });
    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1, 2],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run does not error");
    assert_eq!(result.completed, 2);

    // `store_flags` always adds `archived`, so both are saved and archived.
    assert_eq!(registry.uid_sets(root.path(), "acct", "INBOX"), Some((vec![1, 2], vec![1, 2])));
    assert_eq!(registry.listing_count(), 1, "every row came from the run's own upserts");
    let names = file_names(&cur_dir(root.path(), "acct", "INBOX"));
    let held = registry.resolve(root.path(), "acct", "INBOX", 1).unwrap().unwrap();
    assert!(names.contains(&held.file_name().unwrap().to_string_lossy().into_owned()), "{held:?} vs {names:?}");
}

// ── (f) a bulk archive leaves the click lane free (Task A3) ─────────────────

/// Archiving a selection of 20 used to fetch on the priority lane, five
/// workers at a time, so a message clicked meanwhile waited behind a whole
/// body fetch. Run in the background, it leaves the click's lane empty.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_archive_does_not_queue_the_message_you_click() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 20))
            .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_secs(2))),
    );
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    let pool = Arc::new(pool());
    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::clone(&pool),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry,
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let run = tokio::spawn(archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        (1..=20).collect(),
        Arc::clone(&cancel),
        true,
    ));

    // Every archive worker has its session and sits in a slow FETCH.
    let waiting = Instant::now();
    while server.count_commands("FETCH") < 5 {
        assert!(waiting.elapsed() < Duration::from_secs(10), "the archive never started fetching");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let config = config_for(&server);
    let started = Instant::now();
    let click = pool.get_priority(&config).await.expect("click checkout");
    let waited = started.elapsed();
    pool.return_priority(&config, click).await;
    assert!(waited < Duration::from_secs(1), "the click waited {waited:?} behind the archive");

    cancel.store(true, Ordering::Relaxed);
    run.await.expect("archive task").expect("archive run");
}

// ── (e) the daily download limit stops a background run, once ───────────────

/// A background run (a backup) looks at the day's allowance before each
/// message it starts (`check_every` 1 here) and stops the way a cancel does
/// the moment it is spent. The script lets the first two looks through, so
/// exactly two messages are stored; `hit()` is how the caller tells the limit
/// from a user cancel.
#[tokio::test(flavor = "multi_thread")]
async fn a_spent_daily_limit_stops_a_background_run_after_the_messages_it_allowed() {
    use mailvault_core::transfer_limits::{Allowance, BackgroundLimit, Clock};
    use std::sync::atomic::AtomicUsize;

    let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 6)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });

    let looks = Arc::new(AtomicUsize::new(0));
    let script = Arc::clone(&looks);
    let limit = BackgroundLimit::with_allowance(
        Arc::new(move || {
            let n = script.fetch_add(1, Ordering::SeqCst);
            Some(Allowance { limit_bytes: 100, used_bytes: if n < 2 { 0 } else { 100 } })
        }),
        Clock::pinned(1_773_144_000_000),
    )
    .check_every(1);

    let cancel = Arc::new(AtomicBool::new(false));
    let result = archive::run_with_backup(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1, 2, 3, 4, 5, 6],
        Arc::clone(&cancel),
        None,
        None,
        false,
        "backup",
        true,
        Some(limit.clone()),
    )
    .await
    .expect("run does not error");

    assert_eq!(result.completed, 2, "only the messages let through before the limit were fetched");
    assert_eq!(result.errors, 0, "stopping at the limit is not a failed message");
    assert!(!result.bandwidth_limited, "the provider did not stop this run; the user's limit did");
    assert!(cancel.load(Ordering::SeqCst), "the run stops the way a cancel does");
    assert_eq!(limit.hit().map(|a| a.limit_bytes), Some(100));
    assert_eq!(file_names(&cur_dir(root.path(), "acct", "INBOX")).len(), 2);
}

/// Without a limit nothing about a run changes: a manual archive never stops
/// for the daily allowance.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_without_a_limit_fetches_everything() {
    let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 4)));
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });
    let result = archive::run(
        ctx,
        "acct".to_string(),
        account_json(&server),
        "INBOX".to_string(),
        vec![1, 2, 3, 4],
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .expect("run does not error");
    assert_eq!(result.completed, 4);
}

// ── a JMAP account: bodies from JMAP by the ledger id ───────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn a_jmap_account_archives_from_jmap_by_the_ledger_id() {
    let m = mock_jmap::MockJmap::start(common_jmap::scenario());
    let root = tempfile::tempdir().expect("tempdir");
    let (_app, registry) = registry_for(root.path());
    // The ledger the bridge and the sync allocate from; the run only reads it.
    let sidecar = mailvault_core::header_cache::sidecar_dir(root.path(), "acct", "INBOX");
    std::fs::create_dir_all(&sidecar).unwrap();
    std::fs::write(sidecar.join(mailvault_core::graph_ledger::JMAP_LEDGER_FILE), br#"{"1":"e1","2":"e2"}"#).unwrap();
    let ctx = Arc::new(ArchiveCtx {
        root: root.path().to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry: Arc::clone(&registry),
    });
    let account = serde_json::json!({
        "email": "alice@example.test", "password": "pw", "imapHost": "127.0.0.1",
        "jmapSessionUrl": m.session_url(), "jmapAuth": "basic",
    })
    .to_string();

    let result = archive::run(ctx, "acct".to_string(), account, "INBOX".to_string(), vec![1, 2, 3], Arc::new(AtomicBool::new(false)), false)
        .await
        .expect("run itself does not error");

    assert_eq!(result.completed, 2);
    assert_eq!(result.errors, 1, "uid 3 has no ledger row");
    assert!(
        result.last_error.as_deref().is_some_and(|e| e.contains("not in the JMAP listing")),
        "{:?}",
        result.last_error
    );
    let cur = cur_dir(root.path(), "acct", "INBOX");
    // e1 is $seen, e2 $flagged: the server's keywords name the files.
    assert_eq!(file_names(&cur), vec![format!("1{INFO_PREFIX}AS.eml"), format!("2{INFO_PREFIX}AF.eml")]);
    assert_eq!(std::fs::read(cur.join(format!("1{INFO_PREFIX}AS.eml"))).unwrap(), common_jmap::E1_RAW.as_bytes());
    assert_eq!(m.count_calls("Email/get"), 2, "one Email/get per message, no IMAP");
}

// ── archiving outlives a bad connection ─────────────────────────────────────

/// Archives `uid` from `server` into `root`, as Archive in the app does.
async fn archive_one(server: &MockImap, root: &std::path::Path, uid: u32) -> archive::ArchiveProgress {
    let (_app, registry) = registry_for(root);
    let ctx = Arc::new(ArchiveCtx {
        root: root.to_path_buf(),
        pool: Arc::new(pool()),
        gate: always_open_gate(),
        sinks: noop_sinks(),
        registry,
    });
    archive::run(ctx, "acct".to_string(), account_json(server), "INBOX".to_string(), vec![uid], Arc::new(AtomicBool::new(false)), false)
        .await
        .expect("run itself does not error")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_died_is_asked_again_on_a_new_one() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)).fault(Trigger::nth("FETCH", 1), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let result = archive_one(&server, root.path(), 1).await;

    assert_eq!((result.completed, result.errors), (1, 0), "{:?}", result.last_error);
    assert_eq!(file_names(&cur_dir(root.path(), "acct", "INBOX")).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_already_on_disk_is_archived_with_the_server_away() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)).fault(Trigger::on("FETCH"), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");
    let dir = cur_dir(root.path(), "acct", "INBOX");
    std::fs::create_dir_all(&dir).unwrap();
    let kept = eml("Subject", "sender@example.com", "body");
    std::fs::write(dir.join(format!("1{INFO_PREFIX}S.eml")), &kept).unwrap();

    let result = archive_one(&server, root.path(), 1).await;

    assert_eq!((result.completed, result.errors), (1, 0), "{:?}", result.last_error);
    assert_eq!(file_names(&dir), vec![format!("1{INFO_PREFIX}AS.eml")], "archived, still read");
    assert_eq!(std::fs::read(dir.join(format!("1{INFO_PREFIX}AS.eml"))).unwrap(), AsRef::<[u8]>::as_ref(&kept));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_the_server_no_longer_has_is_named_as_gone() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)));
    let root = tempfile::tempdir().expect("tempdir");

    let result = archive_one(&server, root.path(), 7).await;

    assert_eq!((result.completed, result.gone), (0, vec![7]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_that_could_not_be_fetched_is_not_gone() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with_one(1)).fault(Trigger::on("FETCH"), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let result = archive_one(&server, root.path(), 1).await;

    assert_eq!((result.completed, result.errors, result.gone), (0, 1, vec![]));
}
