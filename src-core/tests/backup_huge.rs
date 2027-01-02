//! What keeps a backup of a huge mailbox short: a message under several Gmail
//! labels is downloaded once, several messages go in one request, a run that
//! was cut short goes on from the list it had, and a copy of the wrong size is
//! made good. And what an account may set instead of a full copy: All Mail
//! alone, or an archive that lives in the backup folder.

mod common;

use common::{config_for, eml, pool};
use mailvault_core::archive::{ArchiveCtx, ArchiveSinks};
use mailvault_core::backup::{self, BackupPlan, BackupResult, BackupRunContext};
use mailvault_core::maildir::{mirror_cur, mirror_filename, read_generation, write_generation};
use mailvault_core::message_store;
use mailvault_core::transfer_limits::{Allowance, BackgroundLimit, Clock};
use mailvault_core::vault_registry::VaultRegistry;
use mock_imap::state::{synthetic_mailbox, GmailMsg, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const ALL_MAIL: &str = "[Gmail]/All Mail";

struct Rig {
    server: MockImap,
    vault: tempfile::TempDir,
    mirror: Option<tempfile::TempDir>,
    app: tempfile::TempDir,
    folders: usize,
    messages: usize,
    plan: BackupPlan,
    forgotten: Arc<std::sync::Mutex<Vec<u32>>>,
    numbering_fails: bool,
}

impl Rig {
    fn new(scenario: Scenario) -> Self {
        let dir = || tempfile::tempdir().unwrap();
        Rig { server: MockImap::start(scenario), vault: dir(), mirror: None, app: dir(), folders: 1, messages: 5, plan: BackupPlan::default(), forgotten: Arc::default(), numbering_fails: false }
    }

    fn at_once(mut self, folders: usize, messages: usize) -> Self {
        (self.folders, self.messages) = (folders, messages);
        self
    }

    async fn run(&self) -> BackupResult {
        self.run_with(None).await
    }

    async fn run_with(&self, limit: Option<BackgroundLimit>) -> BackupResult {
        self.try_run(limit).await.expect("the run itself does not error")
    }

    async fn try_run(&self, limit: Option<BackgroundLimit>) -> Result<BackupResult, String> {
        let account = config_for(&self.server);
        let archive_ctx = Arc::new(ArchiveCtx {
            root: self.vault.path().into(),
            pool: Arc::new(pool()),
            gate: Arc::new(|work| work()),
            sinks: ArchiveSinks { emit: Arc::new(|_, _| {}), custody_append: Arc::new(|_, _, _| Ok(0)) },
            registry: Arc::new(VaultRegistry::open(self.app.path(), self.vault.path())),
        });
        let ctx = BackupRunContext {
            account_id: "acct".into(),
            account_json: String::new(),
            account,
            app_dir: self.app.path().into(),
            mirror_root: self.mirror.as_ref().map(|m| m.path().to_str().unwrap().into()),
            cancel: Arc::default(),
            watch: Default::default(),
            skip_folders: 0,
            mailbox_concurrency: self.folders,
            message_concurrency: self.messages,
            archive_ctx,
            on_progress: Arc::new(|_| {}),
            pulse: Arc::new(|| {}),
            apply_flags: Arc::new(|_, _| Ok(Default::default())),
            custody_behind: Arc::new(|_, _| Ok(Default::default())),
            follow_numbering: {
                let (root, fails) = (self.vault.path().to_path_buf(), self.numbering_fails);
                Arc::new(move |mailbox, new| {
                    if fails {
                        return Err("the disk is read-only".into());
                    }
                    let dir = message_store::mailbox_dir(&root, "acct", mailbox);
                    if read_generation(&dir).is_none() {
                        write_generation(&dir, new.was)?;
                    }
                    message_store::repair_generation(&dir, new.now, &new.ids, &Default::default());
                    Ok(())
                })
            },
            limit,
            plan: self.plan.clone(),
            custody_forget: {
                let forgotten = Arc::clone(&self.forgotten);
                Arc::new(move |_, uids| forgotten.lock().unwrap().extend(uids))
            },
        };
        backup::run_imap_account(ctx).await
    }

    fn cur(&self, mailbox: &str) -> PathBuf {
        mailvault_core::vault_files::cur_path(self.vault.path(), "acct", mailbox)
    }

    fn mirror_cur(&self, mailbox: &str) -> PathBuf {
        mirror_cur(self.mirror.as_ref().unwrap().path(), "user@example.com", mailbox).unwrap()
    }

    fn vault(&self, mailbox: &str) -> BTreeMap<String, Vec<u8>> {
        files(self.cur(mailbox))
    }

    /// The uid sets of every whole-message download, in order.
    fn downloads(&self) -> Vec<String> {
        self.server
            .commands()
            .iter()
            .filter(|c| c.contains("BODY.PEEK[]"))
            .map(|c| c.split("FETCH ").nth(1).unwrap().split(' ').next().unwrap().to_string())
            .collect()
    }
}

fn files(dir: PathBuf) -> BTreeMap<String, Vec<u8>> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Default::default() };
    entries.flatten().map(|e| (e.file_name().into_string().unwrap(), std::fs::read(e.path()).unwrap())).collect()
}

