//! Flag, delete, move, append and role-mailbox resolution.
//!
//! Trash/Sent resolution is the source of two shipped bugs: hardcoded folder
//! names missed namespaced servers (Dovecot/Hostinger `INBOX.Trash`), leaving
//! mail flagged `\Deleted` but still visible, and Sent detection fell back to
//! the wrong folder. See 8eae2ba and the Thunderbird-parity work.

mod common;

use common::{eml, session};
use mailvault_core::imap::*;
use mock_imap::state::{GmailMsg, Mailbox};
use mock_imap::{Action, MockImap, Scenario, Trigger};
use std::time::Duration;

fn inbox_with(n: u32) -> Mailbox {
    let mut mb = Mailbox::new("INBOX");
    for i in 1..=n {
        mb.add(mock_imap::Message::new(
            i,
            eml(&format!("Subject {i}"), "sender@example.com", "body"),
        ));
    }
    mb
}

#[async_std::test]
async fn set_flags_adds_and_removes() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(2)));
    let mut sess = session(&server).await;

    let written = set_flags(&mut sess, "INBOX", 1, &["\\Seen".into()], "add")
        .await
        .expect("add flag");
    assert_eq!(written, vec!["\\Seen".to_string()]);
    assert!(server.state().find("INBOX").unwrap().by_uid(1).unwrap().has_flag("\\Seen"));

    set_flags(&mut sess, "INBOX", 1, &["\\Seen".into()], "remove")
        .await
        .expect("remove flag");
    assert!(!server.state().find("INBOX").unwrap().by_uid(1).unwrap().has_flag("\\Seen"));
}

/// Namespaced Trash — the Dovecot/Hostinger layout that hardcoded names missed.
#[async_std::test]
async fn delete_resolves_a_namespaced_trash_folder() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(inbox_with(3))
            .mailbox(Mailbox::new("INBOX.Trash").with_attrs(&["\\HasNoChildren", "\\Trash"])),
    );
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 2, false, true).await.expect("delete");

    let state = server.state();
    assert!(state.find("INBOX").unwrap().by_uid(2).is_none(), "message left in INBOX");
    assert_eq!(
        state.find("INBOX.Trash").unwrap().messages.len(),
        1,
        "message never reached Trash — the exact shape of the silent-no-op bug"
    );
}

/// `Deleted Items` (Exchange-style) must also resolve, without SPECIAL-USE.
#[async_std::test]
async fn delete_falls_back_to_a_named_trash_without_special_use() {
    let server = MockImap::start(
        Scenario::new()
            .without_cap("SPECIAL-USE")
            .mailbox(inbox_with(2))
            .mailbox(Mailbox::new("Deleted Items")),
    );
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 1, false, true).await.expect("delete");
    assert_eq!(server.state().find("Deleted Items").unwrap().messages.len(), 1);
}

/// No MOVE capability: COPY + `\Deleted` + UID EXPUNGE must produce the same
/// end state, not leave a duplicate behind.
#[async_std::test]
async fn delete_falls_back_to_copy_expunge_without_move() {
    let server = MockImap::start(
        Scenario::new()
            .without_cap("MOVE")
            .mailbox(inbox_with(2))
            .mailbox(Mailbox::new("Trash").with_attrs(&["\\Trash"]))
            // Even advertised, refuse MOVE — servers lie about capabilities.
            .fault(Trigger::on("MOVE"), Action::Respond("NO".into(), "MOVE unsupported".into())),
    );
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 1, false, true).await.expect("delete");

    let state = server.state();
    assert!(state.find("INBOX").unwrap().by_uid(1).is_none(), "source copy not expunged");
    assert_eq!(state.find("Trash").unwrap().messages.len(), 1);
}

/// Permanent delete must scope UID EXPUNGE to the target and leave other
/// `\Deleted`-flagged messages alone.
#[async_std::test]
async fn permanent_delete_expunges_only_the_target_uid() {
    let mut mb = inbox_with(3);
    mb.by_uid_mut(3).unwrap().flags.push("\\Deleted".into());
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 1, true, true).await.expect("permanent delete");

    let inbox = server.state().find("INBOX").unwrap().clone();
    assert!(inbox.by_uid(1).is_none(), "uid 1 should be gone");
    assert!(
        inbox.by_uid(3).is_some(),
        "an unrelated \\Deleted message must survive a scoped UID EXPUNGE"
    );
}

/// Without UIDPLUS there is no `UID EXPUNGE` to scope the delete with — the
/// server rejects it, which failed the whole delete after the message was
/// already flagged. A plain `EXPUNGE` is what Thunderbird sends there.
#[async_std::test]
async fn permanent_delete_without_uidplus_expunges_the_mailbox() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(2)).without_cap("UIDPLUS"));
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 2, true, false).await.expect("permanent delete");

    assert_eq!(server.count_commands("UID EXPUNGE"), 0, "UID EXPUNGE needs UIDPLUS");
    assert_eq!(server.count_commands("EXPUNGE"), 1);
    let inbox = server.state().find("INBOX").unwrap().clone();
    assert!(inbox.by_uid(2).is_none(), "uid 2 should be gone");
    assert!(inbox.by_uid(1).is_some(), "an unflagged message must survive a plain EXPUNGE");
}

