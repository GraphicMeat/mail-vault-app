//! `mobile.notes.*`: desktop's Notes to Self board on the phone.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn seeded() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    let mut c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    let tx = c.transaction().unwrap();
    tx.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'Me.Self@gmail.com', 'Me', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    for f in ["INBOX", "Sent"] {
        tx.execute("INSERT INTO folders (account_id, path, name) VALUES ('a1', ?1, ?1)", [f]).unwrap();
    }
    let me = r#"[{"name":"Me","address":"meself@gmail.com"}]"#;
    let other = r#"[{"name":"Bob","address":"bob@example.test"}]"#;
    let mail = [
        ("INBOX", 1, "Buy milk #todo", "me.self@gmail.com", me, "<n1@x>", 3, 0),
        ("Sent", 7, "Buy milk #todo", "me.self@gmail.com", me, "<n1@x>", 3, 1),
        ("INBOX", 2, "Read https://example.test/a", "meself@gmail.com", me, "<n2@x>", 2, 0),
        ("INBOX", 3, "To Bob", "me.self@gmail.com", other, "<n3@x>", 1, 0),
        ("INBOX", 4, "From Bob", "bob@example.test", me, "<n4@x>", 4, 0),
    ];
    for (folder, uid, subject, from, to, id, at, flagged) in mail {
        tx.execute(
            "INSERT INTO messages
             (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id, to_json)
             VALUES ('a1', ?1, ?2, ?3, 'Me', ?4, ?5, '', 1, ?6, 0, ?7, ?8)",
            (folder, uid, subject, from, at * 60_000, flagged, id, to),
        )
        .unwrap();
    }
    tx.commit().unwrap();
    tmp
}

fn cards(e: &Engine, include_done: bool) -> Vec<Value> {
    e.rpc("mobile.notes.list", json!({ "includeDone": include_done })).unwrap()["cards"].as_array().unwrap().clone()
}

#[test]
fn notes_to_self_columns_copies_and_done() {
    let tmp = seeded();
    let e = open(tmp.path());
    let list = cards(&e, false);
    assert_eq!(list.len(), 2, "only mail to its own addresses: {list:?}");
    let milk = &list[0];
    assert_eq!(milk["column"], "Todo");
    assert_eq!(milk["subject"], "Buy milk");
    assert_eq!(milk["copies"].as_array().unwrap().len(), 2, "Sent and Inbox are one card");
    assert_eq!(milk["starred"], true);
    assert_eq!(milk["row"]["accountId"], "a1");
    assert_eq!(milk["row"]["subject"], "Buy milk #todo");
    assert_eq!(list[1]["column"], "Links");
    assert_eq!(list[1]["links"], json!(["https://example.test/a"]));

    e.rpc("mobile.notes.setDone", json!({ "items": [{ "accountId": "a1", "folder": "Sent", "uid": 7 }], "done": true })).unwrap();
    let left = cards(&e, false);
    assert_eq!(left.len(), 1, "a copy done is the card done");
    assert_eq!(cards(&e, true)[0]["done"], true);
    e.rpc("mobile.notes.setDone", json!({ "items": [{ "accountId": "a1", "folder": "Sent", "uid": 7 }], "done": false })).unwrap();
    assert_eq!(cards(&e, false).len(), 2);
    assert!(e.rpc("mobile.notes.setDone", json!({ "items": [{ "accountId": "a1", "folder": "INBOX", "uid": 99 }], "done": true })).is_err());
}

/// 2026-12-30: mail from one own account to another is a note on desktop, and was none on the phone.
#[test]
fn a_note_from_one_own_account_to_another_is_a_card() {
    let tmp = seeded();
    let c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    c.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a2', 'work@example.test', 'Work', 'imap.example.test', 993, 'ssl', 2)",
        [],
    )
    .unwrap();
    c.execute("UPDATE messages SET to_json = '[{\"name\":\"Work\",\"address\":\"work@example.test\"}]' WHERE uid = 3", []).unwrap();
    drop(c);
    let subjects: Vec<Value> = cards(&open(tmp.path()), false).iter().map(|x| x["subject"].clone()).collect();
    assert!(subjects.contains(&json!("To Bob")), "{subjects:?}");
}
