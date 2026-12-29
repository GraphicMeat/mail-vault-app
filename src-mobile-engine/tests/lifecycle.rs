//! `mobile.lifecycle.*`: desktop's Premium notes pinned above the inbox, decided by core's
//! lifecycle rules from the phone's own facts (Premium, the tour, the `lifecycleMessages` switch).

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

const HOUR: i64 = 3_600_000;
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
    assert_eq!(due, json!([{ "id": "free-nudge", "kind": "free-nudge", "atMs": T0 + 4 * DAY, "seen": false, "dismissed": false }]));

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

/// The lessons' facts as the page sends them (lifecycleStore `lifecycleState`).
fn lessons(on: bool, started: i64) -> Value {
    json!({ "state": { "tips": on, "tipsStartedAt": started, "tipsReady": 3 } })
}

#[test]
fn a_lesson_a_day_from_the_day_after_the_first_account() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    let ids = |on: bool| -> Vec<String> {
        let rows = e.rpc("mobile.lifecycle.sync", lessons(on, T0)).unwrap()["rows"].clone();
        rows.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect()
    };
    e.set_premium_clock_for_tests(Some(T0));
    assert!(ids(true).is_empty());
    e.set_premium_clock_for_tests(Some(T0 + DAY));
    assert_eq!(ids(true), ["tip:1"]);
    e.set_premium_clock_for_tests(Some(T0 + 2 * DAY));
    assert_eq!(ids(true), ["tip:2", "tip:1"]);
    // Stopped: the delivered ones leave and none comes.
    e.set_premium_clock_for_tests(Some(T0 + 3 * DAY));
    assert!(ids(false).is_empty());

    // One picked in Settings arrives now, and stays with the daily ones stopped.
    let picked = e.rpc("mobile.lifecycle.deliverTip", json!({ "n": 3, "state": lessons(false, T0)["state"] })).unwrap();
    assert_eq!(picked["id"], "tip:3");
    assert_eq!(picked["rows"][0]["picked"], true);
    assert_eq!(ids(false), ["tip:3"]);
    let none = e.rpc("mobile.lifecycle.deliverTip", json!({ "n": 4, "state": lessons(true, T0)["state"] })).unwrap();
    assert_eq!(none["id"], Value::Null);

    // "Start the lessons again": lesson 1 comes at once.
    assert_eq!(e.rpc("mobile.lifecycle.resetTips", json!({})).unwrap(), json!({ "ok": true, "removed": 3 }));
    let again = e.rpc("mobile.lifecycle.sync", lessons(true, T0 + 2 * DAY)).unwrap();
    assert_eq!(again["rows"].as_array().unwrap().len(), 1);
    assert_eq!(again["rows"][0]["id"], "tip:1");
}

#[test]
fn the_page_cannot_claim_premium_or_the_tour_with_its_lessons() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    let state = json!({ "state": { "onboardingComplete": true, "billingNotes": true } });
    e.set_premium_clock_for_tests(Some(T0));
    e.rpc("mobile.lifecycle.sync", state.clone()).unwrap();
    e.set_premium_clock_for_tests(Some(T0 + 5 * DAY));
    assert_eq!(e.rpc("mobile.lifecycle.sync", state).unwrap()["rows"], json!([]), "the tour is the engine's to know");
}

/// The computer's lessons come with its QR code: their days, read and deleted ones; the next one
/// comes a day after the newest, and a second scan brings back nothing deleted here.
#[test]
fn a_qr_import_brings_the_computers_lessons() {
    use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};
    use mailvault_core::transfer::phone::{frames, seal_with, PhoneBundle, MAX_FRAME_CHARS};
    const PW: &str = "twelve-chars-or-more";
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    e.set_premium_clock_for_tests(Some(T0));
    e.rpc("mobile.prefs.set", json!({ "sharedSettings": { "tipsStartedAt": T0 - DAY, "undoSendDelay": 9 } })).unwrap();
    assert_eq!(e.rpc("mobile.lifecycle.sync", lessons(true, T0 - DAY)).unwrap()["rows"][0]["id"], "tip:1");

    let row = |n: i64, seen: bool, dismissed: bool| json!({ "id": format!("tip:{n}"), "kind": "tip", "atMs": T0 - (4 - n) * DAY, "seen": seen, "dismissed": dismissed });
    let import = |done: bool| {
        let bundle: PhoneBundle = serde_json::from_value(json!({ "v": 1, "accounts": [],
            "lessons": { "startedAt": T0 - 4 * DAY, "done": done, "rows": [row(1, true, false), row(2, true, true), row(3, false, false)] } })).unwrap();
        let frames = frames(&seal_with(PW, &bundle, Params { m_kib: MIN_M_KIB, t: 1, p: 1 }).unwrap(), MAX_FRAME_CHARS).unwrap();
        assert_eq!(e.rpc("mobile.transfer.import", json!({ "frames": frames, "password": PW })).unwrap()["ok"], true);
        e.rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"].clone()
    };
    assert_eq!(import(false), json!({ "tipsStartedAt": T0 - 4 * DAY, "undoSendDelay": 9 }));
    let list = || -> Vec<(String, bool)> {
        let rows = e.rpc("mobile.lifecycle.sync", json!({ "state": { "tips": true, "tipsStartedAt": T0 - 4 * DAY, "tipsReady": 21 } })).unwrap()["rows"].clone();
        rows.as_array().unwrap().iter().map(|r| (r["id"].as_str().unwrap().to_string(), r["seen"] == true)).collect()
    };
    let is = |want: &[(&str, bool)]| assert_eq!(list(), want.iter().map(|(id, seen)| (id.to_string(), *seen)).collect::<Vec<_>>());
    e.set_premium_clock_for_tests(Some(T0 - HOUR));
    is(&[("tip:3", false), ("tip:1", true)]);
    e.set_premium_clock_for_tests(Some(T0 + HOUR));
    is(&[("tip:4", false), ("tip:3", false), ("tip:1", true)]);

    e.rpc("mobile.lifecycle.dismiss", json!({ "id": "tip:3" })).unwrap();
    assert_eq!(import(true)["tipsDone"], true);
    is(&[("tip:4", false), ("tip:1", true)]);
}

/// Lessons off reaches the phone from a computer that had them, never from one older than they are.
#[test]
fn a_computer_that_never_had_the_lessons_does_not_turn_them_off() {
    use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};
    use mailvault_core::transfer::phone::{frames, seal_with, PhoneBundle, MAX_FRAME_CHARS};
    const PW: &str = "twelve-chars-or-more";
    let after = |lessons: Value| {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
        let mut code = json!({ "v": 1, "accounts": [], "settings": { "shared": { "tipMessages": false, "undoSendDelay": 9 } } });
        if !lessons.is_null() {
            code["lessons"] = lessons;
        }
        let bundle: PhoneBundle = serde_json::from_value(code).unwrap();
        let frames = frames(&seal_with(PW, &bundle, Params { m_kib: MIN_M_KIB, t: 1, p: 1 }).unwrap(), MAX_FRAME_CHARS).unwrap();
        assert_eq!(e.rpc("mobile.transfer.import", json!({ "frames": frames, "password": PW })).unwrap()["ok"], true);
        e.rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"].clone()
    };
    assert_eq!(after(Value::Null), json!({ "undoSendDelay": 9 }));
    assert_eq!(after(json!({ "startedAt": null, "done": false, "rows": [] })), json!({ "undoSendDelay": 9 }));
    assert_eq!(after(json!({ "startedAt": T0, "done": false, "rows": [] })), json!({ "undoSendDelay": 9, "tipMessages": false, "tipsStartedAt": T0 }));
}
