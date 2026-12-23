//! The delete queue against the mock IMAP server, plus a scripted send
//! (`script`) for refusals no mock fault can produce.

use super::*;
use crate::message_delete::Refusal;
use crate::message_delete_characterization_tests::{plain_state, seed_accounts, RAW};
use mailvault_core::custody::cache;
use mock_imap::state::{Mailbox, Message};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

// ── the scripted send ───────────────────────────────────────────────────────

/// What a send answers instead of the server, or `None` to send for real.
type Script = Arc<dyn Fn(&DaemonState, u32) -> Option<Result<Outcome, Refusal>> + Send + Sync>;

fn scripts() -> &'static Mutex<HashMap<PathBuf, Script>> {
    static SCRIPTS: OnceLock<Mutex<HashMap<PathBuf, Script>>> = OnceLock::new();
    SCRIPTS.get_or_init(Default::default)
}

pub(crate) fn scripted_send(state: &DaemonState, uid: u32) -> Option<Result<Outcome, Refusal>> {
    let script = scripts().lock().unwrap().get(&state.app_dir).cloned()?;
    script(state, uid)
}

/// Runs between a submit's journal write and its claim.
type Hook = Arc<dyn Fn(&DaemonState) + Send + Sync>;

fn hooks() -> &'static Mutex<HashMap<PathBuf, Hook>> {
    static HOOKS: OnceLock<Mutex<HashMap<PathBuf, Hook>>> = OnceLock::new();
    HOOKS.get_or_init(Default::default)
}

pub(crate) fn after_journal(state: &DaemonState) {
    let hook = hooks().lock().unwrap().get(&state.app_dir).cloned();
    if let Some(hook) = hook {
        hook(state);
    }
}

/// A send round a submit waits at until the test lets it go: `(round, gate)`.
type Gate = (usize, Arc<tokio::sync::Notify>);

fn gates() -> &'static Mutex<HashMap<PathBuf, Gate>> {
    static GATES: OnceLock<Mutex<HashMap<PathBuf, Gate>>> = OnceLock::new();
    GATES.get_or_init(Default::default)
}

/// Runs at the start of each send round: parks there while the test holds
/// that round's gate.
pub(crate) async fn before_round(state: &DaemonState, round: usize) {
    let gate = gates().lock().unwrap().get(&state.app_dir).filter(|(at, _)| *at == round).map(|(_, gate)| Arc::clone(gate));
    if let Some(gate) = gate {
        gate.notified().await;
    }
}

/// Hold every send of `state` at the start of `round` until the gate is
/// notified.
fn hold_round(state: &DaemonState, round: usize) -> Arc<tokio::sync::Notify> {
    let gate = Arc::new(tokio::sync::Notify::new());
    gates().lock().unwrap().insert(state.app_dir.clone(), (round, Arc::clone(&gate)));
    gate
}

