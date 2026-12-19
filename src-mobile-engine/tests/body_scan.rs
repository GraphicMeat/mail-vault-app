//! `mobile.body.scan`, `.classifyLinks`, `.verdicts`: desktop's reader scan and row alerts (daemon
//! `handlers/body.rs`, core `body_scan`), with no network.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

const BEACON: &str = r#"<p>Hi</p><img src="https://u1.ct.sendgrid.net/wf/open?upn=abc" width="1" height="1">"#;

fn engine() -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    (tmp, e)
}

#[test]
fn the_reader_scan_is_cores() {
    let (_tmp, e) = engine();
    let free = e.rpc("mobile.body.scan", json!({ "html": BEACON, "blocking": false, "links": false, "texts": {} })).unwrap();
    assert_eq!((free["count"].clone(), free["html"].clone(), free["remote"].clone()), (json!(1), Value::Null, json!(1)));
    assert!(free["summary"].is_object() || free["summary"].is_null());
    let blocked = e.rpc("mobile.body.scan", json!({ "html": BEACON, "blocking": true, "links": true, "texts": {} })).unwrap();
    assert!(!blocked["html"].as_str().unwrap().contains("sendgrid"));
    assert!(blocked["alerts"].is_array());
}

#[test]
fn each_link_gets_a_verdict() {
    let (_tmp, e) = engine();
    let links = json!([{ "href": "https://evil.test/login", "text": "https://bank.test" }, { "href": "https://a.test/", "text": "home" }]);
    let got = e.rpc("mobile.body.classifyLinks", json!({ "links": links, "texts": {} })).unwrap();
    let got = got.as_array().unwrap();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0]["actualDomain"], "evil.test");
    assert_eq!(got[0]["textDomain"], "bank.test");
    assert!(got[0]["level"].is_string());
    assert_eq!(got[1]["level"], Value::Null);
}

#[test]
fn row_verdicts_follow_the_toggle_and_backfill_reads_the_phones_tally() {
    let (tmp, e) = engine();
    let row = json!({ "id": "r1", "key": "k1", "from": { "name": "PayPal", "address": "x@evil.test" }, "replyTo": [{ "address": "y@other.test" }] });
    let off = e.rpc("mobile.body.verdicts", json!({ "rows": [row.clone()], "linkSafetyEnabled": false })).unwrap();
    assert_eq!(off, json!({ "rows": {}, "trackers": {} }));
    let on = e.rpc("mobile.body.verdicts", json!({ "rows": [row], "linkSafetyEnabled": true })).unwrap();
    assert!(on["rows"]["r1"]["_replyToMismatch"].is_object(), "{on}");

    // A message the phone opened left its tracker verdict; one it never opened has none.
    let c = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    c.execute(
        "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
         VALUES ('a1', 'INBOX', 7, 's', '', 'n@x.test', 1, '', 1, 0, 0, '<m7@x>'), ('a1', 'INBOX', 8, 's', '', 'n@x.test', 1, '', 1, 0, 0, '<m8@x>')",
        [],
    )
    .unwrap();
    c.execute("INSERT INTO settings (key, value) VALUES ('acct.a1.trackers.m7@x', ?1)", [json!({ "n": 2, "v": ["SendGrid"] }).to_string()]).unwrap();
    let backfill = json!([{ "key": "a1:INBOX:7", "accountId": "a1", "mailbox": "INBOX", "uid": 7, "messageId": "<m7@x>" },
        { "key": "a1:INBOX:8", "accountId": "a1", "mailbox": "INBOX", "uid": 8, "messageId": "<m8@x>" }]);
    let got = e.rpc("mobile.body.verdicts", json!({ "backfill": backfill, "limit": 2 })).unwrap();
    assert_eq!(got, json!({ "rows": {}, "trackers": { "a1:INBOX:7": { "count": 2, "vendors": ["SendGrid"] } } }));
}