fn write(dir: PathBuf, uid: u32, raw: &[u8]) {
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(mirror_filename(uid, &["archived".into()])), raw).unwrap();
}

/// How many messages a uid set such as `1:3,7` names.
fn messages_in(set: &str) -> usize {
    set.split(',')
        .map(|part| match part.split_once(':') {
            Some((a, b)) => b.parse::<usize>().unwrap() - a.parse::<usize>().unwrap() + 1,
            None => 1,
        })
        .sum()
}

fn raw_of(server: &MockImap, mailbox: &str, uid: u32) -> Vec<u8> {
    let state = server.state();
    let mailbox = state.mailboxes.iter().find(|m| m.name == mailbox).unwrap();
    mailbox.messages.iter().find(|m| m.uid == uid).unwrap().raw.clone()
}

// ── Each Gmail message once ─────────────────────────────────────────────────

fn labelled(n: usize) -> Scenario {
    (0..n).fold(Scenario::gmail(), |s, i| {
        s.gmail_message(GmailMsg::new(eml(&format!("Mail {i}"), "a@b.c", "text")).labels(&["\\Inbox", "Work"]).flags(&["\\Seen"]))
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_under_three_labels_is_downloaded_once() {
    for folders in [1, 3] {
        let rig = Rig::new(labelled(7)).at_once(folders, 5);
        let result = rig.run().await;

        assert_eq!(result.errors, 0, "{:?}", result.error_message);
        assert_eq!(rig.downloads().iter().map(|set| messages_in(set)).sum::<usize>(), 7, "{:?}", rig.downloads());
        let inbox = rig.vault("INBOX");
        assert_eq!(inbox.len(), 7);
        assert!(inbox.keys().all(|name| name.ends_with("AS.eml")), "{:?}", inbox.keys());
        for other in ["Work", ALL_MAIL] {
            let mut copies: Vec<_> = rig.vault(other).into_values().collect();
            let mut originals: Vec<_> = inbox.values().cloned().collect();
            copies.sort();
            originals.sort();
            assert_eq!(copies, originals, "{other}");
        }
        assert_eq!(result.emails_backed_up, 21, "a local copy is a saved message too");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_copy_is_never_copied_to_another_label() {
    let rig = Rig::new(labelled(1));
    let raw = raw_of(&rig.server, "INBOX", 1);
    write(rig.cur("INBOX"), 1, &raw[..raw.len() - 9]);
    rig.run().await;
    assert_eq!(rig.vault("INBOX").into_values().collect::<Vec<_>>(), vec![raw.clone()]);
    assert_eq!(rig.vault(ALL_MAIL).into_values().collect::<Vec<_>>(), vec![raw]);
}

// ── Sizes ───────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_cut_short_is_made_good_on_both_sides() {
    let mut rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
    rig.mirror = Some(tempfile::tempdir().unwrap());
    let raw = |uid| raw_of(&rig.server, "INBOX", uid);
    let cut = |uid| raw(uid)[..40].to_vec();
    // 1 is damaged in the vault, 2 in the backup folder alone, 3 nowhere.
    for (uid, vault, mirror) in [(1, cut(1), cut(1)), (2, raw(2), cut(2)), (3, raw(3), raw(3))] {
        write(rig.cur("INBOX"), uid, &vault);
        write(rig.mirror_cur("INBOX"), uid, &mirror);
    }

    let result = rig.run().await;

    assert_eq!(result.errors, 0, "{:?}", result.error_message);
    assert_eq!(rig.downloads(), ["1"], "a good vault copy repairs the backup folder without a download");
    let whole = vec![raw(1), raw(2), raw(3)];
    assert_eq!(rig.vault("INBOX").into_values().collect::<Vec<_>>(), whole);
    assert_eq!(files(rig.mirror_cur("INBOX")).into_values().collect::<Vec<_>>(), whole);

    rig.run().await;
    assert_eq!(rig.downloads(), ["1"], "a checked copy is not fetched again");
}

#[tokio::test(flavor = "multi_thread")]
async fn another_message_filed_under_the_uid_is_kept_and_the_servers_one_counts_as_failed() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
    let imported = b"Message-ID: <import@x>\r\n\r\nthe only copy".to_vec();
    write(rig.cur("INBOX"), 1, &imported);
    for _ in 0..2 {
        let result = rig.run().await;
        assert!(result.errors == 1 && result.error_message.as_ref().is_some_and(|why| why.contains("INBOX")), "{:?}", result.error_message);
    }
    assert_eq!(rig.vault("INBOX").into_values().collect::<Vec<_>>(), vec![imported]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_is_wrong_about_sizes_costs_a_few_messages_not_the_mailbox() {
    let rows: String = (1..=30).map(|n| format!("* {n} FETCH (UID {n} FLAGS () RFC822.SIZE 9)\r\n")).collect();
    let rig = Rig::new(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 30))
            .fault(Trigger::with("FETCH", "1:*"), Action::RespondRaw(format!("{rows}{{tag}} OK done\r\n"))),
    );
    let result = rig.run().await;
    assert_eq!((result.errors, rig.vault("INBOX").len()), (0, 30));
    let messages = rig.downloads().iter().map(|set| messages_in(set)).sum::<usize>();
    assert!(messages <= 35, "{:?}", rig.downloads());
    rig.run().await;
    let again = rig.downloads().iter().map(|set| messages_in(set)).sum::<usize>() - messages;
    assert!(again <= 5, "{:?}", rig.downloads());
}

// ── How many at once ────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn free_takes_one_message_at_a_time_and_premium_five() {
    for (messages, sets) in [(1, vec!["7", "6", "5", "4", "3", "2", "1"]), (5, vec!["3:7", "1:2"])] {
        let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 7))).at_once(1, messages);
        assert_eq!(rig.run().await.emails_backed_up, 7);
        assert_eq!(rig.downloads(), sets);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn one_big_folder_gets_every_free_lane() {
    let rig = Rig::new(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 40))
            .fault(Trigger::with("FETCH", "BODY.PEEK[]"), Action::Delay(std::time::Duration::from_millis(150))),
    )
    .at_once(3, 5);
    assert_eq!(rig.run().await.emails_backed_up, 40);
    assert_eq!(rig.server.peak_connections(), 3, "fifteen messages over three connections");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_provider_that_says_slow_down_gets_fewer_at_once_then_a_pause() {
    let refused = |times: std::ops::RangeInclusive<usize>| {
        times.fold(Scenario::new().mailbox(synthetic_mailbox("INBOX", 12)), |s, n| {
            s.fault(Trigger::nth_with("FETCH", "BODY.PEEK[]", n), Action::throttled())
        })
    };
    let rig = Rig::new(refused(1..=1)).at_once(3, 5);
    let result = rig.run().await;
    assert!(result.success && !result.cancelled, "{:?}", result.error_message);
    assert_eq!((result.errors, rig.vault("INBOX").len()), (0, 12));

    // Refused down to the last lane: the run pauses, as before.
    let rig = Rig::new(refused(1..=20)).at_once(3, 5);
    let result = rig.run().await;
    assert!(result.cancelled);
    assert_eq!(result.error_message.as_deref(), Some("errors.backupProviderLimit"));
}

