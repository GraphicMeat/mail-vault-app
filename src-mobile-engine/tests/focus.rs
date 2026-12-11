//! `mobile.focus.*`: desktop's Focus timer and lock on the phone. Starting is Premium; a running
//! session survives a restart, ends by itself, and holds new-mail notifications while it runs
//! (the background run posts nothing and keeps its watermark, so they come after).

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::json;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

const MIN: i64 = 60_000;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn open(dir: &std::path::Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

#[test]
fn a_session_needs_premium_runs_ends_and_survives_a_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    assert_eq!(e.rpc("mobile.focus.get", json!({})).unwrap(), json!({ "endsAt": null, "durationMin": 25, "scene": "countryside" }));
    let refused = e.rpc("mobile.focus.start", json!({ "minutes": 15, "scene": "sea" })).unwrap_err();
    assert_eq!(refused.code(), "PREMIUM_REQUIRED");
    drop(e);

    let state = json!({ "entitled": true, "source": "apple", "expiresMs": now_ms() + 30 * 24 * 60 * MIN, "checkedMs": now_ms() }).to_string();
    Connection::open(tmp.path().join("mobile.db")).unwrap().execute("INSERT INTO settings (key, value) VALUES ('premium.state', ?1)", [&state]).unwrap();
    let e = open(tmp.path());
    let t0 = now_ms();
    e.set_premium_clock_for_tests(Some(t0));
    let on = e.rpc("mobile.focus.start", json!({ "minutes": 15, "scene": "sea" })).unwrap();
    assert_eq!(on, json!({ "endsAt": t0 + 15 * MIN, "durationMin": 15, "scene": "sea" }));
    assert!(e.rpc("mobile.focus.start", json!({ "minutes": 0 })).is_err(), "1 to 480 minutes");
    assert!(e.rpc("mobile.focus.start", json!({ "minutes": 481 })).is_err());
    drop(e);

    let e = open(tmp.path());
    e.set_premium_clock_for_tests(Some(t0 + MIN));
    assert_eq!(e.rpc("mobile.focus.get", json!({})).unwrap()["endsAt"], t0 + 15 * MIN, "a restart keeps the lock");
    // Ended by itself: the last choice stays for the next one.
    e.set_premium_clock_for_tests(Some(t0 + 15 * MIN));
    assert_eq!(e.rpc("mobile.focus.get", json!({})).unwrap(), json!({ "endsAt": null, "durationMin": 15, "scene": "sea" }));

    // Unlocked early.
    e.rpc("mobile.focus.start", json!({ "minutes": 25, "scene": "none" })).unwrap();
    assert_eq!(e.rpc("mobile.focus.stop", json!({})).unwrap()["endsAt"], json!(null));
}
