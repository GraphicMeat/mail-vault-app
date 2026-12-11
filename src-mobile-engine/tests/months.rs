//! `mobile.messages.months`: desktop's date scrubber histogram on the phone, how many listed rows
//! (or conversations) each month holds, newest month first, in the phone's time zone.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::Arc;

/// Noon UTC of a civil date (Howard Hinnant's days_from_civil).
fn ms(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    days * 86_400_000 + 12 * 3_600_000
}

#[test]
fn months_count_the_listed_rows_newest_first() {
    let tmp = tempfile::tempdir().unwrap();
    drop(Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap());
    {
        let c = Connection::open(tmp.path().join("mobile.db")).unwrap();
        c.execute(
            "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms, kind)
             VALUES ('a', 'a@example.test', 'U', 'imap.example.test', 993, 'ssl', 1, 'imap')",
            [],
        )
        .unwrap();
        c.execute("INSERT INTO folders (account_id, path, name) VALUES ('a', 'INBOX', 'INBOX')", []).unwrap();
        for (uid, date, deleted) in [(1, ms(2026, 12, 3), 0), (2, ms(2026, 12, 1), 0), (3, ms(2026, 10, 30), 0), (4, ms(2025, 1, 15), 0), (5, ms(2026, 11, 2), 1)] {
            c.execute(
                "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id, local_deleted)
                 VALUES ('a', 'INBOX', ?1, 's', 'S', 'x@example.test', ?2, '', 1, 0, 0, '<' || ?1 || '@x>', ?3)",
                rusqlite::params![uid, date, deleted],
            )
            .unwrap();
        }
    }
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    let v: Value = e.rpc("mobile.messages.months", json!({ "accountId": "a", "folder": "INBOX", "tzOffsetMinutes": 0 })).unwrap();
    assert_eq!(
        v["months"],
        json!([
            { "year": 2026, "month": 12, "count": 2 },
            { "year": 2026, "month": 10, "count": 1 },
            { "year": 2025, "month": 1, "count": 1 },
        ]),
        "a row deleted locally is not listed: {v}"
    );
    // A day's end west of UTC: 1 December noon UTC is still 1 December at UTC-11.
    let west: Value = e.rpc("mobile.messages.months", json!({ "accountId": "a", "folder": "INBOX", "tzOffsetMinutes": -660, "threads": true })).unwrap();
    assert_eq!(west["months"][0], json!({ "year": 2026, "month": 12, "count": 2 }), "{west}");
}
