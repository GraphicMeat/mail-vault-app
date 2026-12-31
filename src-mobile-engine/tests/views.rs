//! `mobile.views.*`: desktop's saved views on the phone, in its core `app.db`, run over the
//! phone's own search index with desktop's request building (core `view_eval`), so a view finds
//! on the phone what it finds on desktop among the mail the phone holds.

use mailvault_mobile_engine::{Engine, MemorySecrets, RpcError};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400_000;

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn idle(e: &Engine) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !e.search_idle() {
        assert!(Instant::now() < deadline, "the index never went idle");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// One message: `(account, folder, uid, subject, from, days ago, seen, flagged, attachments, message_id)`.
type Mail<'a> = (&'a str, &'a str, i64, &'a str, &'a str, i64, bool, bool, bool, &'a str);

/// A data dir holding `accounts` (`(id, kind)`, folders `(account, path, special_use)`) and
/// `mail`, indexed by the backfill.
fn seeded(accounts: &[(&str, &str)], folders: &[(&str, &str, Option<&str>)], mail: &[Mail]) -> (tempfile::TempDir, Engine) {
    seeded_then(accounts, folders, mail, |_| {})
}

/// [`seeded`], with `more` run on `mobile.db` after the mail is in and before the index is built.
fn seeded_then(accounts: &[(&str, &str)], folders: &[(&str, &str, Option<&str>)], mail: &[Mail], more: impl FnOnce(&Connection)) -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    {
        let c = Connection::open(tmp.path().join("mobile.db")).unwrap();
        for (id, kind) in accounts {
            c.execute(
                "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms, kind)
                 VALUES (?1, ?1 || '@example.test', 'U', 'imap.example.test', 993, 'ssl', 1, ?2)",
                (id, kind),
            )
            .unwrap();
        }
        for (account, path, special) in folders {
            c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES (?1, ?2, ?2, ?3)", (account, path, special)).unwrap();
        }
        for (account, folder, uid, subject, from, days, seen, flagged, att, mid) in mail {
            c.execute(
                "INSERT INTO messages
                 (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
                 VALUES (?1, ?2, ?3, ?4, 'S', ?5, ?6, '', ?7, ?8, ?9, ?10)",
                rusqlite::params![account, folder, uid, subject, from, now_ms() - days * DAY, seen, flagged, att, mid],
            )
            .unwrap();
        }
        more(&c);
    }
    let e = open(tmp.path());
    idle(&e);
    (tmp, e)
}

fn uids(v: &Value) -> Vec<(String, u64)> {
    v["rows"].as_array().unwrap().iter().map(|r| (r["accountId"].as_str().unwrap().to_string(), r["uid"].as_u64().unwrap())).collect()
}

fn eval(e: &Engine, params: Value) -> Value {
    e.rpc("mobile.views.evaluate", params).unwrap()
}

fn sample() -> (tempfile::TempDir, Engine) {
    seeded(
        &[("acc_a", "imap"), ("acc_b", "imap")],
        &[("acc_a", "INBOX", None), ("acc_a", "Trash", Some("\\Trash")), ("acc_b", "INBOX", None)],
        &[
            ("acc_a", "INBOX", 1, "invoice march", "billing@acme.test", 1, true, true, true, "<one@x>"),
            ("acc_a", "INBOX", 2, "hello there", "ann@friends.test", 2, false, false, false, "<two@x>"),
            ("acc_a", "Trash", 3, "invoice old", "billing@acme.test", 3, false, false, true, "<three@x>"),
            ("acc_b", "INBOX", 4, "invoice april", "billing@acme.test", 4, true, false, false, "<four@x>"),
            ("acc_b", "INBOX", 5, "from me", "acc_b@example.test", 5, true, false, false, "<five@x>"),
        ],
    )
}

#[test]
fn the_starters_are_there_once_and_the_list_round_trips() {
    let (_tmp, e) = sample();
    let views = e.rpc("mobile.views.list", json!({})).unwrap()["views"].clone();
    let ids: Vec<&str> = views.as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["builtin-needs-reply", "builtin-starred", "builtin-attachments"]);
    e.rpc("mobile.views.delete", json!({ "id": "builtin-starred" })).unwrap();
    let again = e.rpc("mobile.views.list", json!({})).unwrap()["views"].as_array().unwrap().len();
    assert_eq!(again, 2, "a deleted starter stays deleted");

    let saved = e.rpc("mobile.views.save", json!({ "view": { "id": "v1", "name": " Bills ", "icon": "tag", "position": 0, "builtin": null,
        "def": { "senders": ["acme.test"] } } })).unwrap();
    assert_eq!(saved["view"]["name"], "Bills");
    assert_eq!(saved["view"]["position"], 3, "a new view goes after the last one (position 2)");
    let r = e.rpc("mobile.views.reorder", json!({ "ids": ["v1", "builtin-needs-reply", "builtin-attachments"] })).unwrap();
    assert_eq!(r["views"][0]["id"], "v1");
    assert!(e.rpc("mobile.views.reorder", json!({ "ids": ["v1"] })).is_err(), "every view once");
    assert!(e.rpc("mobile.views.save", json!({ "view": { "id": "v2", "name": "  ", "icon": "tag", "position": 0, "builtin": null, "def": {} } })).is_err());
}