/// The trash branch's COPY fallback expunges too, and needs the same gate.
#[async_std::test]
async fn trash_fallback_without_uidplus_uses_plain_expunge() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(inbox_with(2))
            .mailbox(Mailbox::new("INBOX.Trash").with_attrs(&["\\HasNoChildren", "\\Trash"]))
            .without_cap("MOVE")
            .without_cap("UIDPLUS")
            // The mock runs MOVE whatever it advertises; refuse it outright so
            // the COPY fallback is the path under test.
            .fault(Trigger::on("MOVE"), Action::Respond("NO".into(), "MOVE unsupported".into())),
    );
    let mut sess = session(&server).await;

    delete_email(&mut sess, "INBOX", 1, false, false).await.expect("delete");

    assert_eq!(server.count_commands("UID EXPUNGE"), 0, "UID EXPUNGE needs UIDPLUS");
    assert_eq!(server.count_commands("EXPUNGE"), 1);
    let state = server.state();
    assert!(state.find("INBOX").unwrap().by_uid(1).is_none(), "source copy not expunged");
    assert_eq!(state.find("INBOX.Trash").unwrap().messages.len(), 1);
}

#[async_std::test]
async fn ensure_sent_mailbox_prefers_the_special_use_flag() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(inbox_with(1))
            .mailbox(Mailbox::new("Sent Items").with_attrs(&["\\HasNoChildren", "\\Sent"]))
            // A decoy that name-based heuristics would grab first.
            .mailbox(Mailbox::new("Sent")),
    );
    let mut sess = session(&server).await;

    let sent = ensure_sent_mailbox(&mut sess).await.expect("resolve Sent");
    assert_eq!(sent, "Sent Items", "\\Sent flag must beat the name heuristic");
}

#[async_std::test]
async fn ensure_sent_mailbox_creates_one_when_the_server_has_none() {
    let server = MockImap::start(
        Scenario::new().without_cap("SPECIAL-USE").mailbox(inbox_with(1)),
    );
    let mut sess = session(&server).await;

    let sent = ensure_sent_mailbox(&mut sess).await.expect("create Sent");
    assert!(
        server.state().find(&sent).is_some(),
        "resolved '{sent}' but the server has no such mailbox"
    );
}

/// Dovecot/Courier with `INBOX.` as the personal namespace refuse a root-level
/// CREATE (`[CANNOT] create failure: NAME NOT ALLOWED`), which is what "Could
/// not snooze" reported. The mock refuses without creating anything, so the
/// folder can only exist if the retry under INBOX made it.
#[async_std::test]
async fn ensure_snoozed_mailbox_goes_under_inbox_when_the_server_refuses_the_root() {
    let server = MockImap::start(
        Scenario::new().without_cap("SPECIAL-USE").inbox_namespace(".").mailbox(inbox_with(1)),
    );
    let mut sess = session(&server).await;

    let snoozed = ensure_snoozed_mailbox(&mut sess).await.expect("create Snoozed");
    assert_eq!(snoozed, "INBOX.Snoozed");
    assert!(server.state().find("Snoozed").is_none(), "the refused root CREATE must not have made a folder");
    assert_eq!(server.count_commands("CREATE"), 2);

    // The snooze itself: the move into the path that came back.
    move_uids(&mut sess, "INBOX", &snoozed, &[1], true, true).await.expect("move into Snoozed");
    assert_eq!(server.state().find("INBOX.Snoozed").unwrap().messages.len(), 1);

    // The next snooze finds it rather than creating another.
    assert_eq!(ensure_snoozed_mailbox(&mut sess).await.expect("resolve Snoozed"), "INBOX.Snoozed");
    assert_eq!(server.count_commands("CREATE"), 2);
}

/// The prefix the app snoozes locally on (src/services/workflows/snooze.js):
/// the server answered, and will not host a Snoozed folder.
const SNOOZE_REFUSED: &str = "E_SNOOZE_FOLDER_REFUSED:";

async fn snoozed_folder_error(scenario: Scenario) -> (MockImap, String) {
    let server = MockImap::start(scenario.without_cap("SPECIAL-USE").mailbox(inbox_with(1)));
    let mut sess = session(&server).await;
    let err = ensure_snoozed_mailbox(&mut sess).await.expect_err("no Snoozed folder to be had");
    (server, err)
}

/// Neither the root nor INBOX is inside the personal namespace, so both
/// CREATEs are refused and nothing is made.
#[async_std::test]
async fn ensure_snoozed_mailbox_reports_a_server_that_refuses_both_creates() {
    let mut scenario = Scenario::new();
    scenario.state.personal_namespace = Some("Mail/".into());
    let (server, err) = snoozed_folder_error(scenario).await;
    assert!(err.starts_with(SNOOZE_REFUSED), "{err}");
    assert_eq!(server.count_commands("CREATE"), 2);
    assert_eq!(server.state().mailboxes.len(), 1, "nothing was created");
}

/// A folder or label named Snoozed that LIST does not show: the retry under
/// INBOX is skipped on purpose, so there is nothing else to try.
#[async_std::test]
async fn ensure_snoozed_mailbox_reports_an_already_exists_it_cannot_see() {
    let (server, err) = snoozed_folder_error(Scenario::new().fault(
        Trigger::on("CREATE"),
        Action::Respond("NO".into(), "[ALREADYEXISTS] Mailbox already exists".into()),
    ))
    .await;
    assert!(err.starts_with(SNOOZE_REFUSED), "{err}");
    assert_eq!(server.count_commands("CREATE"), 1);
}

