//! `mobile.insights.*`: core's Insights model over the phone's headers.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::json;
use std::path::Path;
use std::sync::Arc;

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

// 2026-03-10 12:00 UTC.
const MAR10: i64 = 1_773_144_000_000;

#[test]
fn counts_senders_and_days_like_desktop() {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    let mut c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    let tx = c.transaction().unwrap();
    tx.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'me@example.test', 'Me', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    tx.execute("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES ('a1', 'INBOX', 'INBOX', '\\Inbox', 4)", []).unwrap();
    tx.execute("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES ('a1', 'Sent', 'Sent', '\\Sent', 4)", []).unwrap();
    let to_me = r#"[{"name":"","address":"me@example.test"}]"#;
    let to_ana = r#"[{"name":"Ana","address":"ana@example.test"}]"#;
    let mail = [
        ("INBOX", 1, "ana@example.test", "Ana", to_me, MAR10),
        ("INBOX", 2, "ana@example.test", "Ana", to_me, MAR10 - 86_400_000),
        ("INBOX", 3, "ben@example.test", "Ben", to_me, MAR10),
        ("Sent", 1, "me@example.test", "Me", to_ana, MAR10),
    ];
    for (folder, uid, addr, name, to, at) in mail {
        tx.execute(
            "INSERT INTO messages
             (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id, to_json)
             VALUES ('a1', ?1, ?2, 'Hi', ?3, ?4, ?5, '', 1, 0, 0, ?6, ?7)",
            (folder, uid, name, addr, at, format!("<{folder}-{uid}@x>"), to),
        )
        .unwrap();
    }
    tx.commit().unwrap();
    let e = open(tmp.path());
    let query = json!({ "accountIds": ["a1"], "startDate": "2026-03-01", "endDate": "2026-03-10", "timeZone": "UTC", "direction": "both",
        "senderAddress": null, "hideAutomated": false, "timelineBucket": "day", "senderSort": "count" });
    let r = e.rpc("mobile.insights.query", json!({ "query": query })).unwrap();
    assert_eq!(r["totals"], json!({ "sent": 1, "received": 3, "both": 4 }));
    assert_eq!(r["senders"][0]["address"], "ana@example.test");
    assert_eq!(r["senders"][0]["count"], 3, "two from Ana, one to her");
    let days = r["days"].as_array().unwrap();
    assert_eq!(days.last().unwrap()["value"], 3);
    let m = e.rpc("mobile.insights.messages", json!({ "query": query, "selection": { "senderAddress": "ben@example.test" } })).unwrap();
    assert_eq!(m.as_array().map(Vec::len).or_else(|| m["messages"].as_array().map(Vec::len)), Some(1), "{m}");
    assert!(e.rpc("mobile.insights.query", json!({ "query": { "startDate": "2026-03-10", "endDate": "2026-03-01", "timeZone": "UTC" } })).is_err());
}
