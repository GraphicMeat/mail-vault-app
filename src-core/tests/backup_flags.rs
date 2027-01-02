//! Read and starred marks of mail the vault already holds, refreshed by a
//! backup run: before the download, only where a copy differs, in batches, each
//! one counted as progress.

mod common;

use common::{config_for, pool};
use mailvault_core::archive::{ArchiveCtx, ArchiveGate, ArchiveSinks};
use mailvault_core::backup::{self, BackupRunContext, CUSTODY_PAGE, FLAG_BATCH};
use mailvault_core::vault_registry::VaultRegistry;
use mock_imap::state::synthetic_mailbox;
use mock_imap::{MockImap, Scenario};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

fn stored(root: &Path) -> usize {
    let cur = mailvault_core::vault_files::cur_path(root, "acct", "INBOX");
    std::fs::read_dir(cur).map(|d| d.flatten().count()).unwrap_or(0)
}

/// The vault holds uids `1..=n` of INBOX already, named with `letters`.
fn seed(root: &Path, n: usize, letters: &str) {
    let cur = mailvault_core::vault_files::cur_path(root, "acct", "INBOX");
    std::fs::create_dir_all(&cur).unwrap();
    for uid in 1..=n {
        std::fs::write(cur.join(format!("{uid}{}{letters}.eml", mailvault_core::maildir::INFO_PREFIX)), b"Subject: held\r\n\r\nbody").unwrap();
    }
}

/// `(batch size, files in the vault at that moment)` per flag call, how often
/// the run reported progress, and the files in the vault after it. The held
/// copies lack the `A` a backup gives them, so every one of them is behind.
/// `stop_after_one` cancels in the first call.
async fn run(server_count: u32, held: usize, stop_after_one: bool) -> (Vec<(usize, usize)>, usize, usize) {
    let (calls, pulses, stored) = run_with(server_count, held, "", stop_after_one, Ok(HashSet::new())).await;
    (calls.into_iter().map(|(uids, files)| (uids.len(), files)).collect(), pulses, stored)
}

async fn run_with(
    server_count: u32,
    held: usize,
    letters: &str,
    stop_after_one: bool,
    entries_behind: Result<HashSet<u32>, String>,
) -> (Vec<(Vec<u32>, usize)>, usize, usize) {
    let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", server_count)));
    let root = tempfile::tempdir().unwrap();
    seed(root.path(), held, letters);
    let app = tempfile::tempdir().unwrap();
    let config = config_for(&server);
    let gate: ArchiveGate = Arc::new(|work| work());
    let cancel = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let pulses = Arc::new(AtomicUsize::new(0));
    let ctx = BackupRunContext {
        account_id: "acct".to_string(),
        account_json: serde_json::json!({
            "email": config.email, "password": config.password, "imapHost": config.host,
            "imapPort": config.port, "imapSecure": config.secure,
        })
        .to_string(),
        account: config,
        app_dir: app.path().to_path_buf(),
        mirror_root: None,
        cancel: cancel.clone(),
        watch: Default::default(),
        plan: Default::default(),
        custody_forget: Arc::new(|_, _| {}),
        skip_folders: 0,
        mailbox_concurrency: 1,
        message_concurrency: 5,
        archive_ctx: Arc::new(ArchiveCtx {
            root: root.path().to_path_buf(),
            pool: Arc::new(pool()),
            gate,
            sinks: ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
            registry: Arc::new(VaultRegistry::open(app.path(), root.path())),
        }),
        on_progress: Arc::new(|_| {}),
        pulse: Arc::new({
            let pulses = pulses.clone();
            move || {
                pulses.fetch_add(1, Ordering::SeqCst);
            }
        }),
        apply_flags: Arc::new({
            let (calls, root) = (calls.clone(), root.path().to_path_buf());
            move |_, changes| {
                calls.lock().unwrap().push((changes.iter().map(|c| c.uid).collect(), stored(&root)));
                if stop_after_one {
                    cancel.store(true, Ordering::SeqCst);
                }
                Ok(Default::default())
            }
        }),
        custody_behind: Arc::new(move |_, _| entries_behind.clone()), follow_numbering: Arc::new(|_, _| Ok(())),
        limit: None,
    };
    backup::run_imap_account(ctx).await.expect("the run itself does not error");
    let calls = calls.lock().unwrap().clone();
    (calls, pulses.load(Ordering::SeqCst), stored(root.path()))
}

/// After the download the list of server flags is hours old on a big folder,
/// and a run stopped before the end never got there.
#[tokio::test(flavor = "multi_thread")]
async fn held_mail_gets_its_flags_before_new_mail_is_downloaded() {
    let (calls, _, stored) = run(5, 2, false).await;
    assert_eq!(calls, vec![(2, 2)], "both held copies, while only they are in the vault");
    assert_eq!(stored, 5, "the new mail follows");
}

#[tokio::test(flavor = "multi_thread")]
async fn flags_go_in_batches_and_each_batch_is_progress() {
    let held = FLAG_BATCH + 1;
    let (calls, pulses, _) = run(held as u32, held, false).await;
    assert_eq!(calls.iter().map(|c| c.0).collect::<Vec<_>>(), vec![FLAG_BATCH, 1]);
    assert_eq!(pulses, 2 + held.div_ceil(CUSTODY_PAGE) + 2 + held, "the look at what is held, the listing, each page compared, each batch written, each size looked at");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_run_stops_between_batches() {
    let held = FLAG_BATCH + 1;
    let (calls, _, stored) = run(held as u32 + 1, held, true).await;
    assert_eq!(calls.len(), 1);
    assert_eq!(stored, held, "nothing is downloaded after the stop");
}

/// Every message of the folder was handed over on every run, whatever its
/// copies said.
#[tokio::test(flavor = "multi_thread")]
async fn only_messages_whose_marks_differ_are_written() {
    let none = Ok(HashSet::new());
    let letters = "A"; // unread and archived, which is what the server's plain messages come to
    let (calls, pulses, _) = run_with(4, 4, letters, false, none).await;
    assert!(calls.is_empty(), "every copy says what the server says: {calls:?}");
    assert!(pulses > 0, "the comparison itself is progress");

    let (calls, _, _) = run_with(4, 4, letters, false, Ok(HashSet::from([3]))).await;
    assert_eq!(calls, vec![(vec![3], 4)], "a mail database entry left behind is still healed");

    let (calls, _, _) = run_with(4, 4, letters, false, Err("closed".into())).await;
    assert_eq!(calls, vec![(vec![1, 2, 3, 4], 4)], "not known is written, as before");
}