#[async_std::test]
async fn ensure_snoozed_mailbox_reports_a_bad_reply_to_create() {
    let (_server, err) = snoozed_folder_error(
        Scenario::new().fault(Trigger::on("CREATE"), Action::Respond("BAD".into(), "Invalid mailbox name".into())),
    )
    .await;
    assert!(err.starts_with(SNOOZE_REFUSED), "{err}");
}

/// A NIL delimiter is a namespace with no hierarchy: nothing goes under
/// INBOX, so a refused root CREATE is the end of it.
#[async_std::test]
async fn ensure_snoozed_mailbox_reports_a_refusal_with_no_delimiter_to_nest_under() {
    let mut scenario = Scenario::new().fault(
        Trigger::on("LIST"),
        Action::RespondRaw("* LIST (\\HasNoChildren) NIL \"INBOX\"\r\n{tag} OK LIST completed\r\n".into()),
    );
    scenario.state.personal_namespace = Some("Mail/".into());
    let (server, err) = snoozed_folder_error(scenario).await;
    assert!(err.starts_with(SNOOZE_REFUSED), "{err}");
    assert_eq!(server.count_commands("CREATE"), 1);
}

/// A server that did not answer is not a server that refused: the app shows
/// these as errors rather than snoozing locally.
#[async_std::test]
async fn ensure_snoozed_mailbox_does_not_type_a_failed_list_or_a_dropped_create() {
    let (_server, err) = snoozed_folder_error(
        Scenario::new().fault(Trigger::on("LIST"), Action::Respond("NO".into(), "LIST unavailable".into())),
    )
    .await;
    assert!(!err.starts_with(SNOOZE_REFUSED), "{err}");

    let (_server, err) =
        snoozed_folder_error(Scenario::new().fault(Trigger::on("CREATE"), Action::DropConnection)).await;
    assert!(!err.starts_with(SNOOZE_REFUSED), "{err}");
}

/// Trash and Sent keep their plain error text: only Snoozed has a fallback.
#[async_std::test]
async fn ensure_sent_mailbox_refusal_carries_no_snooze_code() {
    let mut scenario = Scenario::new().without_cap("SPECIAL-USE").mailbox(inbox_with(1));
    scenario.state.personal_namespace = Some("Mail/".into());
    let server = MockImap::start(scenario);
    let mut sess = session(&server).await;
    let err = ensure_sent_mailbox(&mut sess).await.expect_err("refused");
    assert!(err.starts_with("CREATE "), "{err}");
}

#[async_std::test]
async fn ensure_sent_mailbox_goes_under_inbox_when_the_server_refuses_the_root() {
    let server = MockImap::start(
        Scenario::new().without_cap("SPECIAL-USE").inbox_namespace(".").mailbox(inbox_with(1)),
    );
    let mut sess = session(&server).await;

    let sent = ensure_sent_mailbox(&mut sess).await.expect("create Sent");
    assert_eq!(sent, "INBOX.Sent");
    assert!(server.state().find("INBOX.Sent").is_some());
    assert!(server.state().find("Sent").is_none());
}

#[async_std::test]
async fn append_stores_the_message_and_reports_the_new_uid() {
    let server = MockImap::start(
        Scenario::new().mailbox(inbox_with(1)).mailbox(Mailbox::new("Sent").with_attrs(&["\\Sent"])),
    );
    let mut sess = session(&server).await;

    let raw = eml("Sent from MailVault", "user@example.com", "hello").into_bytes();
    append_email(&mut sess, "Sent", &raw, "\\Seen", None).await.expect("append");

    let sent = server.state().find("Sent").unwrap().clone();
    assert_eq!(sent.messages.len(), 1);
    assert!(String::from_utf8_lossy(&sent.messages[0].raw).contains("Sent from MailVault"));
}

/// Hostinger went silent for 15+ seconds after an SMTP send before answering
/// APPEND. The verified path must ride that out, not give up.
///
/// Runs under tokio, not async-std: `append_email_verified` wraps its APPEND in
/// `tokio::time::timeout`, so it panics without a tokio reactor. That matches
/// production (daemon and Tauri are both tokio) but it is a real coupling.
#[tokio::test]
async fn append_verified_survives_a_slow_server() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("Sent").with_attrs(&["\\Sent"]))
            .fault(Trigger::on("APPEND"), Action::Delay(Duration::from_millis(1200))),
    );
    let mut sess = session(&server).await;

    let raw = eml("Delayed", "user@example.com", "hello").into_bytes();
    let (before, after, found) =
        append_email_verified(&mut sess, "Sent", &raw, "\\Seen", Some("<delayed@example.com>"), None)
            .await
            .expect("append should survive a slow server");

    assert_eq!(before, 0);
    assert_eq!(after, 1);
    assert_eq!(found, Some(1), "the appended message must be findable by Message-ID");
}

#[async_std::test]
async fn append_to_a_missing_mailbox_reports_the_failure() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(1)));
    let mut sess = session(&server).await;

    let raw = eml("Nowhere", "user@example.com", "hello").into_bytes();
    let err = append_email(&mut sess, "NoSuchFolder", &raw, "", None)
        .await
        .expect_err("append to a missing mailbox must fail");
    assert!(err.to_lowercase().contains("append"), "unhelpful error: {err}");
}

