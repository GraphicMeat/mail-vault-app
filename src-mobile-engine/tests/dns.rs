//! `mobile.dkimKey`, `mobile.dnsMailHealth`, `mobile.resolveEmailSettings`: desktop's DNS lookups
//! (daemon `handlers/dns.rs`, core `dns`). Only the branches that ask no server are tested here;
//! the lookups themselves are core's, tested there.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::json;
use std::sync::Arc;

fn engine() -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    (tmp, e)
}

#[test]
fn a_name_off_a_message_that_is_not_a_dns_name_asks_nobody() {
    let (_tmp, e) = engine();
    for (domain, selector) in [("x.org", "a b"), ("localhost", "s1"), ("x..org", "s1"), ("", "s1"), ("x.org", "")] {
        let got = e.rpc("mobile.dkimKey", json!({ "domain": domain, "selector": selector, "accountEmail": "me@x.org" })).unwrap();
        assert_eq!(got, json!({ "key": null }), "{domain} {selector}");
    }
}

#[test]
fn a_lookup_without_a_domain_is_invalid() {
    let (_tmp, e) = engine();
    assert_eq!(e.rpc("mobile.dnsMailHealth", json!({ "newImapHost": "imap.x.org" })).unwrap_err().code(), "INVALID");
    assert_eq!(e.rpc("mobile.dnsMailHealth", json!({ "domain": " ", "newImapHost": null })).unwrap_err().code(), "INVALID");
    assert_eq!(e.rpc("mobile.resolveEmailSettings", json!({})).unwrap_err().code(), "INVALID");
    assert_eq!(e.rpc("mobile.resolveEmailSettings", json!({ "domain": "" })).unwrap_err().code(), "INVALID");
}