// ── Going on where a run stopped ────────────────────────────────────────────

/// Lets `looks` checks through, then the day is spent.
fn spent_after(looks: usize) -> BackgroundLimit {
    let seen = AtomicUsize::new(0);
    let allowance = move || {
        let used = if seen.fetch_add(1, Ordering::SeqCst) < looks { 0 } else { 500 };
        Some(Allowance { limit_bytes: 500, used_bytes: used })
    };
    BackgroundLimit::with_allowance(Arc::new(allowance), Clock::pinned(1_773_144_000_000)).check_every(1)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resumed_run_downloads_from_its_list_without_waiting_for_a_new_one() {
    // Neither the listing with sizes nor the plain one that follows it.
    let refused = |s: Scenario, n| s.fault(Trigger::nth_with("FETCH", "1:*", n), Action::Respond("NO".into(), "not now".into()));
    let inbox = Scenario::new().without_cap("CONDSTORE").mailbox(synthetic_mailbox("INBOX", 6)).mailbox(synthetic_mailbox("Work", 0));
    let rig = Rig::new([2, 3].into_iter().fold(inbox, refused));
    assert!(rig.run_with(Some(spent_after(4))).await.cancelled);
    assert_eq!(rig.vault("INBOX").len(), 2);

    let result = rig.run().await;
    assert_eq!(result.errors, 1, "the folder was not listed");
    assert_eq!(rig.vault("INBOX").len(), 6, "the saved list was enough");
    assert_eq!(result.emails_backed_up, 4);
    assert_eq!(rig.downloads().iter().map(|set| messages_in(set)).sum::<usize>(), 6, "nothing twice");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resumed_run_takes_new_mail_and_forgets_deleted_mail() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 6)));
    assert!(rig.run_with(Some(spent_after(4))).await.cancelled);
    rig.server.mutate(|state| {
        let inbox = &mut state.mailboxes[0];
        inbox.messages.retain(|m| m.uid != 2);
        inbox.add(Message::new(7, eml("New", "a@b.c", "text")).with_modseq(100));
        inbox.highest_modseq = 100;
    });

    let result = rig.run().await;
    assert_eq!((result.errors, result.emails_backed_up), (0, 4), "{:?}", result.error_message);
    let uids: Vec<String> = rig.vault("INBOX").keys().map(|name| name[..1].to_string()).collect();
    assert_eq!(uids, ["1", "3", "4", "5", "6", "7"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_list_from_before_the_folder_was_recreated_is_not_used() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 4)));
    assert!(rig.run_with(Some(spent_after(2))).await.cancelled);
    rig.server.mutate(|state| {
        state.mailboxes[0].uid_validity += 1;
        state.mailboxes[0].messages[0].raw = eml("Other", "a@b.c", "text").into_bytes();
    });
    let result = rig.run().await;
    assert_eq!((result.errors, result.emails_backed_up), (0, 4), "{:?}", result.error_message);
    assert_eq!(rig.vault("INBOX").into_values().next().unwrap(), raw_of(&rig.server, "INBOX", 1));
}