/// The synchronous-literal APPEND is the one form every server takes, so its
/// line is pinned whole: an argument in the wrong PLACE passes every substring
/// check.
#[async_std::test]
async fn append_sends_flags_then_date_then_a_synchronous_literal() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let mut sess = session(&server).await;
    let raw = eml("Migrated", "a@example.com", "body");

    append_email(&mut sess, "INBOX", raw.as_bytes(), "\\Seen \\Flagged", Some("05-Mar-2019 08:15:00 +0000"))
        .await
        .expect("append");

    let append = server.commands().into_iter().find(|c| c.contains("APPEND")).expect("an APPEND line");
    let (_tag, rest) = append.split_once(' ').expect("tag and command");
    assert_eq!(
        rest,
        format!("APPEND \"INBOX\" (\\Seen \\Flagged) \"05-Mar-2019 08:15:00 +0000\" {{{}}}", raw.len()),
        "mailbox, (flags), \"date-time\", then a literal WITHOUT the `+`: {append}"
    );
    let state = server.state();
    let msg = state.find("INBOX").unwrap().messages.last().expect("appended");
    assert!(msg.has_flag("\\Seen") && msg.has_flag("\\Flagged"), "flags dropped: {:?}", msg.flags);
    assert_eq!(msg.internal_date, "05-Mar-2019 08:15:00 +0000");
}

/// A hand-written literal upload has to carry what the library's own `append`
/// did: every byte, and more than one socket write's worth. (Non-ASCII, but
/// valid UTF-8: the mock keeps a message through `String::from_utf8_lossy`, so
/// it cannot show whether stray 8-bit bytes survived.)
#[async_std::test]
async fn append_stores_a_large_non_ascii_message_byte_for_byte() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let mut sess = session(&server).await;
    let mut raw = String::from(
        "From: a@example.com\r\nSubject: café\r\nMessage-ID: <wide@example.com>\r\n\
         Content-Type: text/plain; charset=UTF-8\r\n\r\n",
    );
    for _ in 0..20_000 {
        raw.push_str("naïve ☕ bytes\r\n");
    }

    append_email(&mut sess, "INBOX", raw.as_bytes(), "", None).await.expect("append");

    let state = server.state();
    let stored = &state.find("INBOX").unwrap().messages.last().expect("appended").raw;
    assert_eq!(stored.len(), raw.len());
    assert!(stored == raw.as_bytes(), "the stored bytes differ from the uploaded ones");
}

/// A `Respond` fault only rewrites the reply: the mock has stored the message
/// by then, so this asserts what the CALLER is told, not the server's contents.
#[async_std::test]
async fn append_refused_after_the_literal_is_an_error() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX"))
            .fault(Trigger::on("APPEND"), Action::Respond("NO".into(), "Quota exceeded".into())),
    );
    let mut sess = session(&server).await;
    let raw = eml("Too big", "a@example.com", "body");

    let err = append_email(&mut sess, "INBOX", raw.as_bytes(), "", None)
        .await
        .expect_err("a tagged NO must not read as an upload that happened");
    assert!(err.contains("APPEND") && err.contains("Quota exceeded"), "the server's words are lost: {err}");
    // The refusal left the stream in step: the next command still works.
    select_mailbox(&mut sess, "INBOX").await.expect("session usable after a refused APPEND");
}

// ── move_uids ──────────────────────────────────────────────────────────────
// The shipped move fallback (src-tauri/move_emails.rs, deleted with this)
// collected and discarded the STORE and EXPUNGE streams, so a socket that died
// after COPY reported a successful move and the message stayed in both folders.

fn inbox_and_archive(n: u32) -> Scenario {
    Scenario::new().mailbox(inbox_with(n)).mailbox(Mailbox::new("Archive"))
}

#[async_std::test]
async fn move_uids_uses_uid_move_when_the_server_has_it() {
    let server = MockImap::start(inbox_and_archive(2));
    let mut sess = session(&server).await;

    let moved = move_uids(&mut sess, "INBOX", "Archive", &[1], true, true).await.expect("move");

    assert_eq!(moved.moved, 1);
    let state = server.state();
    assert!(state.find("INBOX").unwrap().by_uid(1).is_none(), "source still holds uid 1");
    assert_eq!(state.find("Archive").unwrap().messages.len(), 1);
    assert_eq!(server.count_commands("UID MOVE"), 1);
    assert_eq!(server.count_commands("UID COPY"), 0);
}

/// A big UID MOVE on a throttled server can sit silent for longer than
/// `CMD_STALL` and still be moving the mail. Cut off at 15s it reported a
/// failure for a move that happened; mutations get `PATIENT_STALL` instead.
#[async_std::test]
async fn a_move_the_server_is_slow_to_confirm_is_waited_for() {
    let server = MockImap::start(
        inbox_and_archive(1).fault(Trigger::on("MOVE"), Action::Delay(CMD_STALL + Duration::from_secs(5))),
    );
    let mut sess = session(&server).await;

    let moved = move_uids(&mut sess, "INBOX", "Archive", &[1], true, true)
        .await
        .expect("a live server that is slow to answer a MOVE is not a dead socket");

    assert_eq!(moved.moved, 1);
    assert_eq!(server.state().find("Archive").unwrap().messages.len(), 1);
}

