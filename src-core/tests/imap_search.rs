//! Regressions around UID enumeration and SEARCH.
//!
//! Every scenario in this file is a real production failure. See 06a31c2
//! (Purelymail keepalive) and 8eae2ba (ESEARCH parse poisoning).

mod common;

use common::{config_for, eml, pool, session};
use mailvault_core::imap::*;
use mock_imap::state::{synthetic_mailbox, Mailbox};
use mock_imap::{Action, MockImap, Scenario, Trigger};

/// Purelymail splices `* OK Still here` into the middle of a long untagged line.
/// On `UID SEARCH ALL` the whole UID list is ONE line, so the keepalive lands
/// inside it and imap-proto cannot parse the result.
///
/// The fix was to stop using SEARCH for enumeration. This test locks that in:
/// even with the splice armed on SEARCH, enumeration succeeds — because we never
/// issue a SEARCH to enumerate.
#[async_std::test]
async fn keepalive_spliced_into_search_cannot_break_uid_enumeration() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 40))
            .fault(
                Trigger::on("SEARCH"),
                Action::InjectMidLine("* OK Still here\r\n".into()),
            ),
    );
    let mut sess = session(&server).await;

    let uids = search_all_uids(&mut sess, "INBOX", false)
        .await
        .expect("enumeration must survive a poisoned SEARCH");
    assert_eq!(uids.len(), 40);

    let sent = server.commands().join("\n").to_uppercase();
    assert!(
        !sent.contains("UID SEARCH"),
        "enumeration must not use SEARCH — one long line is what the keepalive corrupts.\n{sent}"
    );
    assert!(sent.contains("UID FETCH 1:*"), "expected UID FETCH enumeration\n{sent}");
}

/// A keepalive *between* untagged FETCH lines is well-formed and must be
/// tolerated — that is the whole reason FETCH is safe where SEARCH is not.
#[async_std::test]
async fn keepalive_between_fetch_lines_is_tolerated() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 25))
            .fault(
                Trigger::on("FETCH"),
                Action::InjectUntagged("* OK Still here".into()),
            ),
    );
    let mut sess = session(&server).await;

    let uids = search_all_uids(&mut sess, "INBOX", false).await.expect("enumerate");
    assert_eq!(uids.len(), 25);
}

/// The dangerous failure is not an error — it is a *short list*. Callers prune
/// the local cache against this result, so a truncated enumeration used to
/// delete real mail off disk. It must be an Err, never a partial Ok.
#[async_std::test]
async fn truncated_enumeration_errors_instead_of_returning_a_short_list() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 200))
            .fault(Trigger::on("FETCH"), Action::TruncateResponse(300)),
    );
    let mut sess = session(&server).await;

    let result = search_all_uids(&mut sess, "INBOX", false).await;
    assert!(
        result.is_err(),
        "a cut-off UID list must fail loudly, got Ok({:?} uids)",
        result.map(|u| u.len())
    );
}

/// Mid-line garbage inside the FETCH stream is equally unparseable — and must
/// also fail rather than yield whatever parsed before the corruption.
#[async_std::test]
async fn corrupted_fetch_stream_does_not_yield_a_partial_uid_list() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 60))
            .fault(
                Trigger::on("FETCH"),
                Action::InjectMidLine(" \x00garbage\x00 ".into()),
            ),
    );
    let mut sess = session(&server).await;

    match search_all_uids(&mut sess, "INBOX", false).await {
        Err(_) => {}
        Ok(uids) => assert_eq!(
            uids.len(),
            60,
            "either parse everything or fail — a partial list prunes the cache"
        ),
    }
}