/// Wait for every send round of `state` to end (the claim is released last).
async fn settled(state: &DaemonState) {
    for _ in 0..500 {
        if state.delete_queue.held() == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the delete's rounds never ended");
}

pub(super) fn script(state: &DaemonState, f: impl Fn(&DaemonState, u32) -> Option<Result<Outcome, Refusal>> + Send + Sync + 'static) {
    scripts().lock().unwrap().insert(state.app_dir.clone(), Arc::new(f));
}

// ── fixture ─────────────────────────────────────────────────────────────────

pub(super) struct Fixture {
    pub(super) srv: MockImap,
    pub(super) s: Arc<DaemonState>,
}

impl Fixture {
    pub(super) fn in_inbox(&self, uid: u32) -> bool {
        self.srv.state().find("INBOX").is_some_and(|m| m.by_uid(uid).is_some())
    }
    pub(super) fn in_trash(&self) -> bool {
        self.srv.state().find("Trash").is_some_and(|m| !m.messages.is_empty())
    }
    pub(super) fn journal(&self) -> Vec<OpEntry> {
        op_journal::read(&self.s.app_dir)
    }
    pub(super) fn moves(&self) -> usize {
        self.srv.count_commands("UID MOVE")
    }
}

/// INBOX holds uid 1 (no local bytes), Trash is empty, account `acc1` is
/// configured, and the header cache has the row a sync leaves.
pub(super) fn fixture(faults: Vec<(Trigger, Action)>) -> Fixture {
    fixture_with(faults, r#"[{"id":"acc1"},{"id":"ms","oauth2Transport":"graph"}]"#, vec![])
}

/// `fixture`, with `accounts` as accounts.json and `extra` mailboxes on the server.
pub(super) fn fixture_with(faults: Vec<(Trigger, Action)>, accounts: &str, extra: Vec<Mailbox>) -> Fixture {
    std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    let mut inbox = Mailbox::new("INBOX");
    inbox.add(Message::new(1, RAW).with_flags(&["\\Seen"]));
    let mut scenario = Scenario::new().mailbox(inbox).mailbox(Mailbox::new("Trash").with_attrs(&["\\Trash"]));
    for mailbox in extra {
        scenario = scenario.mailbox(mailbox);
    }
    for (trigger, action) in faults {
        scenario = scenario.fault(trigger, action);
    }
    let srv = MockImap::start(scenario);
    let account = json!({"id": "acc1", "email": "user@example.com", "password": "hunter2", "imapHost": srv.host(), "imapPort": srv.port()});
    let s = plain_state(&std::env::temp_dir().join(format!("mv-delete-queue-{}", uuid::Uuid::new_v4())));
    seed_accounts(&s, accounts);
    let config: crate::imap::ImapConfig = serde_json::from_value(account).unwrap();
    s.raw_messages.accounts.lock().unwrap().insert("acc1".into(), config);
    let headers = json!({"emails": [{"uid": 1, "messageId": "<keep1@example.com>", "subject": "Keep me", "flags": ["\\Seen"]}]}).to_string();
    crate::custody::with_conn(&s, |c| cache::save_headers(c, "acc1", "INBOX", &headers)).unwrap();
    Fixture { srv, s }
}

fn ask(uids: &[u32], mode: Mode) -> Submit {
    Submit { account_id: "acc1".into(), mailbox: "INBOX".into(), uids: uids.to_vec(), mode, bin: true, arg: json!({}), shown_generation: None }
}

/// The move to Trash refused both ways `imap::delete_email` tries it, with
/// nothing run on the server.
pub(super) fn refuse_the_move() -> Vec<(Trigger, Action)> {
    vec![
        (Trigger::on("MOVE"), Action::RefuseWith("NO".into(), "move refused".into())),
        (Trigger::on("COPY"), Action::RefuseWith("NO".into(), "copy refused".into())),
    ]
}

/// Every event `rx` holds now, as `(name, payload)`.
pub(super) fn events(rx: &mut tokio::sync::broadcast::Receiver<Arc<str>>) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    while let Ok(line) = rx.try_recv() {
        let v: Value = serde_json::from_str(&line).unwrap();
        out.push((v["params"]["name"].as_str().unwrap_or_default().to_string(), v["params"]["payload"].clone()));
    }
    out
}

// ── policy ─────────────────────────────────────────────────────────────────

#[test]
fn the_retry_schedule_is_one_two_four_eight_sixteen_seconds_and_nothing_under_test() {
    assert_eq!(DELETE_RETRY_SCHEDULE_MS, [1000, 2000, 4000, 8000, 16000]);
    assert_eq!(DELETE_RETRY_MS, [0; 5], "tests do not wait");
}

#[test]
fn classify_reads_each_outcome_once() {
    use crate::handlers::deleted::CaptureFailure;
    let deleted = Outcome { trash: Some("Trash".into()), trash_uid: Some(9), bin_id: Some("b1".into()), gone: false };
    assert_eq!(
        classify(1, &Ok(deleted)),
        Verdict::Landed(Landed::Deleted { uid: 1, trash: Some("Trash".into()), trash_uid: Some(9), bin_id: Some("b1".into()) })
    );
    assert_eq!(classify(2, &Ok(Outcome { gone: true, ..Default::default() })), Verdict::Landed(Landed::Gone { uid: 2 }));
    assert_eq!(
        classify(3, &Err(Refusal::Server("errors.bulkIdentityChanged".into()))),
        Verdict::Drop("errors.bulkIdentityChanged".into()),
        "an identity change is the only final refusal"
    );
    assert_eq!(classify(8, &Err(Refusal::Renumbered)), Verdict::Stop(RENUMBERED.into()), "a renumbered folder stops the delete, kept listed");
    match classify(4, &Err(Refusal::BinCapture(CaptureFailure::Fetch("NO fetch failed".into())))) {
        Verdict::Retry(reason) => assert!(reason.starts_with("E_BIN_CAPTURE:fetch"), "{reason}"),
        other => panic!("a required capture that failed is retried, not {other:?}"),
    }
    assert_eq!(classify(5, &Err(Refusal::BinCapture(CaptureFailure::Busy))), Verdict::Retry(CaptureFailure::Busy.wire()));
    assert_eq!(classify(6, &Err(Refusal::Server("errors.keychainBusy".into()))), Verdict::Retry("errors.keychainBusy".into()));
    assert_eq!(classify(7, &Err(Refusal::Server("connection lost".into()))), Verdict::Retry("connection lost".into()));
}

#[test]
fn the_landed_event_names_each_kind() {
    let landed = vec![
        Landed::Deleted { uid: 1, trash: Some("Trash".into()), trash_uid: Some(4), bin_id: None },
        Landed::Gone { uid: 2 },
    ];
    assert_eq!(
        serde_json::to_value(&landed).unwrap(),
        json!([{"kind": "deleted", "uid": 1, "trash": "Trash", "trashUid": 4, "binId": null}, {"kind": "gone", "uid": 2}])
    );
}

// ── submit ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_journal_holds_the_delete_before_the_first_send() {
    let f = fixture(vec![]);
    let seen: Arc<Mutex<Vec<Vec<u32>>>> = Arc::default();
    let first = Arc::new(std::sync::atomic::AtomicBool::new(true));
    {
        let (seen, first) = (Arc::clone(&seen), Arc::clone(&first));
        script(&f.s, move |state, _uid| {
            seen.lock().unwrap().push(op_journal::read(&state.app_dir).iter().flat_map(|e| e.uids.clone()).collect());
            // The first send fails; the retry goes to the server.
            first.swap(false, std::sync::atomic::Ordering::SeqCst).then(|| Err(Refusal::Server("connection lost".into())))
        });
    }
    // Every round on this task (`run`): the retry's landing is the answer.
    let reply = run(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(seen.lock().unwrap()[0], vec![1], "the uid was owed before anything was sent");
    assert!(matches!(reply.landed.as_slice(), [Landed::Deleted { uid: 1, .. }]), "{reply:?}");
    assert!(f.journal().is_empty());
}

#[tokio::test]
async fn the_entry_is_written_while_the_server_has_not_answered_yet() {
    let f = fixture(vec![(Trigger::on("SELECT"), Action::Delay(Duration::from_millis(800)))]);
    let s = Arc::clone(&f.s);
    let running = tokio::spawn(async move { submit(&s, ask(&[1], Mode::Trash)).await });
    let mut owed = Vec::new();
    for _ in 0..50 {
        owed = f.journal();
        if !owed.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(owed.len(), 1, "journalled first");
    assert_eq!(owed[0].uids, vec![1]);
    assert_eq!(owed[0].arg, json!({"mode": "trash", "bin": true}), "the delete's intent is kept for a replay");
    assert_eq!(f.moves(), 0, "nothing reached the server yet");
    let reply = running.await.unwrap().unwrap();
    assert_eq!(reply.queued, Vec::<u32>::new());
    assert!(f.journal().is_empty());
}

/// Review Focus 7: the daemon dies between the journal write and the send.
/// Dropping `run` mid-send stands in for the kill: the entry and its uid
/// survive for the next launch's replay, and the claim is released.
#[tokio::test]
async fn a_daemon_killed_before_the_send_landed_leaves_the_entry_owed() {
    let f = fixture(vec![(Trigger::on("SELECT"), Action::Delay(Duration::from_secs(2)))]);
    let killed = tokio::time::timeout(Duration::from_millis(400), run(&f.s, ask(&[1], Mode::Trash))).await;
    assert!(killed.is_err(), "still waiting on the server when it was stopped");
    let owed = f.journal();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].uids, vec![1]);
    assert_eq!(owed[0].attempts, 1, "the round it died in is counted");
    assert_eq!(f.s.delete_queue.held(), 0, "the claim went with the task");
    assert!(f.in_inbox(1));
}

