//! What keeps a backup of a huge mailbox short: a message under several Gmail
//! labels is downloaded once, several messages go in one request, a run that
//! was cut short goes on from the list it had, and a copy of the wrong size is
//! made good.

mod common;

use common::{config_for, eml, pool};
use mailvault_core::archive::{ArchiveCtx, ArchiveSinks};
use mailvault_core::backup::{self, BackupResult, BackupRunContext};
use mailvault_core::maildir::{mirror_cur, mirror_filename};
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
}

impl Rig {
    fn new(scenario: Scenario) -> Self {
        let dir = || tempfile::tempdir().unwrap();
        Rig { server: MockImap::start(scenario), vault: dir(), mirror: None, app: dir(), folders: 1, messages: 5 }
    }

    fn at_once(mut self, folders: usize, messages: usize) -> Self {
        (self.folders, self.messages) = (folders, messages);
        self
    }

    async fn run(&self) -> BackupResult {
        self.run_with(None).await
    }

    async fn run_with(&self, limit: Option<BackgroundLimit>) -> BackupResult {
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
            limit,
        };
        backup::run_imap_account(ctx).await.expect("the run itself does not error")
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
async fn another_message_filed_under_the_uid_is_left_alone() {
    let rig = Rig::new(Scenario::new().mailbox(synthetic_mailbox("INBOX", 1)));
    let imported = b"Message-ID: <import@x>\r\n\r\nthe only copy".to_vec();
    write(rig.cur("INBOX"), 1, &imported);
    rig.run().await;
    rig.run().await;
    assert_eq!(rig.vault("INBOX").into_values().collect::<Vec<_>>(), vec![imported]);
    assert_eq!(rig.downloads(), ["1"], "looked at once, not on every run");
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