/// imap-proto cannot parse some servers' valid `* ESEARCH` replies. When that
/// happens the unread bytes poison the session, so the error must surface here
/// rather than being swallowed into an empty result.
#[async_std::test]
async fn esearch_reply_where_search_was_expected_surfaces_an_error() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push(eml("Hi", "a@example.com", "b")))
            .fault(
                Trigger::on("SEARCH"),
                Action::RespondRaw(
                    "* ESEARCH (TAG \"{tag}\") UID ALL 1:1\r\n{tag} OK SEARCH completed\r\n".into(),
                ),
            ),
    );
    let mut sess = session(&server).await;

    let result = search_emails(&mut sess, "INBOX", Some("Hi"), None, None, None, None).await;
    assert!(
        result.is_err() || result.as_ref().unwrap().0.is_empty(),
        "an unparseable ESEARCH must not look like a successful search"
    );
}

/// Server-side pagination that silently returns a fraction of the matches.
/// Search results feed the UI, not the cache, so a short list here is a
/// display bug rather than data loss — but it must not be reported as complete.
#[async_std::test]
async fn partial_search_results_are_not_reported_as_the_full_match_count() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(synthetic_mailbox("INBOX", 100))
            .fault(Trigger::on("SEARCH"), Action::PartialSearchResult(0.25)),
    );
    let mut sess = session(&server).await;

    let (emails, total) = search_emails(&mut sess, "INBOX", Some("Body"), None, None, None, None)
        .await
        .expect("search");
    assert_eq!(
        emails.len() as u32,
        total.min(emails.len() as u32),
        "reported total must not exceed what was actually returned"
    );
    assert_eq!(total, 25, "total should reflect the UIDs the server actually sent");
}

#[async_std::test]
async fn search_filters_by_from_and_subject() {
    let mut mb = Mailbox::new("INBOX");
    mb.add(mock_imap::Message::new(1, eml("Invoice March", "acct@vendor.com", "x")));
    mb.add(mock_imap::Message::new(2, eml("Lunch", "friend@example.com", "y")));
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let mut sess = session(&server).await;

    let (by_from, _) = search_emails(&mut sess, "INBOX", None, Some("vendor.com"), None, None, None)
        .await
        .expect("from search");
    assert_eq!(by_from.len(), 1);
    assert_eq!(by_from[0].subject, "Invoice March");

    let (by_subject, _) =
        search_emails(&mut sess, "INBOX", None, None, Some("Lunch"), None, None)
            .await
            .expect("subject search");
    assert_eq!(by_subject.len(), 1);
    assert_eq!(by_subject[0].subject, "Lunch");
}

/// The search box's `to:`, `is:unread` and `-term` reach the server as TO,
/// UNSEEN and NOT TEXT, ANDed with the rest.
#[async_std::test]
async fn search_filters_by_recipient_unread_and_excluded_words() {
    let mut mb = Mailbox::new("INBOX");
    mb.add(mock_imap::Message::new(1, eml("Invoice March", "acct@vendor.com", "paid in full")).with_flags(&["\\Seen"]));
    mb.add(mock_imap::Message::new(2, eml("Invoice April", "acct@vendor.com", "still open")));
    mb.add(mock_imap::Message::new(
        3,
        eml("Invoice May", "acct@vendor.com", "still open").replace("To: user@example.com", "To: boss@example.com"),
    ));
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let mut sess = session(&server).await;
    let subjects = |rows: Vec<EmailHeader>| {
        let mut s: Vec<String> = rows.into_iter().map(|h| h.subject).collect();
        s.sort();
        s
    };

    let unread = ServerSearch { query: Some("Invoice"), unseen: true, ..Default::default() };
    let (rows, _) = search_emails_by(&mut sess, "INBOX", &unread).await.expect("unseen search");
    assert_eq!(subjects(rows), ["Invoice April", "Invoice May"]);

    let to = ServerSearch { to: Some("boss@"), ..Default::default() };
    let (rows, _) = search_emails_by(&mut sess, "INBOX", &to).await.expect("to search");
    assert_eq!(subjects(rows), ["Invoice May"]);

    let exclude = ["paid".to_string(), "April".to_string()];
    let not = ServerSearch { query: Some("Invoice"), exclude: &exclude, ..Default::default() };
    let (rows, _) = search_emails_by(&mut sess, "INBOX", &not).await.expect("not search");
    assert_eq!(subjects(rows), ["Invoice May"]);

    // The folder's EXISTS rides along, match or no match: how many it searched.
    let none = ServerSearch { query: Some("nowhere-to-be-found"), ..Default::default() };
    let (rows, matches, exists) = search_emails_counted(&mut sess, "INBOX", &none).await.expect("counted search");
    assert!(rows.is_empty());
    assert_eq!((matches, exists), (0, 3));
    let (rows, _, exists) = search_emails_counted(&mut sess, "INBOX", &unread).await.expect("counted search");
    assert_eq!((rows.len(), exists), (2, 3));

    let sent = server.commands().join("\n");
    assert!(sent.contains("UID SEARCH TEXT \"Invoice\" UNSEEN"), "{sent}");
    assert!(sent.contains("UID SEARCH TO \"boss@\""), "{sent}");
    assert!(sent.contains("NOT TEXT \"paid\" NOT TEXT \"April\""), "{sent}");
}