#[tokio::test]
async fn a_send_refused_through_every_round_stays_queued_with_its_reason() {
    let f = fixture(refuse_the_move());
    let mut rx = f.s.events.subscribe();
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    let [(1, why)] = reply.refused.as_slice() else { panic!("the refusal is named: {reply:?}") };
    assert!(why.contains("refused"), "{why}");
    assert_eq!(reply, SubmitReply { landed: vec![], queued: vec![1], refused: vec![(1, why.clone())], dropped: vec![] });
    // The reply came after the first round; the retries go on in the daemon.
    settled(&f.s).await;
    assert_eq!(f.moves(), 6, "one send and five retries");
    let owed = f.journal();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].uids, vec![1]);
    assert_eq!(owed[0].attempts, 6);
    let reason = &owed[0].failures[&1].message;
    assert!(reason.contains("refused"), "{reason}");
    assert!(f.in_inbox(1));
    let names: Vec<String> = events(&mut rx).into_iter().map(|(n, _)| n).collect();
    assert!(names.iter().any(|n| n == "delete-queue-changed"), "{names:?}");
    assert!(!names.iter().any(|n| n == "delete-queue-landed"), "{names:?}");

    // `delete_queue.list` answers what the queue learned.
    let listed = route(&f.s, "delete_queue.list", &json!({}), json!(1)).await.unwrap().result.unwrap();
    assert_eq!(listed[0]["attempts"], 6);
    assert!(listed[0]["failures"]["1"]["message"].as_str().unwrap().contains("refused"));
}

#[tokio::test]
async fn a_send_that_lands_clears_the_uid_and_names_where_it_went() {
    let f = fixture(vec![]);
    let mut rx = f.s.events.subscribe();
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    let [Landed::Deleted { uid: 1, trash, trash_uid, bin_id }] = reply.landed.as_slice() else { panic!("{reply:?}") };
    assert_eq!(trash.as_deref(), Some("Trash"));
    assert!(trash_uid.is_some(), "the mock reports COPYUID");
    assert!(bin_id.is_some(), "a move to Trash keeps a byte-less bin row");
    assert!(reply.queued.is_empty() && reply.dropped.is_empty());
    assert!(f.journal().is_empty(), "answered");
    assert!(!f.in_inbox(1) && f.in_trash());
    // The local bookkeeping ran: the header cache no longer lists it.
    let cached = crate::custody::with_conn(&f.s, |c| cache::load_by_uids(c, "acc1", "INBOX", &[1])).unwrap();
    assert!(cached.is_empty(), "{cached:?}");
    let seen = events(&mut rx);
    let at = seen.iter().position(|(n, _)| n == "delete-queue-landed").expect("landed");
    assert!(seen[at + 1..].iter().any(|(n, _)| n == "delete-queue-changed"), "a landing changes the queue too: {seen:?}");
    let landed: Vec<Value> = seen.into_iter().filter(|(n, _)| n == "delete-queue-landed").map(|(_, p)| p).collect();
    assert_eq!(landed.len(), 1);
    assert_eq!(landed[0]["accountId"], "acc1");
    assert_eq!(landed[0]["mailbox"], "INBOX");
    assert_eq!(landed[0]["landed"][0]["kind"], "deleted");
    assert_eq!(landed[0]["landed"][0]["trash"], "Trash");
}

#[tokio::test]
async fn a_message_already_gone_lands_as_gone() {
    let f = fixture(vec![]);
    // uid 5 is not on the server: the permanent delete's capture asks and finds nothing.
    let reply = submit(&f.s, ask(&[5], Mode::Permanent)).await.unwrap();
    assert_eq!(reply, SubmitReply { landed: vec![Landed::Gone { uid: 5 }], ..Default::default() });
    assert!(f.journal().is_empty());
    assert!(f.in_inbox(1), "nothing else touched");
}

#[tokio::test]
async fn offline_nothing_is_sent_and_everything_is_queued() {
    let f = fixture(vec![]);
    f.s.net.test_set_online(false);
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { queued: vec![1], ..Default::default() }, "offline: owed, nothing refused");
    assert_eq!(f.srv.count_commands("SELECT"), 0, "no send");
    let owed = f.journal();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].attempts, 0, "no round was sent");
    assert!(f.in_inbox(1));
}

/// Review Focus 8: two submits of one uid at once send it once.
#[tokio::test]
async fn two_submits_of_one_uid_at_once_send_it_once() {
    let f = fixture(vec![(Trigger::on("SELECT"), Action::Delay(Duration::from_millis(300)))]);
    let (a, b) = tokio::join!(submit(&f.s, ask(&[1], Mode::Trash)), submit(&f.s, ask(&[1], Mode::Trash)));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(f.moves(), 1, "one send");
    let landed = a.landed.len() + b.landed.len();
    let queued = a.queued.len() + b.queued.len();
    assert_eq!((landed, queued), (1, 1), "one sent it, the other left it to the first: {a:?} {b:?}");
    assert!(f.journal().is_empty(), "no second entry is left to replay");
}

#[tokio::test]
async fn a_second_submit_of_an_owed_uid_writes_no_second_entry() {
    let f = fixture(vec![]);
    f.s.net.test_set_online(false);
    submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(f.journal().len(), 1);
}

#[tokio::test]
async fn an_identity_change_is_dropped_and_its_uid_cleared() {
    let f = fixture(vec![]);
    let sends = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    {
        let sends = Arc::clone(&sends);
        script(&f.s, move |_, _| {
            sends.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(Err(Refusal::Server("errors.bulkIdentityChanged".into())))
        });
    }
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, "errors.bulkIdentityChanged".into())], ..Default::default() });
    assert_eq!(sends.load(std::sync::atomic::Ordering::SeqCst), 1, "never retried");
    assert!(f.journal().is_empty());
}

#[tokio::test]
async fn a_required_capture_that_fails_stays_queued_not_dropped() {
    let f = fixture(vec![(Trigger::with("FETCH", "BODY.PEEK[]"), Action::RefuseWith("NO".into(), "fetch failed".into()))]);
    let reply = submit(&f.s, ask(&[1], Mode::Permanent)).await.unwrap();
    settled(&f.s).await;
    let owed = f.journal();
    assert_eq!(reply, SubmitReply { queued: vec![1], refused: vec![(1, owed[0].failures[&1].message.clone())], ..Default::default() });
    assert_eq!(owed[0].attempts, 6);
    assert!(owed[0].failures[&1].message.starts_with("E_BIN_CAPTURE:fetch"), "{}", owed[0].failures[&1].message);
    assert!(f.in_inbox(1), "no copy, no delete");
    assert_eq!(f.srv.count_commands("STORE"), 0);
}

