//! `mobile.explorer.browse`: desktop's Explorer over one folder, walked a level at a time.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

const DAY: i64 = 86_400_000;
// 2026-03-10 12:00 UTC.
const MAR10: i64 = 1_773_144_000_000;

fn seeded() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    let mut c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    let tx = c.transaction().unwrap();
    tx.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'a1@example.test', 'U', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    tx.execute("INSERT INTO folders (account_id, path, name) VALUES ('a1', 'INBOX', 'INBOX')", []).unwrap();
    let mail = [
        (1, "Lunch", "Ada", "ada@example.test", MAR10, 1),
        (2, "Re: Lunch", "Ada L.", "ADA@example.test", MAR10 + 60_000, 0),
        (3, "Report", "Bob", "bob@example.test", MAR10 - 40 * DAY, 1),
        (4, "Gone", "Bob", "bob@example.test", MAR10, 1),
    ];
    for (uid, subject, name, addr, at, seen) in mail {
        tx.execute(
            "INSERT INTO messages
             (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
             VALUES ('a1', 'INBOX', ?1, ?2, ?3, ?4, ?5, '', ?6, 0, 0, ?7)",
            (uid, subject, name, addr, at, seen, format!("<ex-{uid}@example.test>")),
        )
        .unwrap();
    }
    tx.execute("UPDATE messages SET local_deleted = 1 WHERE uid = 4", []).unwrap();
    tx.commit().unwrap();
    tmp
}

fn browse(e: &Engine, grouping: &str, path: &[&str]) -> Value {
    e.rpc("mobile.explorer.browse", json!({ "accountId": "a1", "folder": "INBOX", "grouping": grouping, "path": path })).unwrap()
}

fn ids(v: &Value, key: &str) -> Vec<String> {
    v[key].as_array().unwrap().iter().map(|g| g["id"].as_str().map(str::to_string).unwrap_or_else(|| g["uid"].to_string())).collect()
}

#[test]
fn date_levels_then_messages() {
    let tmp = seeded();
    let e = open(tmp.path());
    let top = browse(&e, "date", &[]);
    assert_eq!(ids(&top, "groups"), ["y:2026"]);
    assert_eq!(top["groups"][0]["count"], 3, "a deleted message is not listed");
    assert_eq!(top["groups"][0]["unread"], 1);
    let months = browse(&e, "date", &["y:2026"]);
    assert_eq!(ids(&months, "groups"), ["m:2026-03", "m:2026-01"]);
    assert_eq!(months["groups"][0]["month"], 3);
    let leaf = browse(&e, "date", &["y:2026", "m:2026-03"]);
    assert!(leaf["groups"].as_array().unwrap().is_empty());
    assert_eq!(ids(&leaf, "rows"), ["2", "1"]);
    assert_eq!(leaf["crumbs"][1]["id"], "m:2026-03");
    // A segment that is gone ends the path there.
    let stale = browse(&e, "date", &["y:2026", "m:2025-01"]);
    assert_eq!(stale["path"], json!(["y:2026"]));
}

#[test]
fn senders_and_conversations() {
    let tmp = seeded();
    let e = open(tmp.path());
    let senders = browse(&e, "sender", &[]);
    assert_eq!(ids(&senders, "groups"), ["s:ada@example.test", "s:bob@example.test"]);
    assert_eq!(senders["groups"][0]["count"], 2, "one address whatever its case");
    assert_eq!(senders["groups"][0]["detail"], "ada@example.test");
    assert_eq!(ids(&browse(&e, "sender", &["s:bob@example.test"]), "rows"), ["3"]);

    let talks = browse(&e, "conversation", &["y:2026", "m:2026-03"]);
    assert_eq!(ids(&talks, "groups"), ["c:lunch"]);
    assert_eq!(talks["groups"][0]["label"], "Lunch");
    assert_eq!(ids(&browse(&e, "conversation", &["y:2026", "m:2026-03", "c:lunch"]), "rows"), ["2", "1"]);
    assert!(e.rpc("mobile.explorer.browse", json!({ "accountId": "a1", "folder": "INBOX", "grouping": "nope" })).is_err());
}