#[async_std::test]
async fn move_uids_falls_back_to_copy_delete_expunge_without_move() {
    let server = MockImap::start(inbox_and_archive(2).without_cap("MOVE"));
    let mut sess = session(&server).await;

    let moved = move_uids(&mut sess, "INBOX", "Archive", &[1, 2], false, true).await.expect("move");

    assert_eq!(moved.moved, 2);
    let state = server.state();
    assert!(state.find("INBOX").unwrap().messages.is_empty(), "source still holds the messages");
    assert_eq!(state.find("Archive").unwrap().messages.len(), 2);
    assert_eq!(server.count_commands("UID COPY"), 1);
    assert_eq!(server.count_commands("UID EXPUNGE"), 1);
}

/// Without UIDPLUS there is no `UID EXPUNGE`; a plain `EXPUNGE` takes every
/// `\Deleted` message in the mailbox and leaves the rest — what Thunderbird
/// does on the same servers.
#[async_std::test]
async fn move_uids_without_uidplus_expunges_the_mailbox() {
    let server = MockImap::start(inbox_and_archive(2).without_cap("MOVE").without_cap("UIDPLUS"));
    let mut sess = session(&server).await;

    move_uids(&mut sess, "INBOX", "Archive", &[2], false, false).await.expect("move");

    assert_eq!(server.count_commands("UID EXPUNGE"), 0, "UID EXPUNGE needs UIDPLUS");
    assert_eq!(server.count_commands("EXPUNGE"), 1);
    let state = server.state();
    assert!(state.find("INBOX").unwrap().by_uid(2).is_none());
    assert!(state.find("INBOX").unwrap().by_uid(1).is_some(), "an unflagged message must survive a plain EXPUNGE");
    assert_eq!(state.find("Archive").unwrap().messages.len(), 1);
}

/// Negative control for the bug itself: with every STORE dying, the move
/// cannot succeed — an `Ok` here is the shipped defect.
#[async_std::test]
async fn a_move_whose_socket_dies_after_copy_is_an_error_not_a_success() {
    let server = MockImap::start(
        inbox_and_archive(1)
            .without_cap("MOVE")
            .fault(Trigger::on("STORE"), Action::DropConnection),
    );
    let mut sess = session(&server).await;

    let err = move_uids(&mut sess, "INBOX", "Archive", &[1], false, true)
        .await
        .expect_err("a dead socket after COPY must not report a move");

    assert!(pool::is_connection_lost(&err), "must read as a lost connection: {err}");
    assert!(server.state().find("INBOX").unwrap().by_uid(1).is_some(), "the source copy is still there");
}

// ── COPYUID ────────────────────────────────────────────────────────────────
// The destination uids a move or a trash-delete lands on. Without them an undo
// has nothing to address the moved copy by, and re-finding it means a search
// per message.

#[async_std::test]
async fn move_uids_reports_the_destination_uids_from_the_untagged_copyuid() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(3)).mailbox(Mailbox::new("Archive")));
    let mut sess = session(&server).await;
    let out = move_uids(&mut sess, "INBOX", "Archive", &[1, 3], true, true).await.expect("move");
    assert_eq!(out.moved, 2);
    assert_eq!(out.new_uids, Some(vec![1, 2]), "Archive was empty: uids 1 and 2");
}

/// RFC 4315 puts COPY's COPYUID in the TAGGED OK, not an untagged line — a
/// reader that only watches untagged responses sees none on the fallback path.
#[async_std::test]
async fn move_fallback_reads_copyuid_from_the_tagged_ok() {
    let server = MockImap::start(
        Scenario::new().mailbox(inbox_with(2)).mailbox(Mailbox::new("Archive"))
            .without_cap("MOVE").fault(Trigger::on("MOVE"), Action::Respond("NO".into(), "MOVE not supported".into())),
    );
    let mut sess = session(&server).await;
    let out = move_uids(&mut sess, "INBOX", "Archive", &[2], false, true).await.expect("copy fallback");
    assert_eq!(out.new_uids, Some(vec![1]));
    assert_eq!(server.count_commands("UID COPY"), 1);
}

/// An email kept in the vault whose server copy is gone still has a row, and a
/// move of it is answered OK with nothing moved. Read as a success it left the
/// list as "Moved to Spam", with an undo that could find nothing to move back.
#[async_std::test]
async fn a_move_names_the_uids_the_source_did_not_hold() {
    for has_move in [true, false] {
        let server = MockImap::start(inbox_and_archive(2));
        let mut sess = session(&server).await;

        let none = move_uids(&mut sess, "INBOX", "Archive", &[9], has_move, true).await.expect("an OK");
        assert_eq!((none.moved, none.new_uids, none.missing), (0, None, vec![9]), "has_move {has_move}");

        let some = move_uids(&mut sess, "INBOX", "Archive", &[2, 9], has_move, true).await.expect("move");
        assert_eq!((some.moved, some.new_uids, some.missing), (1, Some(vec![1]), vec![9]), "has_move {has_move}");
    }
}

// ── move_missing ───────────────────────────────────────────────────────────