#[tokio::test]
async fn credentials_that_cannot_be_read_keep_the_entry() {
    let f = fixture(vec![]);
    f.s.raw_messages.accounts.lock().unwrap().clear();
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply.queued, vec![1]);
    settled(&f.s).await;
    let owed = f.journal();
    assert_eq!(owed[0].attempts, 6);
    assert!(!owed[0].failures[&1].message.is_empty());
}

#[tokio::test]
async fn a_cancel_while_the_entry_is_retried_stops_its_sends() {
    let f = fixture(vec![]);
    let sends = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    {
        let sends = Arc::clone(&sends);
        script(&f.s, move |state, uid| {
            sends.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // The user cancels in Settings while this send is on the wire.
            let id = op_journal::read(&state.app_dir)[0].id;
            assert!(cancel(state, id, &[uid]).unwrap());
            Some(Err(Refusal::Server("connection lost".into())))
        });
    }
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(sends.load(std::sync::atomic::Ordering::SeqCst), 1, "not retried once cancelled");
    assert_eq!(reply, SubmitReply { dropped: vec![(1, "cancelled".into())], ..Default::default() });
    assert!(f.journal().is_empty(), "the failure did not bring it back");
    assert_eq!(f.s.delete_queue.held(), 0);
    assert!(f.s.delete_queue.lock().cancelled.is_empty(), "the cancel mark went with the claim");
}

/// Review fix 2: B adopts a uid A's entry owes, A lands and clears it before
/// B claims it. B must not call that a refusal: the message is gone from the
/// server, and `dropped` would have the app put its row back.
#[tokio::test]
async fn a_uid_another_submit_answered_is_never_reported_dropped() {
    let f = fixture(vec![]);
    let a = op_journal::queue_delete(&f.s.app_dir, "acc1", "INBOX", &[1], &json!({"mode": "trash", "bin": true})).unwrap().id.unwrap();
    hooks().lock().unwrap().insert(
        f.s.app_dir.clone(),
        Arc::new(move |state: &DaemonState| {
            // A lands uid 1 and clears it, between B's journal write and B's claim.
            op_journal::clear_by_id(&state.app_dir, a, &[1]).unwrap();
        }),
    );
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { queued: vec![1], ..Default::default() }, "left to the submit that answered it, never refused");
    assert_eq!(f.moves(), 0, "not sent again");
    assert!(f.in_inbox(1), "nothing touched (A's landing is simulated)");
}

/// Review fix 1: a round of N refused uids writes the journal once per
/// entry (one attempt, one batch of reasons), not once per uid.
#[tokio::test]
async fn a_round_of_many_refusals_writes_the_journal_once_per_entry() {
    let f = fixture(vec![]);
    script(&f.s, |_, uid| Some(Err(Refusal::Server(format!("refused {uid}")))));
    let uids: Vec<u32> = (1..=20).collect();
    let reply = submit(&f.s, ask(&uids, Mode::Trash)).await.unwrap();
    assert_eq!(reply.queued.len(), 20);
    settled(&f.s).await;
    let writes = f.s.delete_queue.journal_writes.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(writes, 6 * 2, "per round: one attempt and one batch of reasons for the one entry");
    let owed = f.journal();
    assert_eq!(owed.len(), 1);
    assert_eq!(owed[0].attempts, 6);
    assert_eq!(owed[0].failures.len(), 20);
    assert_eq!(owed[0].failures[&13].message, "refused 13");
}

#[tokio::test]
async fn a_folder_whose_local_marker_will_not_read_is_refused() {
    let f = fixture(vec![]);
    let root = crate::handlers::common::vault_root(&f.s).unwrap();
    let account_dir = mailvault_core::vault_files::account_dir(&root.join("Maildir"), &crate::handlers::common::sanitize_mailbox_name("acc1"));
    std::fs::create_dir_all(&account_dir).unwrap();
    // A regular file where the folder's directory belongs: unreadable as a folder.
    std::fs::write(account_dir.join(mailvault_core::search_index::text::vault_dir_name("Broken")), b"x").unwrap();
    let broken = Submit { mailbox: "Broken".into(), ..ask(&[1], Mode::Trash) };
    assert_eq!(submit(&f.s, broken).await, Err("errors.bulkLocalFoldersRead".to_string()));
    assert!(f.journal().is_empty());
    assert_eq!(f.srv.count_commands("SELECT"), 0);
}