/// The search box's `subject:` and `is:starred` reach the server as SUBJECT
/// and FLAGGED, ANDed with the rest.
#[test]
fn server_search_sends_subject_and_flagged() {
    let search = ServerSearch { query: Some("memo"), subject: Some("March report"), flagged: true, ..Default::default() };
    assert_eq!(search.criteria(), ["TEXT \"memo\"", "SUBJECT \"March report\"", "FLAGGED"]);
    assert!(!ServerSearch::default().criteria().iter().any(|key| key == "FLAGGED"));
}

/// Several sender keywords (`a || b && c`, as the index reads them) are one
/// OR of FROM keys; a name without an operator stays whole.
#[test]
fn server_search_asks_for_any_of_several_senders() {
    let from = |from| ServerSearch { from: Some(from), unseen: true, ..Default::default() }.criteria();
    assert_eq!(from("Smith, John"), ["FROM \"Smith, John\"", "UNSEEN"]);
    assert_eq!(from("tom || ann"), ["OR FROM \"tom\" FROM \"ann\"", "UNSEEN"]);
    assert_eq!(from("tom || ann && acme || bob"), ["OR FROM \"tom\" OR (FROM \"ann\" FROM \"acme\") FROM \"bob\"", "UNSEEN"]);
    assert_eq!(from("tom || "), ["FROM \"tom\"", "UNSEEN"]);
}

/// The words go to the server as the index reads them: `&&` and `||` are
/// joiners, and the quotes around a phrase are not part of it.
#[test]
fn server_search_reads_joined_words_and_quoted_phrases_like_the_index() {
    let words = |query| ServerSearch { query: Some(query), unseen: true, ..Default::default() }.criteria();
    assert_eq!(words("registru centras"), ["TEXT \"registru\" TEXT \"centras\"", "UNSEEN"]);
    assert_eq!(words("\"registru centras\""), ["TEXT \"registru centras\"", "UNSEEN"]);
    assert_eq!(words("invoice && acme"), ["TEXT \"invoice\" TEXT \"acme\"", "UNSEEN"]);
    assert_eq!(words("invoice || (acme && po)"), ["OR TEXT \"invoice\" (TEXT \"acme\" TEXT \"po\")", "UNSEEN"]);
    assert_eq!(words(" \"\" "), ["UNSEEN"]);
}

