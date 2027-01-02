//! One folder the server will not open must not cost the rest of the account.
//!
//! From a user's log: `SELECT Outbox failed: io: connection lost` ended the
//! whole Gmail backup, so every folder listed after it was never fetched, and
//! the verification page counted a folder it could not read as 0 messages.

mod common;

use common::{config_for, pool};
use mailvault_core::archive::{ArchiveCtx, ArchiveGate, ArchiveSinks};
use mailvault_core::backup::{self, BackupProgress, BackupResult, BackupRunContext};
use mailvault_core::vault_registry::VaultRegistry;
use mock_imap::state::synthetic_mailbox;
use mock_imap::{Action, MockImap, Scenario, Trigger};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

fn stored(root: &Path, mailbox: &str) -> usize {
    let cur = mailvault_core::vault_files::cur_path(root, "acct", mailbox);
    std::fs::read_dir(cur).map(|d| d.flatten().count()).unwrap_or(0)
}

fn three_folders() -> Scenario {
    Scenario::new()
        .mailbox(synthetic_mailbox("INBOX", 3))
        .mailbox(synthetic_mailbox("Outbox", 1))
        .mailbox(synthetic_mailbox("Work", 2))
}

async fn run(server: &MockImap, root: &Path) -> (Result<BackupResult, String>, Vec<BackupProgress>) {
    let config = config_for(server);
    let account_json = serde_json::json!({
        "email": config.email,
        "password": config.password,
        "imapHost": config.host,
        "imapPort": config.port,
        "imapSecure": config.secure,
    })
    .to_string();
    let app = tempfile::tempdir().expect("tempdir");
    let registry = Arc::new(VaultRegistry::open(app.path(), root));
    let gate: ArchiveGate = Arc::new(|work| work());
    let archive_ctx = Arc::new(ArchiveCtx {
        root: root.to_path_buf(),
        pool: Arc::new(pool()),
        gate,
        sinks: ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
        registry,
    });
    let frames: Arc<Mutex<Vec<BackupProgress>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&frames);
    let ctx = BackupRunContext {
        account_id: "acct".to_string(),
        account_json,
        account: config,
        app_dir: app.path().to_path_buf(),
        mirror_root: None,
        cancel: Arc::new(AtomicBool::new(false)),
        watch: Default::default(),
        plan: Default::default(),
        custody_forget: Arc::new(|_, _| {}),
        skip_folders: 0,
        mailbox_concurrency: 1,
        message_concurrency: 5,
        archive_ctx,
        on_progress: Arc::new(move |p| sink.lock().unwrap().push(p)),
        pulse: Arc::new(|| {}),
        apply_flags: Arc::new(|_, _| Ok(Default::default())),
        custody_behind: Arc::new(|_, _| Ok(Default::default())), follow_numbering: Arc::new(|_, _| Ok(())),
        limit: None,
    };
    let result = backup::run_imap_account(ctx).await;
    let frames = frames.lock().unwrap().clone();
    (result, frames)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_never_opens_leaves_the_other_folders_backed_up() {
    let server = MockImap::start(three_folders().fault(Trigger::with("SELECT", "Outbox"), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let (result, frames) = run(&server, root.path()).await;

    let result = result.expect("one bad folder does not fail the account's run");
    assert_eq!(stored(root.path(), "INBOX"), 3);
    assert_eq!(stored(root.path(), "Work"), 2, "the folder listed after the bad one is still backed up");
    assert_eq!(result.emails_backed_up, 5);
    assert_eq!(result.errors, 1, "the folder that was not backed up is counted");
    let why = result.error_message.expect("the run says what it left out");
    assert!(why.contains("Outbox was not backed up"), "{why}");
    let last = frames.last().expect("a terminal frame");
    assert!(!last.active);
    assert_eq!(last.completed_emails, 5);
    assert_eq!(last.errors, 1);
    assert_eq!(last.completed_folders, 1, "a resumed run starts again at the folder that was left out");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_drops_once_on_a_folder_is_asked_again() {
    let server = MockImap::start(three_folders().fault(Trigger::nth_with("SELECT", "Outbox", 1), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let (result, _) = run(&server, root.path()).await;

    let result = result.expect("a dropped connection is not a failed run");
    assert_eq!(result.errors, 0, "{:?}", result.error_message);
    assert_eq!(stored(root.path(), "Outbox"), 1);
    assert_eq!(result.emails_backed_up, 6);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_where_no_folder_opens_still_fails() {
    let server = MockImap::start(three_folders().fault(Trigger::on("SELECT"), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let (result, _) = run(&server, root.path()).await;

    assert!(result.is_err(), "nothing was read, so the scheduler must retry the run");
}

async fn status(server: &MockImap, root: &Path) -> Result<backup::AccountBackupStatus, String> {
    backup::get_backup_status(&pool(), "acct", &config_for(server), root, None, None, None, &Default::default()).await
}

#[tokio::test(flavor = "multi_thread")]
async fn verification_counts_folders_without_listing_their_messages() {
    let server = MockImap::start(three_folders());
    let root = tempfile::tempdir().expect("tempdir");

    let status = status(&server, root.path()).await.expect("status");

    assert_eq!(status.total_server, 6);
    assert_eq!(server.count_commands("FETCH"), 0, "a count needs no per-message listing");
}

#[tokio::test(flavor = "multi_thread")]
async fn verification_never_reports_a_folder_it_could_not_read_as_empty() {
    let server = MockImap::start(three_folders().fault(Trigger::with("SELECT", "Outbox"), Action::DropConnection));
    let root = tempfile::tempdir().expect("tempdir");

    let error = status(&server, root.path()).await.err().expect("a half-read account has no coverage figure");

    // A catalog key and the folder: the app words it, in the user's language.
    assert_eq!(error, "errors.backupFolderUnreadable: Outbox");
}

#[tokio::test(flavor = "multi_thread")]
async fn verification_counts_a_folder_the_server_refuses_as_empty() {
    let server = MockImap::start(
        three_folders().fault(Trigger::with("SELECT", "Outbox"), Action::RefuseWith("NO".into(), "no such mailbox".into())),
    );
    let root = tempfile::tempdir().expect("tempdir");

    let status = status(&server, root.path()).await.expect("a refusal is the server's answer, not a lost read");

    assert_eq!(status.total_server, 5);
}