fn with_id(mb: &str, ids: &[&str]) -> Mailbox {
    let mut out = Mailbox::new(mb);
    for (i, id) in ids.iter().enumerate() {
        let raw = format!("From: a@example.com\r\nSubject: s\r\nMessage-ID: <{id}>\r\n\r\nbody\r\n");
        out.add(mock_imap::Message::new(i as u32 + 1, raw.into_bytes()));
    }
    out
}

/// Archived in Gmail elsewhere, still listed in INBOX from the vault: Spam
/// takes it out of All Mail, and the folder named is where an undo returns it.
#[async_std::test]
async fn a_message_gmail_archived_is_moved_out_of_all_mail() {
    const ALL_MAIL: &str = "[Gmail]/All Mail";
    const SPAM: &str = "[Gmail]/Spam";
    let raw = b"From: a@example.com\r\nSubject: s\r\nMessage-ID: <gone@x>\r\n\r\nbody\r\n".to_vec();
    let server = MockImap::start(Scenario::gmail().gmail_message(GmailMsg::new(raw).labels(&["Work"])));
    let mut sess = session(&server).await;

    let found = move_missing(&mut sess, "INBOX", SPAM, &[(47951, "<gone@x>".into())], true, true).await.expect("found");
    assert_eq!(found, vec![FoundMove { uid: 47951, from: ALL_MAIL.into(), new_uid: Some(1) }]);
    assert_eq!(server.state().find(SPAM).unwrap().messages.len(), 1);
    assert!(server.state().find(ALL_MAIL).unwrap().messages.is_empty());

    let back = move_uids(&mut sess, SPAM, ALL_MAIL, &[1], true, true).await.expect("undo");
    assert_eq!((back.moved, back.missing), (1, vec![]));
    assert_eq!(server.state().find(ALL_MAIL).unwrap().messages.len(), 1);
}

#[async_std::test]
async fn a_missing_message_is_moved_from_the_one_folder_that_holds_it() {
    let scenario = Scenario::new()
        .mailbox(with_id("INBOX", &["back@x"]))
        .mailbox(with_id("Work", &["one@x", "two@x", "xsub@x", "done@x", "twice@x", "twice@x"]))
        .mailbox(with_id("Home", &["two@x"]))
        .mailbox(with_id("Sent", &["sent@x"]).with_attrs(&["\\Sent"]))
        .mailbox(with_id("Junk", &["there@x"]).with_attrs(&["\\Junk"]));
    let server = MockImap::start(scenario);
    let mut sess = session(&server).await;
    let ask = |uid: u32, id: &str| (uid, id.to_string());
    let asked = [
        ask(90, "back@x"),  // in the folder itself, under a new uid
        ask(91, "<one@x>"), // in one other folder
        ask(92, "two@x"),   // in two
        ask(93, "sub@x"),   // only inside another message's id
        ask(94, "sent@x"),  // only the sent copy
        ask(95, "there@x"), // already where it is going
        ask(96, "none@x"),
        ask(97, "done@x"),
        ask(98, "a\r\nA1 LOGOUT"),
        ask(99, ""),
        ask(100, "twice@x"), // the sender picks the id: one of these may be a forgery
    ];
    let mut found = move_missing(&mut sess, "INBOX", "Junk", &asked, true, true).await.expect("found");
    found.sort_by_key(|f| f.uid);
    assert_eq!(
        found,
        vec![
            FoundMove { uid: 90, from: "INBOX".into(), new_uid: Some(2) },
            FoundMove { uid: 91, from: "Work".into(), new_uid: Some(3) },
            FoundMove { uid: 95, from: "Junk".into(), new_uid: Some(1) },
            FoundMove { uid: 97, from: "Work".into(), new_uid: Some(4) },
        ]
    );
    assert_eq!(server.state().find("Work").unwrap().messages.len(), 4);
    assert_eq!(server.state().find("Home").unwrap().messages.len(), 1);
    assert_eq!(server.state().find("Sent").unwrap().messages.len(), 1);
}

/// A server that moved the message but sent no COPYUID did not lose it.
#[async_std::test]
async fn a_move_with_no_copyuid_is_not_called_missing() {
    let server = MockImap::start(inbox_and_archive(2).without_cap("UIDPLUS"));
    let mut sess = session(&server).await;
    let out = move_uids(&mut sess, "INBOX", "Archive", &[1], true, true).await.expect("move");
    assert_eq!((out.moved, out.missing), (1, vec![]), "the EXPUNGE says it left");
}

#[async_std::test]
async fn move_without_uidplus_reports_no_destination_uids() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(2)).mailbox(Mailbox::new("Archive")).without_cap("UIDPLUS"));
    let mut sess = session(&server).await;
    let out = move_uids(&mut sess, "INBOX", "Archive", &[1], true, false).await.expect("move");
    assert_eq!(out.moved, 1);
    assert_eq!(out.new_uids, None, "no UIDPLUS → the server sends no COPYUID → None, never a guess");
}

#[async_std::test]
async fn delete_to_trash_reports_where_the_message_went() {
    let server = MockImap::start(
        Scenario::new().mailbox(inbox_with(2)).mailbox(Mailbox::new("INBOX.Trash").with_attrs(&["\\HasNoChildren", "\\Trash"])),
    );
    let mut sess = session(&server).await;
    let out = delete_email(&mut sess, "INBOX", 2, false, true).await.expect("delete");
    assert_eq!(out, DeleteOutcome { trash: Some("INBOX.Trash".into()), trash_uid: Some(1) });
    let out = delete_email(&mut sess, "INBOX", 1, true, true).await.expect("permanent");
    assert_eq!(out, DeleteOutcome::default());
}