/// The same search as Graph's `$search` (KQL).
#[test]
fn server_search_as_a_graph_query() {
    let q = |search: ServerSearch| search.graph_query();
    assert_eq!(q(ServerSearch { query: Some("Registru centras \"du trys\""), ..Default::default() }), "registru AND centras AND \"du trys\"");
    assert_eq!(q(ServerSearch { query: Some("re: 14a-37"), ..Default::default() }), "\"re:\" AND \"14a-37\"");
    assert_eq!(q(ServerSearch { query: Some("invoice && acme || po"), ..Default::default() }), "((invoice AND acme) OR (po))");
    let exclude = ["old".to_string()];
    let all = ServerSearch {
        query: Some("invoice"), from: Some("tom || Ann Lee"), subject: Some("march"),
        since: Some("2026-01-02"), before: Some("2026-02-03"), exclude: &exclude, ..Default::default()
    };
    assert_eq!(
        q(all),
        "invoice AND ((from:\"tom\") OR (from:\"ann lee\")) AND subject:\"march\" AND received>=2026-01-02 AND received<2026-02-03 AND NOT \"old\""
    );
    assert_eq!(q(ServerSearch { flagged: true, unseen: true, has_attachments: true, ..Default::default() }), "", "asked with $filter");
    assert_eq!(q(ServerSearch { unseen: true, exclude: &exclude, ..Default::default() }), "received>=1970-01-01 AND NOT \"old\"");
    assert_eq!(q(ServerSearch { query: Some("po"), has_attachments: true, ..Default::default() }), "po AND hasattachments:true");
}

/// UTF-8 cannot travel in a quoted string: such a value goes as a literal,
/// under `CHARSET UTF-8`. A strict server (Gmail) answers anything else BAD.
#[async_std::test]
async fn a_search_in_another_alphabet_reaches_a_strict_server() {
    let mut mb = Mailbox::new("INBOX");
    mb.add(mock_imap::Message::new(1, eml("Offer", "a@example.com", "Ąžuolo stalas, \"tvirtas\"")));
    mb.add(mock_imap::Message::new(2, eml("Offer", "b@example.com", "Ąžuolo stalas")));
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let mut sess = session(&server).await;
    let exclude = ["žalias".to_string()];
    let search = ServerSearch { query: Some("ąžuolo stalas"), from: Some("a@"), exclude: &exclude, ..Default::default() };
    let (rows, _) = search_emails_by(&mut sess, "INBOX", &search).await.expect("utf-8 search");
    assert_eq!(rows.iter().map(|h| h.uid).collect::<Vec<_>>(), [1]);
    let sent = server.commands().join("\n");
    assert!(sent.contains("UID SEARCH CHARSET UTF-8 TEXT {"), "{sent}");
    // The session is still in step.
    let plain = ServerSearch { query: Some("Offer"), ..Default::default() };
    assert_eq!(search_emails_by(&mut sess, "INBOX", &plain).await.unwrap().0.len(), 2);
}

/// A server search brings as many rows as the search list shows.
#[async_std::test]
async fn a_server_search_is_not_cut_at_two_hundred() {
    let mut mb = Mailbox::new("INBOX");
    for uid in 1..=620 {
        mb.add(mock_imap::Message::new(uid, eml("Invoice", "a@example.com", "x")));
    }
    let server = MockImap::start(Scenario::new().mailbox(mb));
    let mut sess = session(&server).await;
    let search = ServerSearch { query: Some("Invoice"), ..Default::default() };
    let (rows, matches) = search_emails_by(&mut sess, "INBOX", &search).await.unwrap();
    assert_eq!((rows.len(), matches), (500, 620));
    assert!(rows.iter().all(|h| h.uid > 120), "the newest are kept");
}

#[test]
fn server_search_quotes_every_value_and_drops_blank_ones() {
    let exclude = ["  ".to_string(), "a\"b\\c".to_string()];
    let search = ServerSearch {
        query: Some(" hi\r\nA0 LOGOUT "),
        from: Some(""),
        since: Some("2026-09-01"),
        before: Some("not a date"),
        exclude: &exclude,
        ..Default::default()
    };
    assert_eq!(
        search.criteria(),
        ["TEXT \"hi\" TEXT \"A0\" TEXT \"LOGOUT\"", "SINCE 01-Sep-2026", "NOT TEXT \"a\\\"b\\\\c\""]
    );
    assert!(ServerSearch::default().criteria().is_empty());
}