#[tokio::test]
async fn an_unreachable_vault_does_not_hold_up_a_server_delete() {
    let dir = std::env::temp_dir().join(format!("mv-delete-queue-novault-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let s = DaemonState::for_test(dir.join("vault"), dir.clone(), false);
    seed_accounts(&s, r#"[{"id":"acc1"}]"#);
    assert_eq!(refuse_unqueued(&s, "acc1", "INBOX").await, Ok(()));
}

#[test]
fn an_accounts_list_that_will_not_read_answers_a_catalog_key() {
    let unreadable = Err(mailvault_core::accounts_doc::AccountsError::Io("disk on fire".into()));
    assert_eq!(admit(unreadable, "acc1"), Err("errors.bulkAccountUnavailable".to_string()));
}

#[tokio::test]
async fn cancel_clears_by_id_and_says_so() {
    let f = fixture(vec![]);
    f.s.net.test_set_online(false);
    submit(&f.s, ask(&[1, 2], Mode::Trash)).await.unwrap();
    let id = f.journal()[0].id;
    let mut rx = f.s.events.subscribe();
    let r = route(&f.s, "delete_queue.cancel", &json!({"id": id, "uids": [1]}), json!(1)).await.unwrap();
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(f.journal()[0].uids, vec![2]);
    assert!(events(&mut rx).iter().any(|(n, _)| n == "delete-queue-changed"));
    route(&f.s, "delete_queue.cancel", &json!({"id": id, "uids": [2]}), json!(1)).await.unwrap();
    assert!(f.journal().is_empty());
    // An entry already gone is not an error.
    let again = route(&f.s, "delete_queue.cancel", &json!({"id": id, "uids": [2]}), json!(1)).await.unwrap();
    assert!(again.error.is_none());
}

#[tokio::test]
async fn graph_unknown_accounts_and_local_folders_are_never_journalled() {
    let f = fixture(vec![]);
    let graph = Submit { account_id: "ms".into(), ..ask(&[1], Mode::Trash) };
    assert_eq!(submit(&f.s, graph).await, Err("errors.bulkGraphDeleteUnsupported".to_string()));
    let unknown = Submit { account_id: "nobody".into(), ..ask(&[1], Mode::Trash) };
    assert_eq!(submit(&f.s, unknown).await, Err("errors.bulkAccountUnavailable".to_string()));

    let root = crate::handlers::common::vault_root(&f.s).unwrap();
    let account_dir = mailvault_core::vault_files::account_dir(&root.join("Maildir"), &crate::handlers::common::sanitize_mailbox_name("acc1"));
    let (marker, _dir) = mailvault_core::local_folder::create_import_folder(&account_dir, "2026-01-01", "old.mbox", 1).unwrap();
    let local = Submit { mailbox: marker.name, ..ask(&[1], Mode::Trash) };
    assert_eq!(submit(&f.s, local).await, Err("errors.bulkUnsupported".to_string()));

    assert!(f.journal().is_empty(), "nothing journalled");
    assert_eq!(f.srv.count_commands("SELECT"), 0, "nothing sent");
}

#[tokio::test]
async fn the_submit_rpc_reads_its_params_and_answers_the_reply() {
    let f = fixture(vec![]);
    let r = route(&f.s, "delete_queue.submit", &json!({"accountId": "acc1", "mailbox": "INBOX", "uids": [1], "mode": "auto", "arg": {"total": 1}}), json!(1))
        .await
        .unwrap();
    let out = r.result.expect("answered");
    assert_eq!(out["landed"][0]["kind"], "deleted");
    assert_eq!(out["landed"][0]["uid"], 1);
    assert_eq!(out["queued"], json!([]));
    assert_eq!(out["refused"], json!([]));
    assert_eq!(out["dropped"], json!([]));
    let bad = route(&f.s, "delete_queue.submit", &json!({"accountId": "acc1", "mailbox": "INBOX", "uids": [1], "mode": "shred"}), json!(1)).await.unwrap();
    assert_eq!(bad.error.unwrap().code, ipc::INVALID_PARAMS);
}

/// Final review, Important 1: a uid refused through every round is answered
/// `queued` AND named in `refused` with its last reason, so the app can say
/// why the row went away while it is still owed. Offline (nothing was sent)
/// names nothing.
#[tokio::test]
async fn a_refused_submit_names_each_still_owed_uid_with_its_last_reason() {
    let f = fixture(vec![(Trigger::with("FETCH", "BODY.PEEK[]"), Action::RefuseWith("NO".into(), "fetch failed".into()))]);
    let r = route(&f.s, "delete_queue.submit", &json!({"accountId": "acc1", "mailbox": "INBOX", "uids": [1], "mode": "permanent"}), json!(1)).await.unwrap();
    settled(&f.s).await;
    let out = r.result.expect("answered");
    assert_eq!(out["queued"], json!([1]), "still owed, as before");
    let refused = out["refused"].as_array().unwrap_or_else(|| panic!("no refused field: {out}"));
    assert_eq!(refused.len(), 1, "{out}");
    assert_eq!(refused[0]["uid"], 1);
    let reason = refused[0]["reason"].as_str().unwrap();
    assert!(reason.starts_with("E_BIN_CAPTURE:fetch: "), "{reason}");
    assert_eq!(f.journal()[0].failures[&1].message, reason, "the same reason the entry keeps");

    let off = fixture(vec![]);
    off.s.net.test_set_online(false);
    let r = route(&off.s, "delete_queue.submit", &json!({"accountId": "acc1", "mailbox": "INBOX", "uids": [1], "mode": "trash"}), json!(1)).await.unwrap();
    let out = r.result.expect("answered");
    assert_eq!(out["queued"], json!([1]));
    assert_eq!(out["refused"], json!([]), "offline nothing was refused");
}

// ── a stuck uid delays only itself ──────────────────────────────────────────

/// `uid`'s first send fails as a capture that ran out of time (the 45 s
/// ceiling, without the wait); every later one lands. Counts its sends. Any
/// other uid goes to the mock server.
fn stuck_once(state: &DaemonState, stuck: u32) -> Arc<std::sync::atomic::AtomicUsize> {
    use crate::handlers::deleted::CaptureFailure;
    let sends = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = Arc::clone(&sends);
    script(state, move |_, uid| {
        if uid != stuck {
            return None;
        }
        Some(match counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
            0 => Err(Refusal::BinCapture(CaptureFailure::Timeout(None))),
            _ => Ok(Outcome { trash: Some("Trash".into()), trash_uid: Some(90 + uid), bin_id: None, gone: false }),
        })
    });
    sends
}

/// Final review, Important 2: one uid whose capture is stuck must not hold
/// the batch. The submit answers after its first round: what landed is
/// landed (settled on the server and in the journal), the stuck uid is
/// `queued` with why. Its later rounds go on in the daemon, still claimed,
/// so a replay pass meanwhile sends nothing of it, and its landing is
/// announced on its own.
#[tokio::test]
async fn a_stuck_uid_does_not_hold_the_reply_for_the_one_that_landed() {
    let f = fixture(vec![]);
    let stuck = stuck_once(&f.s, 2);
    let gate = hold_round(&f.s, 1);
    let mut rx = f.s.events.subscribe();
    let reply = tokio::time::timeout(Duration::from_secs(5), submit(&f.s, ask(&[1, 2], Mode::Trash)))
        .await
        .expect("answered after the first round, not held by the stuck uid")
        .unwrap();
    assert!(matches!(reply.landed.as_slice(), [Landed::Deleted { uid: 1, .. }]), "{reply:?}");
    assert_eq!(reply.queued, vec![2], "{reply:?}");
    let [(2, why)] = reply.refused.as_slice() else { panic!("the stuck uid says why: {reply:?}") };
    assert!(why.starts_with("E_BIN_CAPTURE:"), "{why}");
    assert!(reply.dropped.is_empty(), "{reply:?}");
    assert!(!f.in_inbox(1) && f.in_trash(), "the one that landed is on the server already");
    assert_eq!(f.journal()[0].uids, vec![2], "only the stuck one is still owed");
    assert!(f.s.delete_queue.held() > 0, "the rest of its rounds still hold it");

    // A replay pass while those rounds wait leaves it to them.
    worker::pass(&f.s, "retry").await;
    assert_eq!(stuck.load(std::sync::atomic::Ordering::SeqCst), 1, "never sent by two at once");

    gate.notify_one();
    settled(&f.s).await;
    assert_eq!(stuck.load(std::sync::atomic::Ordering::SeqCst), 2, "sent once more, on the next round");
    assert!(f.journal().is_empty(), "landed: no longer owed");
    let landed: Vec<u64> = events(&mut rx)
        .into_iter()
        .filter(|(n, _)| n == "delete-queue-landed")
        .flat_map(|(_, p)| p["landed"].as_array().cloned().unwrap_or_default())
        .map(|l| l["uid"].as_u64().unwrap())
        .collect();
    assert_eq!(landed, vec![1, 2], "each announced once, the stuck one when it landed");
}

/// The caller stops waiting before the first round answers (the app quit,
/// the socket closed): the rounds go on to their end all the same.
#[tokio::test]
async fn a_caller_that_stops_waiting_does_not_stop_the_rounds() {
    let f = fixture(vec![]);
    let stuck = stuck_once(&f.s, 2);
    let gate = hold_round(&f.s, 0);
    let gone = tokio::time::timeout(Duration::from_millis(500), submit(&f.s, ask(&[1, 2], Mode::Trash))).await;
    assert!(gone.is_err(), "the caller gave up before the first round");
    assert!(f.s.delete_queue.held() > 0, "the rounds hold the uids");
    gate.notify_one();
    settled(&f.s).await;
    assert_eq!(stuck.load(std::sync::atomic::Ordering::SeqCst), 2, "the stuck uid was sent on the next round");
    assert!(!f.in_inbox(1), "the other landed");
    assert!(f.journal().is_empty(), "nothing left owed");
}

// ── a folder renumbered on the server (UIDVALIDITY) ─────────────────────────

/// The reason a delete the server's renumbering stopped keeps.
pub(super) const RENUMBERED: &str = "errors.deleteQueueMailboxRenumbered";

/// A different message, the one a reissued uid 1 may name.
const STRANGER: &str = "From: Bob <bob@example.com>\r\nTo: user@example.com\r\nSubject: Not the one you deleted\r\n\
Message-ID: <stranger@example.com>\r\nDate: Mon, 1 Jan 2024 00:00:00 +0000\r\n\r\nSomeone else's mail.\r\n";

/// The header cache's record of INBOX's generation, as a sync leaves it.
pub(super) fn cache_generation(f: &Fixture, validity: u32) {
    crate::custody::with_conn(&f.s, |c| cache::save_headers(c, "acc1", "INBOX", &json!({"uidValidity": validity}).to_string())).unwrap();
}

/// The server reissues INBOX's uids: UIDVALIDITY 42, uid 1 now names `one`
/// (or nothing), and the user's message has a new uid.
fn renumber(f: &Fixture, one: Option<&str>) {
    f.srv.mutate(|st| {
        let inbox = st.find_mut("INBOX").unwrap();
        inbox.uid_validity = 42;
        inbox.messages.clear();
        if let Some(raw) = one {
            inbox.add(Message::new(1, raw));
        }
        inbox.add(Message::new(2, RAW));
    });
}

fn untouched(f: &Fixture) {
    for command in ["UID MOVE", "UID COPY", "STORE", "EXPUNGE"] {
        assert_eq!(f.srv.count_commands(command), 0, "no {command} reached the server");
    }
}

/// What `delete_queue.list` answers for the one entry.
async fn listed(f: &Fixture) -> Value {
    let list = route(&f.s, "delete_queue.list", &json!({}), json!(1)).await.unwrap().result.unwrap();
    assert_eq!(list.as_array().map(Vec::len), Some(1), "one entry listed: {list}");
    list[0].clone()
}

#[tokio::test]
async fn a_submit_records_the_folders_generation_from_the_cache_and_never_the_apps() {
    let f = fixture(vec![]);
    f.s.net.test_set_online(false);
    cache_generation(&f, 7);
    submit(&f.s, Submit { arg: json!({"total": 1, "uidValidity": 99}), ..ask(&[1], Mode::Trash) }).await.unwrap();
    assert_eq!(f.journal()[0].arg["uidValidity"], 7, "{}", f.journal()[0].arg);
    assert_eq!(f.journal()[0].arg["total"], 1);

    // Unknown: none recorded, and the app's own value is never kept.
    let g = fixture(vec![]);
    g.s.net.test_set_online(false);
    submit(&g.s, Submit { arg: json!({"uidValidity": 99}), ..ask(&[1], Mode::Trash) }).await.unwrap();
    assert!(g.journal()[0].arg.get("uidValidity").is_none(), "{}", g.journal()[0].arg);
}

#[tokio::test]
async fn a_delete_sent_in_the_generation_it_was_queued_against_lands() {
    let f = fixture(vec![]);
    cache_generation(&f, 1); // the mock's INBOX is UIDVALIDITY 1
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert!(matches!(reply.landed.as_slice(), [Landed::Deleted { uid: 1, .. }]), "{reply:?}");
    assert!(!f.in_inbox(1) && f.in_trash());
    assert!(f.journal().is_empty());
}

/// The server renumbered INBOX between the list the user clicked in and the
/// send: uid 1 is someone else now. Nothing is sent, the uid is no longer
/// owed (so its row shows again), and the entry stays listed with the reason
/// until the user cancels it. No pass sends it again, nor does Retry now.
#[tokio::test]
async fn a_folder_renumbered_before_the_send_is_never_touched_and_the_entry_says_why() {
    let f = fixture(vec![]);
    cache_generation(&f, 1);
    renumber(&f, Some(STRANGER));
    let mut rx = f.s.events.subscribe();
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    untouched(&f);
    assert!(f.in_inbox(1) && f.in_inbox(2), "the server holds both, untouched");
    assert!(crate::message_delete_characterization_tests::bin_rows(&f.s).is_empty(), "no bin copy is left of a delete that never happened");

    let entry = listed(&f).await;
    assert_eq!(entry["uids"], json!([]), "nothing owed: the app shows the row again");
    assert_eq!(entry["failures"]["1"]["message"], RENUMBERED);
    assert_eq!(entry["failures"]["1"]["stopped"], true);
    assert!(events(&mut rx).iter().any(|(n, _)| n == "delete-queue-changed"));

    let selects = f.srv.count_commands("SELECT");
    worker::pass(&f.s, "retry").await;
    worker::run_now(&f.s, worker::MANUAL.into()).await.unwrap();
    assert_eq!(f.srv.count_commands("SELECT"), selects, "never sent again");
    listed(&f).await;

    // Cancel in Settings takes it off the list.
    let id = f.journal()[0].id;
    let r = route(&f.s, "delete_queue.cancel", &json!({"id": id, "uids": [1]}), json!(1)).await.unwrap();
    assert!(r.error.is_none(), "{:?}", r.error);
    assert!(f.journal().is_empty(), "{:?}", f.journal());
}

/// A permanent delete with no local copy fetches its bin copy from the
/// server first: in a renumbered folder that copy would be a stranger's
/// message, and the EXPUNGE would destroy it.
#[tokio::test]
async fn a_permanent_delete_in_a_renumbered_folder_keeps_no_strangers_copy_and_deletes_nothing() {
    let f = fixture(vec![]);
    cache_generation(&f, 1);
    renumber(&f, Some(STRANGER));
    let reply = submit(&f.s, ask(&[1], Mode::Permanent)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    untouched(&f);
    assert_eq!(f.srv.count_commands("BODY.PEEK[]"), 0, "no body read in the wrong generation");
    assert!(f.in_inbox(1), "the stranger is still there");
    assert!(crate::message_delete_characterization_tests::bin_rows(&f.s).is_empty(), "no copy of a stranger's message");
    assert_eq!(listed(&f).await["failures"]["1"]["message"], RENUMBERED);
}

/// A refused move asks the folder whether uid 1 is still there. After a
/// renumber every old uid reads as absent: that is not "gone".
#[tokio::test]
async fn a_refused_move_in_a_renumbered_folder_is_not_read_as_gone() {
    let f = fixture(refuse_the_move());
    cache_generation(&f, 1);
    renumber(&f, None);
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    assert_eq!(listed(&f).await["failures"]["1"]["message"], RENUMBERED);
}

/// One uid found the folder renumbered: the rest of the entry is the same
/// generation, so none of it is sent.
#[tokio::test]
async fn one_renumbered_uid_stops_the_whole_entry() {
    let f = fixture(vec![]);
    cache_generation(&f, 1);
    renumber(&f, Some(STRANGER));
    let reply = submit(&f.s, ask(&[1, 2, 3], Mode::Trash)).await.unwrap();
    assert_eq!(reply.dropped.iter().map(|(uid, why)| (*uid, why.as_str())).collect::<Vec<_>>(), vec![(1, RENUMBERED), (2, RENUMBERED), (3, RENUMBERED)]);
    assert!(reply.landed.is_empty() && reply.queued.is_empty(), "{reply:?}");
    assert_eq!(f.srv.count_commands("SELECT"), 1, "one look, then nothing more for this folder");
    untouched(&f);
}

/// A uid an older entry already owes is sent in THAT entry's generation, not
/// the one the new submit read: the cache caught up with the renumber, the
/// older entry did not.
#[tokio::test]
async fn a_uid_an_older_entry_owes_is_sent_in_that_entrys_generation() {
    let f = fixture(vec![]);
    op_journal::queue_delete(&f.s.app_dir, "acc1", "INBOX", &[1], &json!({"mode": "trash", "bin": true, "uidValidity": 1})).unwrap();
    cache_generation(&f, 42);
    renumber(&f, Some(STRANGER));
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    untouched(&f);
    assert!(f.in_inbox(1), "the stranger is still there");
}

/// A permanent delete whose bytes are local captures without asking the
/// server; the remove then finds the folder renumbered. Nothing was sent, so
/// the copy it made goes, permanent or not.
#[tokio::test]
async fn a_permanent_delete_with_a_local_copy_in_a_renumbered_folder_keeps_no_bin_copy() {
    let f = fixture(vec![]);
    crate::handlers::common::with_mailbox_write(&f.s, "acc1", "INBOX", |root| {
        mailvault_core::vault_files::store(&f.s.vault_registry, root, "acc1", "INBOX", 1, RAW.as_bytes(), &[], false)
    })
    .unwrap();
    cache_generation(&f, 1);
    renumber(&f, Some(STRANGER));
    let reply = submit(&f.s, ask(&[1], Mode::Permanent)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    untouched(&f);
    assert_eq!(f.srv.count_commands("BODY.PEEK[]"), 0, "the local copy was the capture");
    assert!(f.in_inbox(1));
    assert!(crate::message_delete_characterization_tests::bin_rows(&f.s).is_empty(), "the capture of a delete that never happened is dropped");
}

// ── the generation of the rows the user saw ─────────────────────────────────

/// `delete_queue.submit` as the app sends it, with the generation of the rows
/// it painted (`shownUidValidity`) when it knows one.
async fn submit_rpc(f: &Fixture, uids: &[u32], mode: &str, shown: Option<u32>) -> Value {
    let mut params = json!({"accountId": "acc1", "mailbox": "INBOX", "uids": uids, "mode": mode});
    if let Some(v) = shown {
        params["shownUidValidity"] = json!(v);
    }
    route(&f.s, "delete_queue.submit", &params, json!(1)).await.unwrap().result.expect("answered")
}

/// A sync already moved the cache to the new generation while the app still
/// painted the old rows: the click names the old one. Refused before anything
/// is journalled or sent, so the rows come back.
#[tokio::test]
async fn rows_shown_from_an_older_generation_than_the_cache_are_refused_before_the_journal() {
    let f = fixture(vec![]);
    cache_generation(&f, 42);
    renumber(&f, Some(STRANGER));
    let out = submit_rpc(&f, &[1, 1, 2], "trash", Some(1)).await;
    assert_eq!(out["dropped"], json!([{"uid": 1, "reason": RENUMBERED}, {"uid": 2, "reason": RENUMBERED}]), "{out}");
    assert_eq!(out["landed"], json!([]));
    assert_eq!(out["queued"], json!([]));
    assert!(f.journal().is_empty(), "nothing journalled");
    assert_eq!(f.srv.count_commands("SELECT"), 0, "nothing sent");
    untouched(&f);
    assert!(f.in_inbox(1));
}

/// What the app saw and what the cache holds: equal is recorded; only one of
/// them known, that one is recorded (the app's can only make the send
/// stricter: the SELECT still decides); neither, nothing, as before.
#[tokio::test]
async fn the_recorded_generation_is_whichever_of_the_shown_and_the_cached_one_is_known() {
    let cases: [(Option<u32>, Option<u32>, Option<u32>); 4] = [(Some(7), Some(7), Some(7)), (None, Some(5), Some(5)), (Some(7), None, Some(7)), (None, None, None)];
    for (cached, shown, want) in cases {
        let f = fixture(vec![]);
        f.s.net.test_set_online(false);
        if let Some(v) = cached {
            cache_generation(&f, v);
        }
        let out = submit_rpc(&f, &[1], "trash", shown).await;
        assert_eq!(out["queued"], json!([1]), "cached {cached:?} shown {shown:?}: {out}");
        let arg = f.journal()[0].arg.clone();
        assert_eq!(arg.get("uidValidity").and_then(Value::as_u64), want.map(u64::from), "cached {cached:?} shown {shown:?}: {arg}");
    }
}

/// The app's generation alone is never a pass: shown 1, nothing cached, the
/// server at 42. The SELECT refuses it.
#[tokio::test]
async fn a_shown_generation_alone_still_has_the_select_decide() {
    let f = fixture(vec![]);
    renumber(&f, Some(STRANGER));
    let out = submit_rpc(&f, &[1], "trash", Some(1)).await;
    assert_eq!(out["dropped"], json!([{"uid": 1, "reason": RENUMBERED}]), "{out}");
    untouched(&f);
}

/// An older entry with no recorded generation (the app's, the bulk tool's
/// before it recorded one) owes the uid: the new submit's own generation
/// guards the send.
#[tokio::test]
async fn a_uid_a_legacy_entry_owes_is_sent_in_the_submits_generation() {
    let f = fixture(vec![]);
    op_journal::queue_delete(&f.s.app_dir, "acc1", "INBOX", &[1], &json!({"mode": "trash", "bin": true})).unwrap();
    cache_generation(&f, 1);
    renumber(&f, Some(STRANGER));
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    untouched(&f);
    assert!(f.in_inbox(1));
}

/// A move refused in the right generation, then the folder renumbered before
/// the still-there check: that check is in the new generation and answers
/// nothing. The delete stops instead of being retried for ever.
#[tokio::test]
async fn a_renumber_between_the_refused_move_and_the_presence_check_stops_the_delete() {
    let mut faults = refuse_the_move();
    faults.push((Trigger::nth("SELECT", 2), Action::BumpUidValidity));
    let f = fixture(faults);
    cache_generation(&f, 1);
    let reply = submit(&f.s, ask(&[1], Mode::Trash)).await.unwrap();
    assert_eq!(reply, SubmitReply { dropped: vec![(1, RENUMBERED.into())], ..Default::default() });
    assert_eq!(f.srv.count_commands("SELECT"), 2, "the remove's, then the presence check's");
    assert!(f.in_inbox(1));
}

// ── the delete rule, once per round (owner decision 1) ──────────────────────

/// `auto` from Sent moves every uid to Trash, and the round asks where Trash
/// is once for the batch: one LIST more than the same batch sent as `trash`.
#[tokio::test]
async fn auto_from_sent_moves_the_batch_to_trash_with_one_lookup() {
    let sent = || {
        let mut sent = Mailbox::new("Sent").with_attrs(&["\\Sent"]);
        sent.add(Message::new(1, RAW).with_flags(&["\\Seen"]));
        sent.add(Message::new(2, RAW).with_flags(&["\\Seen"]));
        sent
    };
    let lists = |mode: Mode| async move {
        let f = fixture_with(vec![], r#"[{"id":"acc1"}]"#, vec![sent()]);
        let reply = submit(&f.s, Submit { mailbox: "Sent".into(), ..ask(&[1, 2], mode) }).await.unwrap();
        assert_eq!(reply.landed.len(), 2, "{mode:?}: {reply:?}");
        assert!(reply.landed.iter().all(|l| matches!(l, Landed::Deleted { trash: Some(t), .. } if t == "Trash")), "{mode:?}: {reply:?}");
        assert!(f.srv.state().find("Sent").unwrap().messages.is_empty(), "{mode:?}: left Sent");
        assert_eq!(f.srv.state().find("Trash").unwrap().messages.len(), 2, "{mode:?}: both in Trash");
        f.srv.count_commands("LIST")
    };
    assert_eq!(lists(Mode::Auto).await, lists(Mode::Trash).await + 1, "one Trash lookup for the round");
}

/// A body still downloading when its message is deleted is given up at once:
/// left running it keeps one of the account's five click connections until
/// `BODY_FETCH_TIMEOUT`, so after five of them the next message opened waited
/// behind mail nobody wanted any more.
#[tokio::test]
async fn deleting_messages_that_still_load_frees_their_connections() {
    let slow: Vec<u32> = (11..=15).collect();
    let mut folder = Mailbox::new("Work");
    for uid in slow.iter().copied().chain([16]) {
        folder.add(Message::new(uid, RAW));
    }
    let stall = |uid: &u32| (Trigger::with("FETCH", &format!("{uid} (UID FLAGS ENVELOPE INTERNALDATE BODY.PEEK[])")), Action::Delay(Duration::from_secs(20)));
    let f = fixture_with(slow.iter().map(stall).collect(), r#"[{"id":"acc1"}]"#, vec![folder]);
    script(&f.s, |_, _| Some(Ok(Outcome { gone: true, ..Default::default() })));
    let account = json!({"email": "user@example.com", "password": "hunter2", "imapHost": f.srv.host(), "imapPort": f.srv.port()});
    let open = |uid: u32| {
        let (s, params) = (Arc::clone(&f.s), json!({"account": account, "accountId": "acc1", "uid": uid, "mailbox": "Work"}));
        tokio::spawn(async move { crate::handlers::imap::route(&s, "imap_get_email_light", &params, json!(1)).await.unwrap() })
    };
    let opened: Vec<_> = slow.iter().map(|uid| open(*uid)).collect();
    for _ in 0..500 {
        if f.srv.count_commands("BODY.PEEK[])") >= slow.len() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(f.srv.count_commands("BODY.PEEK[])"), slow.len(), "every body is on the wire");

    submit(&f.s, Submit { mailbox: "Work".into(), ..ask(&slow, Mode::Auto) }).await.unwrap();

    let next = tokio::time::timeout(Duration::from_secs(5), open(16)).await.expect("the next message waited behind deleted ones").unwrap();
    assert_eq!(next.result.expect("opened")["success"], json!(true));
    for reply in opened {
        let reply = tokio::time::timeout(Duration::from_secs(1), reply).await.expect("still loading a deleted message").unwrap();
        assert!(reply.error.is_some());
    }
}