/// The list's threads in a view: your reply in Sent, a mail the view does not find, no Trash.
#[test]
fn a_views_conversations_reach_into_other_folders() {
    let (_tmp, e) = seeded_then(
        &[("a", "imap"), ("b", "imap")],
        &[("a", "INBOX", None), ("a", "Sent", Some("\\Sent")), ("a", "All", None), ("a", "Trash", Some("\\Trash")), ("b", "INBOX", None)],
        &[
            ("a", "INBOX", 1, "Audit", "vida@vmi.test", 5, true, false, false, "<ask@x>"),
            ("a", "Sent", 1, "Re: Audit", "a@example.test", 4, true, false, false, "<mine@x>"),
            ("a", "All", 8, "Re: Audit", "a@example.test", 4, true, false, false, "<mine@x>"),
            ("a", "All", 9, "Audit", "vida@vmi.test", 5, true, false, false, "<ask@x>"),
            ("a", "INBOX", 2, "Re: Audit", "else@other.test", 3, false, false, false, "<answer@x>"),
            ("a", "Trash", 3, "Re: Audit", "vida@vmi.test", 2, true, false, false, "<binned@x>"),
            ("a", "INBOX", 4, "Audit", "vida@vmi.test", 1, true, false, false, "<alone@x>"),
            ("b", "INBOX", 5, "Re: Audit", "vida@vmi.test", 1, true, false, false, "<theirs@x>"),
        ],
        |c| {
            for (id, refs) in [("<mine@x>", r#"["<ask@x>"]"#), ("<answer@x>", r#"["<ask@x>","<mine@x>"]"#), ("<binned@x>", r#"["<ask@x>"]"#), ("<theirs@x>", r#"["<ask@x>"]"#)] {
                c.execute("UPDATE messages SET thread_json = '{\"references\":' || ?2 || '}' WHERE message_id = ?1", (id, refs)).unwrap();
            }
        },
    );
    let mates = |messages: Value| {
        let r = e.rpc("mobile.views.conversations", json!({ "messages": messages })).unwrap();
        let mut at: Vec<(String, i64)> = r["rows"].as_array().unwrap().iter().map(|r| (r["folder"].as_str().unwrap().into(), r["uid"].as_i64().unwrap())).collect();
        at.sort();
        at
    };
    let at = |f: &str, u: i64| (f.to_string(), u);
    assert_eq!(mates(json!({ "a": { "INBOX": [1, 4] } })), [at("INBOX", 2), at("Sent", 1)]);
    assert_eq!(mates(json!({ "a": { "INBOX": [2] } })), [at("INBOX", 1), at("Sent", 1)]);
    assert_eq!(mates(json!({ "a": { "INBOX": [4] } })), []);
}

#[test]
fn without_premium_a_fourth_view_of_your_own_is_refused_but_an_edit_is_not() {
    let (_tmp, e) = sample();
    let new = |id: &str| json!({ "view": { "id": id, "name": id, "icon": "tag", "position": 0, "builtin": null, "def": {} } });
    // The three starters are seeded and do not count: three views of your own fit beside them.
    for id in ["v1", "v2", "v3"] {
        e.rpc("mobile.views.save", new(id)).unwrap_or_else(|err| panic!("{id}: {err:?}"));
    }
    match e.rpc("mobile.views.save", new("v4")) {
        Err(RpcError::Premium(code)) => assert_eq!(code, "PREMIUM_REQUIRED"),
        other => panic!("{other:?}"),
    }
    // An edit is never refused, a starter's or your own.
    e.rpc("mobile.views.save", json!({ "view": { "id": "builtin-starred", "name": "Pinned", "icon": "star", "position": 1, "builtin": "starred",
        "def": { "starred": true } } }))
        .unwrap();
    e.rpc("mobile.views.save", json!({ "view": { "id": "v1", "name": "Bills", "icon": "tag", "position": 3, "builtin": null, "def": {} } }))
        .unwrap();
    // Deleting a starter makes no room; deleting one of your own does.
    e.rpc("mobile.views.delete", json!({ "id": "builtin-attachments" })).unwrap();
    assert!(matches!(e.rpc("mobile.views.save", new("v4")), Err(RpcError::Premium(_))));
    e.rpc("mobile.views.delete", json!({ "id": "v2" })).unwrap();
    e.rpc("mobile.views.save", new("v4")).unwrap();
}

#[test]
fn a_view_finds_what_desktop_would_among_the_phones_mail() {
    let (_tmp, e) = sample();
    // A starter by id: starred.
    assert_eq!(uids(&eval(&e, json!({ "viewId": "builtin-starred" }))), vec![("acc_a".into(), 1)]);
    // Words, every account, newest first.
    let r = eval(&e, json!({ "def": { "query": "invoice" } }));
    assert_eq!(uids(&r), vec![("acc_a".into(), 1), ("acc_a".into(), 3), ("acc_b".into(), 4)]);
    assert_eq!(r["total"], 3);
    assert_eq!(r["available"], true);
    assert_eq!(r["rows"][0]["folder"], "INBOX");
    assert_eq!(r["rows"][0]["subject"], "invoice march");
    // Not the bin, by its special use; one account only.
    let r = eval(&e, json!({ "def": { "query": "invoice", "excludeSpecial": ["\\Trash"], "accounts": ["acc_a"] } }));
    assert_eq!(uids(&r), vec![("acc_a".into(), 1)]);
    // Unread, attachments, a sender and a sender kept out.
    assert_eq!(uids(&eval(&e, json!({ "def": { "unread": true, "hasAttachments": true } }))), vec![("acc_a".into(), 3)]);
    assert_eq!(uids(&eval(&e, json!({ "def": { "senders": ["friends.test"] } }))), vec![("acc_a".into(), 2)]);
    let r = eval(&e, json!({ "def": { "query": "invoice", "excludeSenders": ["billing@acme.test"] } }));
    assert!(uids(&r).is_empty());
    // Not from me: the account's own address.
    let mine = eval(&e, json!({ "def": { "accounts": ["acc_b"], "notFromMe": true } }));
    assert_eq!(uids(&mine), vec![("acc_b".into(), 4)]);
    // A message kept out by its key.
    assert_eq!(uids(&eval(&e, json!({ "def": { "query": "invoice", "excludeMessages": ["one@x", "three@x"] } }))), vec![("acc_b".into(), 4)]);
    assert!(e.rpc("mobile.views.evaluate", json!({ "viewId": "nope" })).is_err());
}

#[test]
fn a_view_pages_across_accounts_without_losing_or_repeating_a_row() {
    let mut mail: Vec<(String, i64, i64)> = Vec::new();
    for uid in 1..=70 {
        mail.push(("acc_a".into(), uid, uid * 2));
        mail.push(("acc_b".into(), uid + 1000, uid * 2 + 1));
    }
    let rows: Vec<Mail> = mail
        .iter()
        .map(|(a, uid, days)| (a.as_str(), "INBOX", *uid, "paging word", if a == "acc_a" { "a@x.test" } else { "b@x.test" }, *days, false, false, false, ""))
        .collect();
    let (_tmp, e) = seeded(&[("acc_a", "imap"), ("acc_b", "imap")], &[("acc_a", "INBOX", None), ("acc_b", "INBOX", None)], &rows);
    // `toMe` makes each account's request its own: two requests, merged by date.
    let def = json!({ "query": "paging", "toMe": false, "notFromMe": true });
    let mut seen: Vec<(String, u64)> = Vec::new();
    let mut cursor = Value::Null;
    loop {
        let r = eval(&e, json!({ "def": def, "cursor": cursor }));
        assert_eq!(r["total"], 140);
        seen.extend(uids(&r));
        cursor = r["cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(seen.len(), 140);
    let mut sorted = seen.clone();
    sorted.dedup();
    assert_eq!(sorted.len(), 140, "no row twice");
    // Newest first throughout: acc_a's uid 1 (2 days), then acc_b's 1001 (3 days), ...
    assert_eq!(seen[0], ("acc_a".into(), 1));
    assert_eq!(seen[1], ("acc_b".into(), 1001));
    assert_eq!(seen[139], ("acc_b".into(), 1070));
}

#[test]
fn tag_and_field_conditions_narrow_to_the_messages_carrying_them() {
    let (_tmp, e) = seeded(
        &[("acc_a", "imap"), ("acc_g", "graph")],
        &[("acc_a", "INBOX", None), ("acc_g", "Inbox", None)],
        &[
            ("acc_a", "INBOX", 1, "one", "s@x.test", 1, false, false, false, "<one@x>"),
            ("acc_a", "INBOX", 2, "two", "s@x.test", 2, false, false, false, "<two@x>"),
            ("acc_g", "Inbox", 9, "no id", "s@x.test", 3, false, false, false, ""),
        ],
    );
    {
        let c = Connection::open(_tmp.path().join("mobile.db")).unwrap();
        c.execute("INSERT INTO remote_ids (account_id, folder, uid, remote_id) VALUES ('acc_g', 'Inbox', 9, 'AAMk9')", []).unwrap();
    }
    let item = |a: &str, f: &str, uid: u32| json!({ "accountId": a, "folder": f, "uid": uid });
    let tag = e.rpc("mobile.tags.create", json!({ "name": "Work" })).unwrap()["tag"]["id"].as_str().unwrap().to_string();
    e.rpc("mobile.tags.assign", json!({ "tagId": tag, "items": [item("acc_a", "INBOX", 1), item("acc_g", "Inbox", 9)] })).unwrap();
    // The Graph message has no Message-ID: the phone keys it `r:AAMk9`, the index `u:Inbox:9`.
    let r = eval(&e, json!({ "def": { "tags": [tag] } }));
    assert_eq!(uids(&r), vec![("acc_a".into(), 1), ("acc_g".into(), 9)]);
    assert!(uids(&eval(&e, json!({ "def": { "tags": ["nobody"] } }))).is_empty(), "a tag nobody used finds nothing");

    e.rpc("mobile.fields.save", json!({ "field": { "id": "p", "scope": "*", "name": "Priority", "kind": "select",
        "options": [{ "id": "hi", "label": "High" }] } }))
        .unwrap();
    e.rpc("mobile.fields.set", json!({ "item": item("acc_g", "Inbox", 9), "fieldId": "p", "value": "hi" })).unwrap();
    e.rpc("mobile.fields.set", json!({ "item": item("acc_a", "INBOX", 2), "fieldId": "p", "value": "hi" })).unwrap();
    let both = eval(&e, json!({ "def": { "tags": [tag], "fields": [{ "fieldId": "p", "op": "is", "value": "hi" }] } }));
    assert_eq!(uids(&both), vec![("acc_g".into(), 9)], "a tag and a field narrow together");
    // Kept out by its phone key.
    let r = eval(&e, json!({ "def": { "tags": [tag], "excludeMessages": ["r:AAMk9"] } }));
    assert_eq!(uids(&r), vec![("acc_a".into(), 1)]);

    let counts = e.rpc("mobile.views.counts", json!({})).unwrap()["counts"].clone();
    assert_eq!(counts["builtin-attachments"], 0);
    assert_eq!(counts["builtin-starred"], 0);
}

/// The server's answered flag narrows a view as on desktop: "Needs reply" (unanswered, to me, not
/// from me, the last 30 days, not the bin) leaves out the message already answered, and
/// `answered: true` finds only that one.
#[test]
fn an_answered_condition_narrows_to_the_answered_flag() {
    let (_tmp, e) = seeded_then(
        &[("acc_a", "imap")],
        &[("acc_a", "INBOX", None)],
        &[
            ("acc_a", "INBOX", 1, "replied to", "ann@friends.test", 1, true, false, false, "<one@x>"),
            ("acc_a", "INBOX", 2, "waiting", "bob@friends.test", 2, true, false, false, "<two@x>"),
        ],
        |c| {
            c.execute_batch(
                "UPDATE messages SET to_json = '[{\"name\":\"\",\"address\":\"acc_a@example.test\"}]';
                 UPDATE messages SET answered = 1 WHERE uid = 1;",
            )
            .unwrap();
        },
    );
    assert_eq!(uids(&eval(&e, json!({ "viewId": "builtin-needs-reply" }))), vec![("acc_a".into(), 2)]);
    assert_eq!(uids(&eval(&e, json!({ "def": { "answered": false } }))), vec![("acc_a".into(), 2)]);
    assert_eq!(uids(&eval(&e, json!({ "def": { "answered": true } }))), vec![("acc_a".into(), 1)]);
    let counts = e.rpc("mobile.views.counts", json!({})).unwrap();
    assert_eq!(counts["counts"]["builtin-needs-reply"], 1);
    assert_eq!(counts["unread"]["builtin-needs-reply"], 0, "both messages are read");
}

/// The editor's typeahead reads the phone's index: senders by address with their counts, and the
/// words of subjects, each over the accounts named (none: every account).
#[test]
fn the_editor_suggests_senders_and_words_from_the_phones_index() {
    let (_tmp, e) = sample();
    let senders = e.rpc("mobile.views.suggestSenders", json!({ "prefix": "bill" })).unwrap()["senders"].clone();
    assert_eq!(senders[0]["address"], "billing@acme.test");
    assert_eq!(senders[0]["count"], 3);
    let only_b = e.rpc("mobile.views.suggestSenders", json!({ "prefix": "bill", "accounts": ["acc_b"] })).unwrap()["senders"].clone();
    assert_eq!(only_b[0]["count"], 1);
    let terms = e.rpc("mobile.views.suggestTerms", json!({ "prefix": "inv", "offset": 0, "limit": 20 })).unwrap()["terms"].clone();
    assert_eq!(terms[0]["term"], "invoice");
    assert_eq!(terms[0]["count"], 3);
    assert!(e.rpc("mobile.views.suggestTerms", json!({ "prefix": "i" })).unwrap()["terms"].as_array().unwrap().is_empty(), "two letters first");
}

/// Desktop's "Hide view mail": the picked views' messages leave the folder lists (flat and
/// threaded) until the hide is turned off.
#[test]
fn hide_view_mail_leaves_the_picked_views_messages_out_of_the_folder_list() {
    let (_tmp, e) = seeded(
        &[("a", "imap")],
        &[("a", "INBOX", None)],
        &[
            ("a", "INBOX", 1, "Starred one", "x@example.test", 1, true, true, false, "<1@x>"),
            ("a", "INBOX", 2, "Plain", "y@example.test", 2, true, false, false, "<2@x>"),
            ("a", "INBOX", 3, "Starred two", "z@example.test", 3, false, true, false, "<3@x>"),
        ],
    );
    let page = |threads: bool| e.rpc("mobile.messages.page", json!({ "accountId": "a", "folder": "INBOX", "limit": 50, "threads": threads })).unwrap();
    let listed = |v: &Value| v["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect::<Vec<_>>();
    assert_eq!(listed(&page(false)), [1, 2, 3]);

    let set = e.rpc("mobile.views.setHidden", json!({ "viewIds": ["builtin-starred"] })).unwrap();
    assert_eq!(set["available"], true, "{set}");
    assert_eq!(set["members"]["a"]["INBOX"]["uids"], json!([1, 3]), "{set}");
    assert_eq!(set["members"]["a"]["INBOX"]["unread"], 1, "{set}");
    let flat = page(false);
    assert_eq!((listed(&flat), flat["total"].as_i64()), (vec![2], Some(1)));
    assert_eq!(listed(&page(true)), [2], "threaded too");

    // A page cut short by hidden rows still pages on to the rest.
    let first = e.rpc("mobile.messages.page", json!({ "accountId": "a", "folder": "INBOX", "limit": 1 })).unwrap();
    assert_eq!(listed(&first), [2]);
    assert!(first["nextCursor"].is_null(), "nothing unhidden after it: {first}");

    e.rpc("mobile.views.setHidden", json!({ "viewIds": null })).unwrap();
    assert_eq!(listed(&page(false)), [1, 2, 3], "off: everything again");
}

/// The account and folder picks of the hide page: a folder's own pick replaces its account's, which
/// replaces the one for everything.
#[test]
fn hide_view_mail_follows_an_accounts_and_a_folders_own_pick() {
    let (_tmp, e) = seeded(
        &[("a", "imap"), ("b", "imap")],
        &[("a", "INBOX", None), ("a", "Work", None), ("b", "INBOX", None)],
        &[
            ("a", "INBOX", 1, "Starred", "x@example.test", 1, true, true, false, "<1@x>"),
            ("a", "Work", 2, "Starred work", "x@example.test", 2, true, true, false, "<2@x>"),
            ("b", "INBOX", 3, "Starred b", "x@example.test", 3, true, true, false, "<3@x>"),
        ],
    );
    let held = |params: Value| {
        let r = e.rpc("mobile.views.setHidden", params).unwrap();
        let members = r["members"].as_object().unwrap().clone();
        members.iter().flat_map(|(a, f)| f.as_object().unwrap().keys().map(move |f| format!("{a}/{f}"))).collect::<Vec<_>>()
    };
    let star = "builtin-starred";
    assert_eq!(held(json!({ "viewIds": [star], "viewIdsByAccount": { "a": [] } })), ["b/INBOX"]);
    assert_eq!(held(json!({ "viewIds": [], "viewIdsByAccount": { "a": [star] } })), ["a/INBOX", "a/Work"]);
    assert_eq!(held(json!({ "viewIds": [], "viewIdsByMailbox": { "a": { "Work": [star] } } })), ["a/Work"]);
    assert_eq!(
        held(json!({ "viewIds": [star], "viewIdsByAccount": { "b": [] }, "viewIdsByMailbox": { "a": { "INBOX": [] } } })),
        ["a/Work"]
    );
}

/// Hide view mail reaches All Inboxes too: every account's inbox leaves the picked views' mail
/// out, flat and threaded, with the total counting what is left.
#[test]
fn hide_view_mail_leaves_view_mail_out_of_all_inboxes() {
    let (_tmp, e) = seeded(
        &[("a", "imap"), ("b", "imap")],
        &[("a", "INBOX", None), ("b", "INBOX", None)],
        &[
            ("a", "INBOX", 1, "Starred", "x@example.test", 1, true, true, false, "<1@x>"),
            ("a", "INBOX", 2, "Plain", "y@example.test", 2, true, false, false, "<2@x>"),
            ("b", "INBOX", 3, "Starred b", "z@example.test", 3, false, true, false, "<3@x>"),
            ("b", "INBOX", 4, "Plain b", "w@example.test", 4, false, false, false, "<4@x>"),
        ],
    );
    let page = |threads: bool| e.rpc("mobile.messages.page", json!({ "scope": "allInboxes", "limit": 50, "threads": threads })).unwrap();
    assert_eq!(uids(&page(false)).len(), 4);
    e.rpc("mobile.views.setHidden", json!({ "viewIds": ["builtin-starred"] })).unwrap();
    let flat = page(false);
    assert_eq!((uids(&flat), flat["total"].as_i64()), (vec![("a".to_string(), 2), ("b".to_string(), 4)], Some(2)));
    let threaded = page(true);
    assert_eq!((uids(&threaded), threaded["total"].as_i64()), (vec![("a".to_string(), 2), ("b".to_string(), 4)], Some(2)), "threaded too");
    // A page cut short by hidden rows still pages on to the rest.
    let first = e.rpc("mobile.messages.page", json!({ "scope": "allInboxes", "limit": 1 })).unwrap();
    assert_eq!(uids(&first), vec![("a".to_string(), 2)]);
    e.rpc("mobile.views.setHidden", json!({ "viewIds": null })).unwrap();
    assert_eq!(uids(&page(false)).len(), 4, "off: everything again");
}

// ── Desktop's view sidebar, hide picker and builder (`views.folders`, `.picker_members`, `.senders`) ──

#[test]
fn saved_search_filters_survive_storage_and_cannot_be_widened_by_folder_selection() {
    let (_tmp, e) = sample();
    e.rpc("mobile.views.save", json!({
        "view": { "id": "search", "name": "March", "icon": "tag", "position": 0, "builtin": null,
            "def": { "subject": "invoice", "excludeTerms": ["april"], "mailboxes": ["INBOX"] }
        }
    })).unwrap();
    let saved = eval(&e, json!({ "viewId": "search" }));
    assert_eq!(uids(&saved), vec![("acc_a".into(), 1)]);
    let outside = eval(&e, json!({ "viewId": "search", "folder": { "acc_a": "Trash" } }));
    assert!(uids(&outside).is_empty());
}

#[test]
fn a_views_folders_group_by_role_and_one_of_them_narrows_the_view() {
    let (_tmp, e) = sample();
    let got = e.rpc("mobile.views.folders", json!({ "def": { "query": "invoice" }, "unread": true })).unwrap();
    assert_eq!(
        got,
        json!({ "available": true, "folders": [
            { "key": "inbox", "role": "inbox", "name": "INBOX", "count": 2, "unread": 0, "targets": { "acc_a": "INBOX", "acc_b": "INBOX" } },
            { "key": "trash", "role": "trash", "name": "Trash", "count": 1, "unread": 1, "targets": { "acc_a": "Trash" } },
        ] })
    );
    let plain = e.rpc("mobile.views.folders", json!({ "viewId": "builtin-starred" })).unwrap();
    assert_eq!(plain["folders"], json!([{ "key": "inbox", "role": "inbox", "name": "INBOX", "count": 1, "targets": { "acc_a": "INBOX" } }]));
    // The sidebar row's targets narrow the view to that folder on each account.
    assert_eq!(uids(&eval(&e, json!({ "def": { "query": "invoice" }, "folder": { "acc_a": "Trash" } }))), vec![("acc_a".into(), 3)]);
    assert_eq!(uids(&eval(&e, json!({ "def": { "query": "invoice" }, "folder": { "acc_a": "INBOX", "acc_b": "INBOX" } }))), vec![("acc_a".into(), 1), ("acc_b".into(), 4)]);
}

#[test]
fn a_views_senders_leave_its_own_sender_rules_off_and_mark_your_own() {
    let (_tmp, e) = sample();
    let got = e.rpc("mobile.views.senders", json!({ "def": { "query": "invoice", "excludeSenders": ["billing@acme.test"] }, "limit": 10 })).unwrap();
    assert_eq!(got["available"], true);
    let senders = got["senders"].as_array().unwrap();
    assert_eq!(senders.len(), 1, "{got}");
    assert_eq!((senders[0]["address"].clone(), senders[0]["count"].clone(), senders[0]["own"].clone()), (json!("billing@acme.test"), json!(3), json!(false)));
    let mine = e.rpc("mobile.views.senders", json!({ "def": { "accounts": ["acc_b"] }, "limit": 10 })).unwrap();
    let own: Vec<(String, bool)> = mine["senders"].as_array().unwrap().iter().map(|s| (s["address"].as_str().unwrap().to_string(), s["own"].as_bool().unwrap())).collect();
    assert!(own.contains(&("acc_b@example.test".to_string(), true)), "{mine}");
    assert!(own.contains(&("billing@acme.test".to_string(), false)), "{mine}");
}

#[test]
fn the_hide_pickers_numbers_are_each_views_own_listed_mail() {
    let (_tmp, e) = sample();
    let got = e.rpc("mobile.views.pickerMembers", json!({})).unwrap();
    assert_eq!(got["available"], true);
    assert_eq!(got["members"]["builtin-starred"], json!({ "acc_a": { "INBOX": [1] } }));
    assert_eq!(got["members"]["builtin-attachments"], json!({ "acc_a": { "INBOX": [1], "Trash": [3] } }));
}

/// A tapped notification asks which views hold its message, in the sidebar's order.
#[test]
fn a_message_names_the_views_that_hold_it() {
    let (_tmp, e) = sample();
    e.rpc("mobile.views.save", json!({ "view": { "id": "bills", "name": "Bills", "icon": "tag", "position": 0, "builtin": null,
        "def": { "senders": ["acme.test"], "accounts": ["acc_a"] } } })).unwrap();
    let holding = |account: &str, folder: &str, uid: u32| e.rpc("mobile.views.holding", json!({ "accountId": account, "folder": folder, "uid": uid })).unwrap();
    let first = holding("acc_a", "INBOX", 1);
    assert_eq!(first["available"], true, "{first}");
    assert_eq!(first["messageId"], "<one@x>");
    assert_eq!(first["viewIds"], json!(["builtin-starred", "builtin-attachments", "bills"]));
    let order = e.rpc("mobile.views.reorder", json!({ "ids": ["bills", "builtin-needs-reply", "builtin-attachments", "builtin-starred"] })).unwrap();
    assert_eq!(order["views"][0]["id"], "bills");
    assert_eq!(holding("acc_a", "INBOX", 1)["viewIds"], json!(["bills", "builtin-attachments", "builtin-starred"]));
    assert_eq!(holding("acc_b", "INBOX", 4)["viewIds"], json!([]), "the view is acc_a's alone");
    let gone = holding("acc_a", "INBOX", 99);
    assert_eq!((&gone["available"], &gone["reason"], &gone["viewIds"]), (&json!(false), &json!("notIndexed"), &json!([])), "{gone}");
}

#[test]
fn the_search_bars_typeahead_offers_senders_then_words() {
    let (_tmp, e) = sample();
    let senders = e.rpc("mobile.search.suggest", json!({ "prefix": "bill", "accounts": [], "limit": 10 })).unwrap();
    assert_eq!(senders[0]["kind"], "sender", "{senders}");
    assert_eq!(senders[0]["address"], "billing@acme.test");
    let words = e.rpc("mobile.search.suggest", json!({ "prefix": "invo", "accounts": ["acc_b"], "mailboxes": ["INBOX"], "limit": 10 })).unwrap();
    assert!(words.as_array().unwrap().iter().any(|s| s["kind"] == "term" && s["term"] == "invoice"), "{words}");
    assert_eq!(e.rpc("mobile.search.suggest", json!({ "prefix": " ", "accounts": [] })).unwrap(), json!([]));
}

/// The list's Unread filter over an open view: the view's own query narrowed to unread, so it finds
/// as many as the view's unread badge says, in every folder of every account.
#[test]
fn the_unread_filter_finds_what_the_badge_counts() {
    let (_tmp, e) = sample();
    e.rpc("mobile.views.save", json!({ "view": { "id": "v", "name": "V", "icon": "tag", "position": 9, "builtin": null,
        "def": { "query": "invoice", "excludeMessages": ["one@x"] } } }))
        .unwrap();
    let r = eval(&e, json!({ "viewId": "v", "onlyUnread": true }));
    let badge = e.rpc("mobile.views.counts", json!({})).unwrap()["unread"]["v"].as_u64().unwrap();
    assert!(badge > 0);
    assert_eq!(r["total"], badge);
    assert_eq!(uids(&r).len() as u64, badge);
    assert!(eval(&e, json!({ "viewId": "v" }))["total"].as_u64().unwrap() > badge, "a read one the filter left out");
}

/// A message deleted on the phone is off its list before the server answers; the index holds it
/// until then, and no view counts or shows it.
#[test]
fn a_message_deleted_here_leaves_the_view_and_its_badge_at_once() {
    let (_tmp, e) = sample();
    e.rpc("mobile.views.save", json!({ "view": { "id": "v", "name": "V", "icon": "tag", "position": 9, "builtin": null, "def": {} } })).unwrap();
    let before = eval(&e, json!({ "viewId": "v", "onlyUnread": true }));
    // No server to reach: the delete stays queued.
    e.rpc("mobile.actions.apply", json!({ "accountId": "acc_a", "folder": "INBOX", "uids": [2], "kind": "delete" })).unwrap();
    let after = eval(&e, json!({ "viewId": "v", "onlyUnread": true }));
    let badge = e.rpc("mobile.views.counts", json!({})).unwrap()["unread"]["v"].clone();
    assert_eq!(json!(uids(&after).len()), badge, "{after}");
    assert_eq!(after["total"], badge);
    assert_eq!(uids(&after).len() + 1, uids(&before).len());
}

/// A message in two folders is one row of the list, so the badge, the total and the Unread filter
/// count it once, by the copy the list shows (the Inbox's); each folder counts its own copy.
#[test]
fn a_message_in_two_folders_counts_once() {
    let (_tmp, e) = seeded(
        &[("acc_a", "imap")],
        &[("acc_a", "INBOX", None), ("acc_a", "Projects", None)],
        &[
            ("acc_a", "INBOX", 1, "one", "ann@friends.test", 2, true, false, false, "<one@x>"),
            ("acc_a", "Projects", 11, "one", "ann@friends.test", 1, false, false, false, "<one@x>"),
            ("acc_a", "INBOX", 2, "two", "ann@friends.test", 2, false, false, false, "<two@x>"),
            ("acc_a", "Projects", 12, "two", "ann@friends.test", 1, true, false, false, "<two@x>"),
            ("acc_a", "Projects", 13, "none", "ann@friends.test", 3, false, false, false, ""),
            ("acc_a", "Projects", 14, "none", "ann@friends.test", 3, false, false, false, ""),
        ],
    );
    e.rpc("mobile.views.save", json!({ "view": { "id": "v", "name": "V", "icon": "tag", "position": 9, "builtin": null, "def": {} } })).unwrap();
    let found = |params: Value| {
        let r = eval(&e, params);
        let mut u: Vec<u64> = uids(&r).into_iter().map(|(_, u)| u).collect();
        u.sort();
        assert_eq!(r["total"], u.len(), "{r}");
        u
    };
    assert_eq!(found(json!({ "viewId": "v" })), vec![1, 2, 13, 14]);
    assert_eq!(found(json!({ "viewId": "v", "onlyUnread": true })), vec![2, 13, 14]);
    assert_eq!(found(json!({ "viewId": "v", "folder": { "acc_a": "Projects" } })), vec![11, 12, 13, 14]);
    let counts = e.rpc("mobile.views.counts", json!({})).unwrap();
    assert_eq!((&counts["counts"]["v"], &counts["unread"]["v"]), (&json!(4), &json!(3)), "{counts}");
}

/// Gmail takes a deleted message out of every label at once: no copy steps in for it. A copy is
/// what Gmail gave the same id: a message with the same headers and another id, or none read yet,
/// stays listed (its sender could have written them). A moved one stays in the mailbox, and on
/// another server a copy is a message of its own.
#[test]
fn no_label_copy_steps_in_for_a_deleted_gmail_message() {
    let (own, other) = (Some("77"), Some("78"));
    for (one, copy, kind, listed) in [(own, own, "delete", vec![]), (own, other, "delete", vec![11]), (own, None, "delete", vec![11]), (own, own, "move", vec![11]), (None, None, "delete", vec![11])] {
        let (_tmp, e) = seeded_then(
            &[("acc_a", "imap")],
            &[("acc_a", "INBOX", None), ("acc_a", "All Mail", None), ("acc_a", "Work", None)],
            &[
                ("acc_a", "INBOX", 1, "one", "ann@friends.test", 2, true, false, false, "<one@x>"),
                ("acc_a", "All Mail", 11, "one", "ann@friends.test", 2, false, false, false, "<one@x>"),
            ],
            |c| {
                c.execute("UPDATE messages SET date_ms = ?1, gm_msgid = CASE folder WHEN 'INBOX' THEN ?2 ELSE ?3 END", (now_ms() - DAY, one, copy)).unwrap();
            },
        );
        // No server to reach: the action stays queued.
        let mut action = json!({ "accountId": "acc_a", "folder": "INBOX", "uids": [1], "kind": kind });
        if kind == "move" {
            action["target"] = json!("Work");
        }
        e.rpc("mobile.actions.apply", action).unwrap();
        let r = eval(&e, json!({ "def": {} }));
        assert_eq!(uids(&r).into_iter().map(|(_, u)| u).collect::<Vec<_>>(), listed, "{kind} {one:?} {copy:?}: {r}");
        assert_eq!(r["total"], listed.len());
    }
}

/// A mail the phone holds from beyond the synced window (found by a search, or aged out) counts off
/// its folder at once when it is read, like any other.
#[test]
fn an_unread_mail_older_than_the_window_counts_off_its_folder_when_read() {
    let (_tmp, e) = seeded_then(
        &[("acc_a", "imap")],
        &[("acc_a", "INBOX", None)],
        &[
            ("acc_a", "INBOX", 1, "new", "ann@friends.test", 1, false, false, false, "<one@x>"),
            ("acc_a", "INBOX", 2, "found by search", "ann@friends.test", 400, false, false, false, "<two@x>"),
            ("acc_a", "INBOX", 3, "aged out", "ann@friends.test", 100, false, false, false, "<three@x>"),
        ],
        |c| {
            c.execute("UPDATE folders SET unseen = 9, total = 9, full_from_ms = ?1", [now_ms() - 90 * DAY]).unwrap();
            c.execute("UPDATE messages SET out_of_window_ms = ?1 WHERE uid = 2", [now_ms()]).unwrap();
        },
    );
    let unread = || e.rpc("mobile.folders.list", json!({ "accountId": "acc_a" })).unwrap()["folders"][0]["unseen"].clone();
    assert_eq!(unread(), 9);
    for (uid, want) in [(1, 8), (2, 7), (3, 6)] {
        // No server to reach: the read mark stays queued.
        e.rpc("mobile.actions.apply", json!({ "accountId": "acc_a", "folder": "INBOX", "uids": [uid], "kind": "seen" })).unwrap();
        assert_eq!(unread(), want, "uid {uid}");
    }
}

/// Mail read or gone since the page before never makes the next page skip a message.
#[test]
fn the_next_page_starts_after_the_last_row_whatever_left_the_view() {
    let ids: Vec<String> = (1..=120).map(|uid| format!("<{uid}@x>")).collect();
    let mail: Vec<Mail> = (1..=120).map(|uid| ("acc_a", "INBOX", uid, "bulk", "ann@x.test", 121 - uid, false, false, false, ids[uid as usize - 1].as_str())).collect();
    let (_tmp, e) = seeded(&[("acc_a", "imap")], &[("acc_a", "INBOX", None)], &mail);
    let of = |v: &Value| uids(v).into_iter().map(|(_, uid)| uid).collect::<Vec<_>>();
    let first = eval(&e, json!({ "def": {}, "onlyUnread": true }));
    assert_eq!(of(&first), (71..=120).rev().collect::<Vec<u64>>());
    e.rpc("mobile.actions.apply", json!({ "accountId": "acc_a", "folder": "INBOX", "uids": [118, 119, 120], "kind": "seen" })).unwrap();
    e.rpc("mobile.actions.apply", json!({ "accountId": "acc_a", "folder": "INBOX", "uids": [117], "kind": "delete" })).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while eval(&e, json!({ "def": {}, "onlyUnread": true }))["total"] != 116 {
        assert!(Instant::now() < deadline, "the changes never reached the view");
        std::thread::sleep(Duration::from_millis(20));
    }
    let second = eval(&e, json!({ "def": {}, "onlyUnread": true, "cursor": first["cursor"] }));
    assert_eq!((of(&second), &second["total"]), ((21..=70).rev().collect::<Vec<u64>>(), &json!(116)));
    let third = eval(&e, json!({ "def": {}, "onlyUnread": true, "cursor": second["cursor"] }));
    assert_eq!((of(&third), &third["cursor"]), ((1..=20).rev().collect::<Vec<u64>>(), &Value::Null));
}

/// A delete waiting for its Undo to end is not done yet, and the list hides it: neither the rows nor
/// the total count it, wherever in the view it sits, and no copy in another folder steps in for it.
#[test]
fn messages_waiting_for_their_undo_are_in_no_page_and_no_total() {
    let ids: Vec<String> = (1..=120).map(|uid| format!("<{uid}@x>")).collect();
    let mut mail: Vec<Mail> = (1..=120).map(|uid| ("acc_a", "INBOX", uid, "bulk", "ann@x.test", 121 - uid, true, false, false, ids[uid as usize - 1].as_str())).collect();
    mail.push(("acc_a", "Work", 900, "bulk", "ann@x.test", 1, true, false, false, "<120@x>"));
    let (_tmp, e) = seeded(&[("acc_a", "imap")], &[("acc_a", "INBOX", None), ("acc_a", "Work", None)], &mail);
    assert_eq!(eval(&e, json!({ "def": {} }))["total"], 120);
    // One on the first page, one on the last, and one no view of this account holds.
    let waiting = json!({ "acc_a": { "INBOX": [120, 3] }, "acc_b": { "INBOX": [5] } });
    let (mut found, mut cursor) = (Vec::new(), Value::Null);
    loop {
        let page = eval(&e, json!({ "def": {}, "waiting": waiting, "cursor": cursor }));
        assert_eq!(page["total"], 118);
        found.extend(uids(&page).into_iter().map(|(_, uid)| uid));
        cursor = page["cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(found, (1..=119).rev().filter(|uid| *uid != 3).collect::<Vec<u64>>());
}