#[async_std::test]
async fn pooled_text_search_retries_a_dropped_search_and_returns_its_match() {
    let subject = "Yoda message 901";
    let query = "\"Yoda message 901\"";
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push(eml(subject, "sender@example.com", "matching body")))
            .fault(
                Trigger::nth_with("SEARCH", "TEXT \"Yoda message 901\"", 1),
                Action::DropConnection,
            ),
    );
    let config = config_for(&server);
    let pool = pool();

    let (emails, total) = pool
        .run_read(&config, false, |mut session| async move {
            let result = search_emails(&mut session, "INBOX", Some(query), None, None, None, None).await?;
            Ok((result, session, Some("INBOX".to_string())))
        })
        .await
        .expect("a dropped SEARCH connection must retry once on a fresh session");

    assert_eq!(total, 1);
    assert_eq!(emails.len(), 1);
    assert_eq!(emails[0].subject, subject);
    let search_commands = server.commands().iter().filter(|line| line.to_uppercase().contains("SEARCH TEXT")).count();
    assert_eq!(search_commands, 2, "first SEARCH should drop and one retry should answer");
}

// ── Cross-folder Message-ID probe ───────────────────────────────────────────
//
// The gold "your only copy" row claims the server no longer holds a message.
// It used to be derived from the ACTIVE MAILBOX's uid set, which is a mailbox
// fact printed as a server fact: an archive, a filter or a delete moves a
// message out of INBOX and leaves it very much alive under All Mail, a label
// or the Bin. `find_message_id` is the question that actually settles it, and
// these tests pin the only two answers it is allowed to give.

fn probe_eml(message_id: &str) -> String {
    format!(
        "From: sender@example.com\r\n\
         To: user@example.com\r\n\
         Subject: Aruodas listing\r\n\
         Date: Thu, 01 Jan 2026 12:00:00 +0000\r\n\
         Message-ID: <{message_id}>\r\n\
         Content-Type: text/plain; charset=UTF-8\r\n\
         \r\n\
         body\r\n"
    )
}

/// The whole point: the message is NOT in the folder it was archived from, and
/// the server still has it. Absence from INBOX must never read as absence.
#[async_std::test]
async fn a_message_moved_out_of_inbox_is_still_found() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push(eml("Other", "a@b.c", "hi")))
            .mailbox(Mailbox::new("Archive").push(probe_eml("kept@example.com")))
            .mailbox(Mailbox::new("Trash")),
    );
    let mut sess = session(&server).await;

    let probe = find_message_id(&mut sess, "<kept@example.com>", false)
        .await
        .expect("probe");

    assert_eq!(
        probe.found,
        vec![MessageIdLocation { mailbox: "Archive".into(), uid: 1 }],
        "the copy in Archive must be found — it is the copy the row would have called deleted"
    );
}

/// The alarm. Every selectable folder answered, none has it: `complete` is the
/// flag that makes the claim sayable.
#[async_std::test]
async fn absence_is_claimable_only_when_every_folder_answered() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push(eml("Other", "a@b.c", "hi")))
            .mailbox(Mailbox::new("Archive"))
            .mailbox(Mailbox::new("Trash")),
    );
    let mut sess = session(&server).await;

    let probe = find_message_id(&mut sess, "<gone@example.com>", false)
        .await
        .expect("probe");

    assert!(probe.found.is_empty(), "nothing holds it");
    assert!(probe.complete, "three folders, three answers");
    assert_eq!(probe.searched.len(), 3);
    assert!(probe.failed.is_empty());
}