// ── Only what changed ───────────────────────────────────────────────────────

/// The commands that list a folder: `whole`, `changes` or `uids`.
fn listings(rig: &Rig) -> Vec<&'static str> {
    let kind = |c: &String| match c {
        c if c.contains("CHANGEDSINCE") => Some("changes"),
        c if c.contains("1:*") => Some("whole"),
        c if c.contains("SEARCH ALL") => Some("uids"),
        _ => None,
    };
    rig.server.commands().iter().filter_map(kind).collect()
}

fn list_file(rig: &Rig) -> PathBuf {
    rig.cur("INBOX").with_file_name(".backup-list.json")
}

#[tokio::test(flavor = "multi_thread")]
async fn after_the_first_run_only_changes_are_asked_for() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 5)));
    rig.run().await;
    rig.run().await;
    assert_eq!(listings(&rig), ["whole"], "nothing changed, nothing is listed");

    let change = |modseq: u64, work: &dyn Fn(&mut mock_imap::state::Mailbox)| {
        rig.server.mutate(|state| {
            work(&mut state.mailboxes[0]);
            state.mailboxes[0].highest_modseq = modseq;
        })
    };
    change(100, &|inbox| {
        inbox.add(Message::new(6, eml("New", "a@b.c", "text")).with_modseq(100));
    });
    assert_eq!(rig.run().await.emails_backed_up, 1);
    assert_eq!(listings(&rig), ["whole", "changes"]);

    change(200, &|inbox| {
        inbox.messages.retain(|m| m.uid != 3);
        inbox.add(Message::new(7, eml("Newer", "a@b.c", "text")).with_modseq(200));
    });
    let result = rig.run().await;
    assert_eq!((result.emails_backed_up, result.errors), (1, 0));
    assert_eq!(listings(&rig), ["whole", "changes", "changes", "uids"], "a deleted message is noticed by the count");
    assert!(!std::fs::read_to_string(list_file(&rig)).unwrap().contains("[3,"), "and forgotten");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_whole_listing_comes_when_changes_do_not_add_up_and_once_a_week() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
    rig.run().await;
    // A message no change names.
    rig.server.mutate(|state| {
        state.mailboxes[0].add(Message::new(4, eml("Quiet", "a@b.c", "text")).with_modseq(0));
    });
    assert_eq!(rig.run().await.emails_backed_up, 1);
    assert_eq!(listings(&rig), ["whole", "uids", "whole"]);

    let mut list: serde_json::Value = serde_json::from_slice(&std::fs::read(list_file(&rig)).unwrap()).unwrap();
    list["listed"] = (list["listed"].as_i64().unwrap() - 8 * 24 * 60 * 60 * 1000).into();
    std::fs::write(list_file(&rig), list.to_string()).unwrap();
    rig.run().await;
    assert_eq!(listings(&rig), ["whole", "uids", "whole", "whole"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn big_messages_wait_for_the_small_ones() {
    let inbox = (1..=6).fold(synthetic_mailbox("INBOX", 0), |inbox, n| {
        let body = if n % 3 == 0 { "x".repeat(1_100_000) } else { "text".into() };
        inbox.push(eml(&format!("Mail {n}"), "a@b.c", &body))
    });
    let rig = Rig::new(Scenario::new().mailbox(inbox)).at_once(1, 1);
    assert_eq!(rig.run().await.emails_backed_up, 6);
    assert_eq!(rig.downloads(), ["5", "4", "2", "1", "6", "3"]);
}

// ── What the account is set to keep ─────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn labels_are_copied_from_an_all_mail_the_vault_already_holds() {
    // A vault from before lists were kept: All Mail is full, no label is.
    let rig = Rig::new(labelled(7)).at_once(3, 5);
    for uid in 1..=7 {
        write(rig.cur(ALL_MAIL), uid, &raw_of(&rig.server, ALL_MAIL, uid));
    }
    let result = rig.run().await;
    assert_eq!((result.errors, rig.vault("INBOX").len(), rig.vault("Work").len()), (0, 7, 7), "{:?}", result.error_message);
    assert!(rig.downloads().is_empty(), "{:?}", rig.downloads());

    // And with its list, when a new label appears.
    rig.server.mutate(|state| {
        let mut later = state.mailboxes.iter().find(|m| m.name == "Work").unwrap().clone();
        later.name = "A later label".into();
        state.mailboxes.insert(0, later);
    });
    rig.run().await;
    assert_eq!(rig.vault("A later label").len(), 7);
    assert!(rig.downloads().is_empty(), "{:?}", rig.downloads());
}

fn with_junk() -> Scenario {
    labelled(3)
        .gmail_message(GmailMsg::new(eml("Offer", "a@b.c", "text")).labels(&["\\Spam"]))
        .gmail_message(GmailMsg::new(eml("Gone", "a@b.c", "text")).labels(&["\\Trash"]))
}

/// The folders under `root` that hold a message.
fn folders_with_mail(root: PathBuf) -> Vec<String> {
    let mut found: Vec<String> = walkdir::WalkDir::new(&root)
        .into_iter()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "eml"))
        .map(|e| e.path().parent().unwrap().parent().unwrap().strip_prefix(&root).unwrap().to_string_lossy().into_owned())
        .collect();
    found.sort();
    found.dedup();
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn all_mail_only_keeps_each_email_once() {
    for (junk, folders) in [(false, vec!["[Gmail]/All Mail"]), (true, vec!["[Gmail]/All Mail", "[Gmail]/Spam", "[Gmail]/Trash"])] {
        let mut rig = Rig::new(with_junk()).at_once(3, 5);
        rig.mirror = Some(tempfile::tempdir().unwrap());
        rig.plan = BackupPlan { only_all_mail: true, junk, ..Default::default() };
        let result = rig.run().await;
        assert_eq!((result.errors, result.emails_backed_up), (0, 2 + folders.len()), "{:?}", result.error_message);
        assert_eq!(folders_with_mail(rig.mirror.as_ref().unwrap().path().join("user@example.com")), folders);
        assert_eq!(rig.vault(ALL_MAIL).len(), 3, "the computer has a copy too");
        assert!(rig.vault("INBOX").is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn without_an_all_mail_folder_every_folder_is_kept() {
    let mut rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)).mailbox(synthetic_mailbox("Sent", 2)));
    rig.plan = BackupPlan { only_all_mail: true, ..Default::default() };
    assert_eq!(rig.run().await.emails_backed_up, 4);
}

