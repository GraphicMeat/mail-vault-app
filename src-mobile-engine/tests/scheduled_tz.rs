//! `mobile.scheduled.suggestTz`: desktop's Send Later zone hint (daemon `scheduled.suggest_tz`):
//! what the newest message from the address says about the sender's clock.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::json;
use std::sync::Arc;

#[test]
fn the_newest_message_from_the_address_names_its_offset() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    let c = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    for (uid, date_ms, date) in [(1, 100, "Mon, 30 Jun 2025 08:00:00 +0200"), (2, 200, "Tue, 01 Jul 2025 10:00:00 -0400 (EDT)")] {
        let thread = json!({ "cc": [], "replyTo": [], "references": [], "inReplyTo": null, "date": date });
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, thread_json)
             VALUES ('a1', 'INBOX', ?1, 's', 'Ann', 'Ann@X.test', ?2, '', 1, 0, 0, ?3)",
            rusqlite::params![uid, date_ms, thread.to_string()],
        )
        .unwrap();
    }
    let got = e.rpc("mobile.scheduled.suggestTz", json!({ "address": " ann@x.test " })).unwrap();
    assert_eq!(got, json!({ "headerOffsetMinutes": -240, "headerDateMs": 1_751_378_400_000i64, "rememberedTz": null }));
    let none = json!({ "headerOffsetMinutes": null, "headerDateMs": null, "rememberedTz": null });
    assert_eq!(e.rpc("mobile.scheduled.suggestTz", json!({ "address": "bob@x.test" })).unwrap(), none);
    assert_eq!(e.rpc("mobile.scheduled.suggestTz", json!({ "address": "not an address" })).unwrap(), none);
}