#[test]
fn quote_mailbox_escapes_what_imap_needs() {
    assert_eq!(quote_mailbox("INBOX.Trash").unwrap(), "\"INBOX.Trash\"");
    assert_eq!(quote_mailbox("Say \"hi\"\\x").unwrap(), "\"Say \\\"hi\\\"\\\\x\"");
    assert!(quote_mailbox("bad\r\nname").is_err());
}

// ── APPEND date ────────────────────────────────────────────────────────────
// Both APPEND paths sent no INTERNALDATE, so every migrated or restored
// message arrived dated "now" on the server.

#[async_std::test]
async fn append_carries_the_internal_date() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let mut sess = session(&server).await;
    let raw = eml("Old news", "a@example.com", "body");

    append_email(&mut sess, "INBOX", raw.as_bytes(), "\\Seen", Some("05-Mar-2019 08:15:00 +0100"))
        .await
        .expect("append");

    let state = server.state();
    let msg = state.find("INBOX").unwrap().messages.last().expect("appended");
    assert_eq!(msg.internal_date, "05-Mar-2019 08:15:00 +0100");
    // RFC 3501: `APPEND mailbox [(flags)] ["date-time"] literal`. An unparenthesized
    // flag list puts the date in a position no server parses.
    assert!(
        server
            .commands()
            .iter()
            .any(|c| c.contains("APPEND") && c.contains("(\\Seen) \"05-Mar-2019 08:15:00 +0100\"")),
        "the flag list must be parenthesized and the date-time quoted: {:?}",
        server.commands()
    );
}

/// Runs under tokio, not async-std: `append_email_verified` wraps its APPEND in
/// `tokio::time::timeout` (see `append_verified_survives_a_slow_server`).
#[tokio::test]
async fn verified_append_carries_the_internal_date_too() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let config = common::config_for(&server);
    let mut sess = create_imap_session_no_compress(&config, &common::pool()).await.expect("session");
    let raw = eml("Old news", "a@example.com", "body");

    append_email_verified(&mut sess, "INBOX", raw.as_bytes(), "", None, Some("05-Mar-2019 08:15:00 +0100"))
        .await
        .expect("verified append");

    let state = server.state();
    assert_eq!(state.find("INBOX").unwrap().messages.last().unwrap().internal_date, "05-Mar-2019 08:15:00 +0100");
}

/// The verified path is what a migration and a restore both append through, and
/// it hand-rolls its command line to get LITERAL+ (`{n+}`) — Hostinger never
/// answered the `+ Ready` of a synchronous literal. Hand-rolled means the RFC
/// 3501 order is ours to get wrong: `APPEND mailbox (flags) "date-time" {n+}`.
/// Flags and a date have never been sent together on this path before, and a
/// date in the flags' position is a message dated "now" on every server that
/// parses it at all.
///
/// Runs under tokio, not async-std: `append_email_verified` wraps its APPEND in
/// `tokio::time::timeout` (see `append_verified_survives_a_slow_server`).
#[tokio::test]
async fn verified_append_sends_flags_then_date_then_a_non_sync_literal() {
    let server = MockImap::start(
        Scenario::new()
            .capabilities(&[
                "IMAP4rev1", "UIDPLUS", "MOVE", "CONDSTORE", "IDLE", "SPECIAL-USE",
                "AUTH=XOAUTH2", "LITERAL+",
            ])
            .mailbox(Mailbox::new("INBOX")),
    );
    let config = common::config_for(&server);
    let mut sess = create_imap_session_no_compress(&config, &common::pool()).await.expect("session");
    let raw = eml("Migrated", "a@example.com", "body");

    let (before, after, found) = append_email_verified(
        &mut sess,
        "INBOX",
        raw.as_bytes(),
        "\\Seen \\Flagged",
        Some("<migrated@example.com>"),
        Some("05-Mar-2019 08:15:00 +0000"),
    )
    .await
    .expect("verified append");
    assert_eq!((before, after, found), (0, 1, Some(1)));

    // The whole line after the tag, not a `contains`: the defect this guards is
    // an argument in the wrong PLACE, which every substring check still passes.
    let append = server
        .commands()
        .into_iter()
        .find(|c| c.contains("APPEND"))
        .expect("an APPEND line");
    let (_tag, rest) = append.split_once(' ').expect("tag and command");
    assert_eq!(
        rest,
        format!(
            "APPEND \"INBOX\" (\\Seen \\Flagged) \"05-Mar-2019 08:15:00 +0000\" {{{}+}}",
            raw.len()
        ),
        "RFC 3501 order is mailbox, (flags), \"date-time\", literal: {append}"
    );

    let state = server.state();
    let msg = state.find("INBOX").unwrap().messages.last().expect("appended");
    assert!(msg.has_flag("\\Seen") && msg.has_flag("\\Flagged"), "flags dropped: {:?}", msg.flags);
    assert_eq!(msg.internal_date, "05-Mar-2019 08:15:00 +0000");
}