fn archive(scenario: Scenario) -> Rig {
    let mut rig = Rig::new(scenario).at_once(3, 5);
    rig.mirror = Some(tempfile::tempdir().unwrap());
    rig.plan = BackupPlan { only_all_mail: true, archive: true, ..Default::default() };
    rig
}

impl Rig {
    /// Every message file of the account in the vault.
    fn on_this_computer(&self) -> Vec<String> {
        folders_with_mail(self.vault.path().join("Maildir/acct"))
    }

    fn drive(&self, mailbox: &str) -> Vec<Vec<u8>> {
        files(self.mirror_cur(mailbox)).into_values().collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_lives_in_the_backup_folder_alone_as_plain_eml() {
    let rig = archive(labelled(7));
    let result = rig.run().await;
    assert_eq!((result.errors, result.emails_backed_up), (0, 7), "{:?}", result.error_message);
    assert_eq!(rig.on_this_computer(), Vec::<String>::new());
    // What the server sent, byte for byte, in files any mail app opens.
    let names: Vec<String> = files(rig.mirror_cur(ALL_MAIL)).into_keys().collect();
    assert!(names.iter().all(|n| n.ends_with("AS.eml")), "{names:?}");
    let mut sent: Vec<_> = (1..=7).map(|uid| raw_of(&rig.server, ALL_MAIL, uid)).collect();
    let mut kept = rig.drive(ALL_MAIL);
    sent.sort();
    kept.sort();
    assert_eq!(kept, sent);
    let changing: Vec<String> = rig.server.commands().into_iter().filter(|c| [" STORE ", "EXPUNGE", " MOVE ", " APPEND "].iter().any(|verb| c.contains(verb))).collect();
    assert!(changing.is_empty(), "the server is only read: {changing:?}");

    let coverage = backup::coverage_of(rig.vault.path(), "acct", Some(0)).unwrap();
    assert_eq!((coverage.archive, coverage.emails, coverage.copied, coverage.complete), (true, 7, Some(7), true));
    let unique = coverage.unique.expect("every folder was listed");
    assert_eq!((unique.emails, unique.vault, unique.copied), (7, 7, Some(7)), "the archive is the copy that counts");
    let drive = rig.mirror.as_ref().map(|m| m.path());
    let status = backup::get_backup_status(&pool(), "acct", &config_for(&rig.server), rig.vault.path(), drive, None, None, &rig.plan).await.unwrap();
    assert_eq!((status.archive, status.exact, status.total_server), (true, true, 7), "only All Mail is compared");
    let checked = status.unique.expect("listed");
    assert_eq!((checked.emails, checked.vault, checked.copied), (7, 7, Some(7)));
}

/// A year in a drawer: the lists are old, mail came and mail was deleted.
#[tokio::test(flavor = "multi_thread")]
async fn a_backup_folder_unplugged_for_a_year_goes_on_with_the_new_mail_alone() {
    for archived in [true, false] {
        let mut rig = archive(labelled(5));
        if !archived {
            rig.plan = BackupPlan::default();
        }
        rig.run().await;
        let downloads = rig.downloads().len();
        let before = files(rig.mirror_cur(ALL_MAIL));
        let list = rig.cur(ALL_MAIL).with_file_name(".backup-list.json");
        let mut kept: serde_json::Value = serde_json::from_slice(&std::fs::read(&list).unwrap()).unwrap();
        for at in ["listed", "since"] {
            kept[at] = (kept[at].as_i64().unwrap() - 366 * 24 * 60 * 60 * 1000).into();
        }
        std::fs::write(&list, kept.to_string()).unwrap();
        rig.server.mutate(|state| {
            for mailbox in &mut state.mailboxes {
                mailbox.messages.retain(|m| m.uid != 2);
                mailbox.highest_modseq += 100;
            }
            state.add_gmail_message(GmailMsg::new(eml("A year later", "a@b.c", "text")));
        });

        let result = rig.run().await;
        assert_eq!((result.errors, result.emails_backed_up), (0, 1), "{:?}", result.error_message);
        assert_eq!(rig.downloads().len(), downloads + 1);
        let after = files(rig.mirror_cur(ALL_MAIL));
        assert_eq!(after.len(), 6);
        assert!(before.iter().all(|(name, raw)| after.get(name) == Some(raw)), "mail deleted on the server stays, and nothing was rewritten");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_goes_on_from_another_computer() {
    let mut rig = archive(labelled(5));
    rig.run().await;
    let downloads = rig.downloads().len();
    rig.vault = tempfile::tempdir().unwrap();
    rig.app = tempfile::tempdir().unwrap();
    let result = rig.run().await;
    assert_eq!((result.errors, result.emails_backed_up, rig.downloads().len()), (0, 0, downloads), "{:?}", result.error_message);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_the_server_numbered_anew_never_mixes_with_the_old_archive() {
    let rig = archive(labelled(4));
    rig.run().await;
    let before = files(rig.mirror_cur(ALL_MAIL));
    rig.server.mutate(|state| {
        let all = state.mailboxes.iter_mut().find(|m| m.name == ALL_MAIL).unwrap();
        all.uid_validity += 1;
        all.messages[0].raw = eml("Another message", "a@b.c", "text").into_bytes();
    });
    let result = rig.run().await;
    assert_eq!((result.errors, result.emails_backed_up), (0, 4), "{:?}", result.error_message);
    assert_eq!(rig.drive(ALL_MAIL)[0], raw_of(&rig.server, ALL_MAIL, 1));
    assert_eq!(files(rig.mirror_cur("[Gmail]/All Mail (1)")), before, "the old files are set aside, not lost");
    rig.run().await;
    assert_eq!(files(rig.mirror_cur("[Gmail]/All Mail (1)")), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_deleted_from_an_archive() {
    let rig = archive(labelled(3));
    rig.run().await;
    let drive = rig.mirror.as_ref().unwrap().path();
    let purge = |root, status| backup::purge_uids(rig.app.path(), root, Some(status), "user@example.com", ALL_MAIL, &[1, 2]).unwrap();
    assert_eq!(purge(Some(drive), "ready").removed, 0);
    // Asked for while the drive was away: the next run drops the request.
    assert_eq!(purge(None, "unavailable").queued, 2);
    rig.run().await;
    assert_eq!(rig.drive(ALL_MAIL).len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_without_its_backup_folder_downloads_nothing() {
    let mut rig = archive(labelled(3));
    let drive = rig.mirror.take().unwrap();
    assert_eq!(rig.try_run(None).await.err().unwrap(), "errors.backupArchiveNeedsFolder");
    // Configured, and gone.
    rig.mirror = Some(drive);
    std::fs::remove_dir_all(rig.mirror.as_ref().unwrap().path()).unwrap();
    assert!(rig.try_run(None).await.is_err());
    assert!(rig.downloads().is_empty());
    assert!(!rig.mirror.as_ref().unwrap().path().exists(), "the folder of an unplugged drive is never made");
    assert!(rig.on_this_computer().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_archive_copy_is_downloaded_again_and_an_unknown_one_counts_as_failed() {
    let rig = archive(labelled(3));
    let raw = raw_of(&rig.server, ALL_MAIL, 1);
    write(rig.mirror_cur(ALL_MAIL), 1, &raw[..raw.len() - 9]);
    let other = b"Message-ID: <other@x>\r\n\r\nthe only copy".to_vec();
    write(rig.mirror_cur(ALL_MAIL), 2, &other);
    let result = rig.run().await;
    assert_eq!(result.errors, 1, "{:?}", result.error_message);
    let mut kept = rig.drive(ALL_MAIL);
    let mut expected = vec![raw, other, raw_of(&rig.server, ALL_MAIL, 3)];
    kept.sort();
    expected.sort();
    assert_eq!(kept, expected);
}

#[tokio::test(flavor = "multi_thread")]
async fn space_is_freed_only_where_the_archive_holds_the_same_bytes() {
    let mut rig = archive(labelled(4));
    // A full copy first: the vault and the backup folder hold every label.
    rig.plan = BackupPlan::default();
    rig.run().await;
    let inbox = rig.vault("INBOX");
    assert_eq!(rig.on_this_computer().len(), 3);
    let named = |uid: u32, dir: PathBuf| files(dir).into_keys().find(|n| n.starts_with(&format!("{uid}:"))).unwrap();
    // The Inbox copy of 1 is damaged on the drive: All Mail's still proves it.
    std::fs::write(rig.mirror_cur("INBOX").join(named(1, rig.mirror_cur("INBOX"))), b"broken").unwrap();
    // 2 is another message on this computer: nothing on the drive proves it.
    let odd = rig.cur("Work").join(named(2, rig.cur("Work")));
    std::fs::write(&odd, b"only here").unwrap();
    // 3 left the server: the copy that shows it in the app stays.
    rig.server.mutate(|state| state.mailboxes.iter_mut().for_each(|m| m.messages.retain(|m| m.uid != 3)));

    // Archive alone frees nothing.
    rig.plan = BackupPlan { only_all_mail: true, archive: true, ..Default::default() };
    rig.run().await;
    assert_eq!(rig.vault("INBOX"), inbox);

    rig.plan.free_up = true;
    let result = rig.run().await;
    assert_eq!(result.errors, 0, "{:?}", result.error_message);
    let left = |mailbox: &str| rig.vault(mailbox).keys().map(|n| n[..1].to_string()).collect::<Vec<_>>();
    assert_eq!((left("INBOX"), left("Work"), left(ALL_MAIL)), (vec!["3".to_string()], vec!["2".into(), "3".into()], vec!["3".into()]));
    assert_eq!(rig.forgotten.lock().unwrap().len(), 8);

    // Back to a full copy: this computer is filled from the drive.
    let downloads = rig.downloads().len();
    rig.plan = BackupPlan::default();
    rig.run().await;
    assert_eq!(rig.vault(ALL_MAIL).len(), 4);
    assert_eq!(rig.downloads().len(), downloads);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_copy_sets_the_backup_folders_old_numbering_aside_too() {
    let mut rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 2)));
    rig.mirror = Some(tempfile::tempdir().unwrap());
    let vault = rig.cur("INBOX").parent().unwrap().to_path_buf();
    write_generation(&vault, 1).unwrap();
    rig.run().await;
    // The vault followed the server to a new numbering: 1 is another message.
    write_generation(&vault, 2).unwrap();
    rig.server.mutate(|state| state.mailboxes[0].uid_validity = 2);
    std::fs::remove_dir_all(rig.cur("INBOX")).unwrap();
    write(rig.cur("INBOX"), 1, b"Message-ID: <new@x>\r\n\r\nnew one");
    let before = files(rig.mirror_cur("INBOX"));
    rig.run().await;
    assert_eq!(files(rig.mirror_cur("INBOX (1)")), before);
    assert_eq!(rig.vault("INBOX").len(), 2, "the old 1 did not come back");
}

/// Old 1 to 3 are in the vault and the backup folder. The server numbers the
/// folder anew: 1 is a new message, 2 is old 1, and the others left.
async fn numbered_anew(stamped: bool, fails: bool) -> (Rig, BackupResult, Vec<Vec<u8>>) {
    let mut rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("Projects", 3)).mailbox(synthetic_mailbox("INBOX", 1)));
    rig.mirror = Some(tempfile::tempdir().unwrap());
    if stamped {
        write_generation(rig.cur("Projects").parent().unwrap(), 1).unwrap();
    }
    rig.run().await;
    let old: Vec<_> = (1..=3).map(|uid| raw_of(&rig.server, "Projects", uid)).collect();
    rig.server.mutate(|state| {
        let folder = &mut state.mailboxes[0];
        folder.uid_validity = 2;
        folder.messages = vec![Message::exact(1, eml("new one", "a@b.c", "text")), Message::exact(2, old[0].clone())];
    });
    rig.numbering_fails = fails;
    let result = rig.run().await;
    (rig, result, old)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_the_server_numbered_anew_is_backed_up_and_the_old_mail_stays() {
    for stamped in [true, false] {
        let (rig, result, old) = numbered_anew(stamped, false).await;
        assert!(result.success && result.errors == 0, "{:?}", result.error_message);
        // The two the server dropped stay as local mail, past every number it gives.
        let now = vec![raw_of(&rig.server, "Projects", 1), old[0].clone(), old[1].clone(), old[2].clone()];
        assert_eq!(rig.vault("Projects").into_values().collect::<Vec<_>>(), now, "stamped {stamped}");
        assert_eq!(files(rig.mirror_cur("Projects")).into_values().collect::<Vec<_>>(), now);
        assert!(files(rig.cur("Projects").parent().unwrap().join("orphaned")).is_empty());
        assert_eq!(files(rig.mirror_cur("Projects (1)")).into_values().collect::<Vec<_>>(), old);

        let downloads = rig.downloads().len();
        assert_eq!(rig.run().await.errors, 0);
        assert_eq!(rig.downloads().len(), downloads, "followed once");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_numbered_anew_that_cannot_be_followed_is_named_as_failed() {
    let (rig, result, old) = numbered_anew(true, true).await;
    assert_eq!(result.errors, 1, "{:?}", result.error_message);
    assert!(result.error_message.unwrap().starts_with("Projects was not backed up"));
    assert_eq!(rig.vault("Projects").into_values().collect::<Vec<_>>(), old);
}

/// The mail host was moved: the folder is new and still empty, then half full.
/// The vault has the only copies of the rest.
#[tokio::test(flavor = "multi_thread")]
async fn an_emptied_and_renumbered_folder_keeps_its_mail_in_the_vault_folder() {
    for stamped in [true, false] {
        let mut rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("Projects", 3)).mailbox(synthetic_mailbox("INBOX", 1)));
        rig.mirror = Some(tempfile::tempdir().unwrap());
        let folder = rig.cur("Projects").parent().unwrap().to_path_buf();
        if stamped {
            write_generation(&folder, 1).unwrap();
        }
        rig.run().await;
        let old = rig.vault("Projects");
        let second = raw_of(&rig.server, "Projects", 2);
        rig.server.mutate(|state| {
            state.mailboxes[0].uid_validity = 2;
            state.mailboxes[0].messages.clear();
        });

        let result = rig.run().await;
        assert!(result.error_message.unwrap().starts_with("Projects is empty on the mail server"));
        assert_eq!(rig.vault("Projects"), old, "stamped {stamped}");
        assert_eq!(rig.run().await.errors, 0, "said once");
        assert_eq!(rig.vault("Projects"), old);

        rig.server.mutate(|state| state.mailboxes[0].messages = vec![Message::exact(1, second.clone())]);
        assert_eq!(rig.run().await.errors, 0);
        let now = rig.vault("Projects");
        assert_eq!(now.keys().next().unwrap().chars().next(), Some('1'), "{:?}", now.keys());
        assert_eq!(now.values().next(), Some(&second), "the one the server lists has its number");
        let bytes = |files: &BTreeMap<String, Vec<u8>>| files.values().cloned().collect::<std::collections::BTreeSet<_>>();
        assert_eq!((now.len(), bytes(&now)), (3, bytes(&old)));
    }
}

/// Saved mail without a Message-ID cannot be told from new mail by the list:
/// the local copy of it stays one, however often the folder is renumbered.
#[tokio::test(flavor = "multi_thread")]
async fn renumberings_do_not_pile_up_saved_mail_without_a_message_id() {
    let idless = b"From: a@b.c\r\nSubject: cron\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\n\r\nno id\r\n".to_vec();
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("Projects", 2)).mailbox(synthetic_mailbox("INBOX", 1)));
    rig.server.mutate(|s| s.mailboxes[0].messages.push(Message::exact(3, idless.clone())));
    write_generation(rig.cur("Projects").parent().unwrap(), 1).unwrap();
    rig.run().await;
    for validity in 2..=4 {
        rig.server.mutate(|s| {
            s.mailboxes[0].uid_validity = validity;
            s.mailboxes[0].messages.iter_mut().for_each(|m| m.uid += 10);
        });
        assert_eq!(rig.run().await.errors, 0);
        let held = rig.vault("Projects");
        // The server's copy and one local one, which the next folder open sets aside.
        assert_eq!((held.len(), held.values().filter(|raw| **raw == idless).count()), (4, 2), "{:?}", held.keys());
    }
}
