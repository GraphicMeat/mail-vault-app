//! `mobile.aliases.*`: desktop's alias discovery (daemon `aliases.discover/refresh/dismiss`, core
//! `aliases`) over the phone's own mail and its account settings `aliases` / `dismissedAliases`.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

/// A password IMAP account `a1` (me@h.io): its Sent folder holds mail sent as me@work.io twice
/// and as the login once; the Inbox holds a message from someone else.
fn seeded() -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    let c = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    c.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'me@h.io', 'Me', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES ('a1', 'INBOX', 'INBOX', NULL), ('a1', 'Sent Items', 'Sent Items', '\\Sent')", [])
        .unwrap();
    for (folder, uid, name, from) in [("Sent Items", 1, "Work Me", "me@work.io"), ("Sent Items", 2, "", "me@work.io"), ("Sent Items", 3, "Me", "me@h.io"), ("INBOX", 4, "Ann", "ann@x.io")] {
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
             VALUES ('a1', ?1, ?2, 's', ?3, ?4, ?2, '', 1, 0, 0)",
            rusqlite::params![folder, uid, name, from],
        )
        .unwrap();
    }
    (tmp, e)
}

fn addresses(list: &Value) -> Vec<String> {
    list.as_array().unwrap().iter().map(|a| a["address"].as_str().unwrap().to_string()).collect()
}

#[test]
fn discover_answers_the_provider_status_and_what_the_sent_folder_proves() {
    let (_tmp, e) = seeded();
    let found = e.rpc("mobile.aliases.discover", json!({ "accountId": "a1" })).unwrap();
    assert_eq!(found["provider"], json!({ "status": "unsupported", "aliases": [] }), "a password account has no provider list");
    assert_eq!(found["detected"], json!([{ "address": "me@work.io", "name": "Work Me", "count": 2, "source": "sent_from" }]));
    assert_eq!(e.rpc("mobile.aliases.discover", json!({ "accountId": "nope" })).unwrap_err().code(), "INVALID");
}

#[test]
fn refresh_keeps_what_it_finds_and_a_dismissed_address_stays_out() {
    let (_tmp, e) = seeded();
    let got = e.rpc("mobile.aliases.refresh", json!({ "accountId": "a1", "loginEmail": "me@h.io" })).unwrap();
    assert_eq!(addresses(&got["added"]), ["me@work.io"]);
    assert_eq!(got["providerStatus"], "unsupported");
    assert_eq!(got["suggestions"], json!([]));
    assert_eq!(addresses(&got["aliases"]), ["me@work.io"]);
    assert_eq!(got["dismissed"], json!([]));
    assert_eq!(got["displayName"], Value::Null);
    let kept = e.rpc("mobile.accountSettings.get", json!({ "accountId": "a1" })).unwrap();
    assert_eq!(kept["aliases"], json!([{ "address": "me@work.io", "name": "Work Me", "source": "detected" }]));

    // Turned down: off the dismissed list's way, never added back by a lookup.
    e.rpc("mobile.accountSettings.set", json!({ "accountId": "a1", "values": { "aliases": [] } })).unwrap();
    let d = e.rpc("mobile.aliases.dismiss", json!({ "accountId": "a1", "address": " Me@Work.io " })).unwrap();
    assert_eq!(d, json!({ "aliases": [], "dismissed": ["me@work.io"] }));
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": "a1" })).unwrap()["dismissedAliases"], json!(["me@work.io"]));
    let again = e.rpc("mobile.aliases.refresh", json!({ "accountId": "a1", "loginEmail": "me@h.io" })).unwrap();
    assert_eq!(again["added"], json!([]));
    assert_eq!(again["aliases"], json!([]));
    assert_eq!(again["dismissed"], json!(["me@work.io"]));
}