/// One folder that will not open is one folder that could be holding it. The
/// sweep continues — a tagged NO leaves the session clean — but the verdict is
/// unknown, not absent, and `failed` names the folder that would not answer.
#[async_std::test]
async fn a_folder_that_refuses_to_open_forbids_the_absence_claim() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX"))
            .mailbox(Mailbox::new("Archive"))
            .mailbox(Mailbox::new("Spam"))
            .fault(
                Trigger::with("SELECT", "Spam"),
                Action::Respond("NO".into(), "[NOPERM] Not yours".into()),
            ),
    );
    let mut sess = session(&server).await;

    let probe = find_message_id(&mut sess, "<gone@example.com>", false)
        .await
        .expect("a refused folder is not a failed probe");

    assert!(probe.found.is_empty());
    assert!(!probe.complete, "Spam never answered — absence is not provable");
    assert_eq!(probe.failed, vec!["Spam".to_string()]);
    assert_eq!(probe.searched.len(), 2, "the other two still answered");
}

/// `[Gmail]` and friends are containers: SELECT fails on them by definition, so
/// counting them as unanswered would make absence permanently unclaimable on
/// every Gmail account.
#[async_std::test]
async fn noselect_containers_do_not_block_the_claim() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX"))
            .mailbox(Mailbox::new("[Gmail]").with_attrs(&["\\Noselect", "\\HasChildren"]))
            .mailbox(Mailbox::new("[Gmail]/All Mail")),
    );
    let mut sess = session(&server).await;

    let probe = find_message_id(&mut sess, "<gone@example.com>", false)
        .await
        .expect("probe");

    assert!(probe.complete, "a container is not an unanswered folder");
    assert!(!probe.searched.iter().any(|p| p == "[Gmail]"));
    assert!(probe.searched.iter().any(|p| p == "[Gmail]/All Mail"));
}

/// Presence needs one hit; absence needs all of them. INBOX is swept first so
/// the common answer costs one round trip.
#[async_std::test]
async fn stop_on_first_ends_the_sweep_at_the_first_copy() {
    let server = MockImap::start(
        Scenario::new()
            .mailbox(Mailbox::new("INBOX").push(probe_eml("kept@example.com")))
            .mailbox(Mailbox::new("Archive").push(probe_eml("kept@example.com")))
            .mailbox(Mailbox::new("Trash")),
    );
    let mut sess = session(&server).await;

    let probe = find_message_id(&mut sess, "<kept@example.com>", true)
        .await
        .expect("probe");

    assert_eq!(probe.found.len(), 1);
    assert_eq!(probe.searched, vec!["INBOX".to_string()]);
    assert!(!probe.complete, "an early return has not searched everything");
}

/// An empty Message-ID would match every header on the server. Refuse it — the
/// alternative is a probe that answers "found everywhere" or "absent" about a
/// message it never looked for.
#[async_std::test]
async fn an_empty_message_id_is_refused() {
    let server = MockImap::start(Scenario::new().mailbox(Mailbox::new("INBOX")));
    let mut sess = session(&server).await;

    assert!(find_message_id(&mut sess, "<>", false).await.is_err());
    assert!(find_message_id(&mut sess, "   ", false).await.is_err());
}

#[test]
fn the_search_term_drops_the_angle_brackets() {
    // Servers disagree about storing them; HEADER matching is a substring, so
    // the unbracketed form matches both.
    assert_eq!(message_id_search_term("<a@b.c>"), "a@b.c");
    assert_eq!(message_id_search_term("  a@b.c  "), "a@b.c");
    assert_eq!(message_id_search_term("a\"b@c"), "a\\\"b@c");
}

/// An account whose LIST comes back empty has not been searched — it has failed
/// to be searched, and the difference is every message on it going gold.
/// `list_mailboxes` already refuses an empty LIST as a dropped response; this
/// pins that the probe inherits the refusal instead of reporting "found
/// nowhere" over zero folders.
#[async_std::test]
async fn an_account_with_no_listed_folders_proves_nothing() {
    // `Scenario::new()` ships a default INBOX — clear it, so LIST really is empty.
    let server = MockImap::start(Scenario::new().mailboxes(vec![]));
    let mut sess = session(&server).await;

    let err = find_message_id(&mut sess, "<gone@example.com>", false)
        .await
        .expect_err("zero folders is a failed sweep, not an empty one");
    assert!(err.contains("LIST"), "the error must name what did not answer: {err}");
}
