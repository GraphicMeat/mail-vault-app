//! `mobile.people.*`: core's people store on the phone (desktop's Contacts workspace).

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::json;
use std::sync::Arc;

#[test]
fn create_find_vip_edit_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap(), json!({ "people": [], "total": 0 }));
    let made = e.rpc("mobile.people.create", json!({ "displayName": "Ada Lovelace", "emails": ["ADA@example.test"] })).unwrap();
    let id = made["id"].as_str().unwrap().to_string();
    assert_eq!(made["person"]["emails"][0]["address"], "ada@example.test");
    e.rpc("mobile.people.create", json!({ "displayName": "Bob", "emails": ["bob@example.test"] })).unwrap();

    let found = e.rpc("mobile.people.list", json!({ "query": "ada" })).unwrap();
    assert_eq!(found["total"], 1);
    assert_eq!(found["people"][0]["primaryEmail"], "ada@example.test");

    let vip = e.rpc("mobile.people.update", json!({ "id": id, "patch": { "vip": true, "notes": "Met at the conference" } })).unwrap();
    assert_eq!(vip["person"]["vip"], true);
    let favorites = e.rpc("mobile.people.list", json!({ "vipOnly": true })).unwrap();
    assert_eq!(favorites["total"], 1);
    assert_eq!(e.rpc("mobile.people.get", json!({ "id": id })).unwrap()["person"]["notes"], "Met at the conference");

    e.rpc("mobile.people.delete", json!({ "id": id })).unwrap();
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 1);
    assert!(e.rpc("mobile.people.get", json!({ "id": id })).is_err());
    assert!(e.rpc("mobile.people.create", json!({ "displayName": " ", "emails": [] })).is_err());
}
