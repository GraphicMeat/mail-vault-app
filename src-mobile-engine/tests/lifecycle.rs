//! `mobile.lifecycle.*`: desktop's Premium notes pinned above the inbox, decided by core's
//! lifecycle rules from the phone's own facts (Premium, the tour, the `lifecycleMessages` switch).

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

const DAY: i64 = 86_400_000;
const T0: i64 = 1_800_000_000_000;

fn rows(e: &Engine) -> Value {
    e.rpc("mobile.lifecycle.sync", json!({})).unwrap()["rows"].clone()
}

#[test]
fn a_free_phone_is_nudged_four_days_after_the_tour_once() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    e.set_premium_clock_for_tests(Some(T0));
    // Before the tour is done nothing starts.
    assert_eq!(rows(&e), json!([]));
    e.rpc("mobile.settings.set", json!({ "onboardingComplete": true })).unwrap();
    assert_eq!(rows(&e), json!([]), "the first sighting starts the four days");
    e.set_premium_clock_for_tests(Some(T0 + 4 * DAY - 1));
    assert_eq!(rows(&e), json!([]));
    e.set_premium_clock_for_tests(Some(T0 + 4 * DAY));
    let due = rows(&e);
    assert_eq!(due, json!([{ "id": "free-nudge", "kind": "free-nudge", "atMs": T0 + 4 * DAY, "seen": false }]));

    assert_eq!(e.rpc("mobile.lifecycle.markSeen", json!({ "id": "free-nudge" })).unwrap(), json!({ "ok": true }));
    assert_eq!(rows(&e)[0]["seen"], true);

    // The switch hides it; on again it is back.
    e.rpc("mobile.prefs.set", json!({ "lifecycleMessages": false })).unwrap();
    assert_eq!(rows(&e), json!([]));
    e.rpc("mobile.prefs.set", json!({ "lifecycleMessages": true })).unwrap();
    assert_eq!(rows(&e).as_array().unwrap().len(), 1);

    // Dismissed: gone for good, even days later.
    assert_eq!(e.rpc("mobile.lifecycle.dismiss", json!({ "id": "free-nudge" })).unwrap(), json!({ "ok": true }));
    e.set_premium_clock_for_tests(Some(T0 + 30 * DAY));
    assert_eq!(rows(&e), json!([]));
}

#[test]
fn junk_ids_are_ignored() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    assert_eq!(e.rpc("mobile.lifecycle.markSeen", json!({ "id": 5 })).unwrap(), json!({ "ok": true }));
    assert_eq!(e.rpc("mobile.lifecycle.dismiss", Value::Null).unwrap(), json!({ "ok": true }));
}