#[test]
fn internal_date_comes_from_the_date_header() {
    // eml() writes `Date: Thu, 01 Jan 2026 12:00:00 +0000`.
    let raw = eml("Old news", "a@example.com", "body");
    assert_eq!(internal_date_from_raw(raw.as_bytes()).as_deref(), Some("01-Jan-2026 12:00:00 +0000"));
    assert_eq!(internal_date_from_raw(b"Subject: no date\r\n\r\nx"), None);
}

/// `internal_date_from_raw`'s only other test exposure hands it a fixed UTC
/// offset, so `%z` never renders a non-zero offset from this function's own
/// output. Pin the RFC 3501 form directly against a non-zero offset.
#[test]
fn imap_date_time_renders_the_rfc_3501_form() {
    use chrono::TimeZone;
    let dt = chrono::FixedOffset::east_opt(3600)
        .unwrap()
        .with_ymd_and_hms(2019, 3, 5, 8, 15, 0)
        .unwrap();
    assert_eq!(imap_date_time(&dt), "05-Mar-2019 08:15:00 +0100");
}

#[async_std::test]
async fn set_flags_sends_keywords_without_a_backslash() {
    let server = MockImap::start(Scenario::new().mailbox(inbox_with(1)));
    let mut sess = session(&server).await;
    let written = set_flags(&mut sess, "INBOX", 1, &["$Forwarded".into(), "\\Flagged".into()], "add")
        .await.expect("store");
    assert_eq!(written, vec!["$Forwarded".to_string(), "\\Flagged".to_string()]);
    let store = server.commands().into_iter().find(|c| c.to_uppercase().contains("UID STORE")).unwrap();
    assert!(store.contains("+FLAGS ($Forwarded \\Flagged)"), "B12: keyword mangled: {store}");
    assert!(!store.contains("\\$Forwarded"), "{store}");
    let msg = server.state().find("INBOX").unwrap().by_uid(1).unwrap().clone();
    assert!(msg.has_flag("$Forwarded") && msg.has_flag("\\Flagged"));
}

#[async_std::test]
async fn set_flags_skips_what_permanentflags_forbids_and_never_errors() {
    // A server that keeps only \Seen and \Deleted: star and keywords are refused.
    let server = MockImap::start(
        Scenario::new().mailbox(inbox_with(1)).permanent_flags(&["\\Seen", "\\Deleted"]),
    );
    let mut sess = session(&server).await;
    let written = set_flags(&mut sess, "INBOX", 1, &["\\Flagged".into(), "$Forwarded".into()], "add")
        .await.expect("must not fail a reply over a flag the server cannot keep");
    assert!(written.is_empty());
    assert_eq!(server.count_commands("UID STORE"), 0, "nothing permitted → nothing sent");

    let written = set_flags(&mut sess, "INBOX", 1, &["\\Seen".into(), "\\Flagged".into()], "add")
        .await.expect("store");
    assert_eq!(written, vec!["\\Seen".to_string()]);
    let store = server.commands().into_iter().filter(|c| c.to_uppercase().contains("UID STORE")).last().unwrap();
    assert!(store.contains("+FLAGS (\\Seen)") && !store.contains("Flagged"), "{store}");
}

#[test]
fn permitted_flags_pure_rules() {
    use async_imap::types::Flag;
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    // \* = any keyword; system flags still need to be listed.
    let perm = vec![Flag::Seen, Flag::MayCreate];
    assert_eq!(permitted_flags(&s(&["\\Seen", "\\Flagged", "$Forwarded"]), &perm), s(&["\\Seen", "$Forwarded"]));
    // An empty PERMANENTFLAGS (server said nothing) permits everything — RFC 3501 §7.1: absence means no restriction announced.
    assert_eq!(permitted_flags(&s(&["\\Flagged", "$Junk"]), &[]), s(&["\\Flagged", "$Junk"]));
    // \Recent is never writable.
    assert_eq!(permitted_flags(&s(&["\\Recent"]), &[Flag::MayCreate]), Vec::<String>::new());
    assert_eq!(wire_flag("Seen"), "\\Seen");
    assert_eq!(wire_flag("\\Answered"), "\\Answered");
    assert_eq!(wire_flag("$Forwarded"), "$Forwarded");
    assert_eq!(wire_flag("MyTag"), "MyTag");
}

/// The gate above is only meaningful against a mock that behaves like a real
/// server: what PERMANENTFLAGS forbids is dropped silently, not stored. Sent
/// raw, because `set_flags` will never put a forbidden flag on the wire.
#[async_std::test]
async fn mock_drops_a_stored_flag_permanentflags_forbids() {
    let server =
        MockImap::start(Scenario::new().mailbox(inbox_with(1)).permanent_flags(&["\\Seen"]));
    let mut sess = session(&server).await;
    sess.select("INBOX").await.expect("select");
    sess.run_command_and_check_ok("UID STORE 1 +FLAGS (\\Seen \\Flagged $Forwarded)")
        .await
        .expect("store");
    let msg = server.state().find("INBOX").unwrap().by_uid(1).unwrap().clone();
    assert!(msg.has_flag("\\Seen"), "{:?}", msg.flags);
    assert!(
        !msg.has_flag("\\Flagged") && !msg.has_flag("$Forwarded"),
        "mock kept a flag PERMANENTFLAGS forbids: {:?}",
        msg.flags
    );
}
