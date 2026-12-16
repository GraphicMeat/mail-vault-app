//! `mobile.settings.get` / `mobile.settings.set` as the Settings screen and the onboarding use them
//! (plan Ruling 14): notifications, the app language the user picked, and whether the tour is done.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::json;
use std::sync::Arc;

fn engine(tmp: &tempfile::TempDir) -> Engine {
    Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

const LANGUAGES: [&str; 9] = ["en", "es", "fr", "it", "de", "pt-BR", "ja", "ko", "zh-Hans"];

#[test]
fn settings_default_and_round_trip() {
    let tmp = tempfile::tempdir().unwrap();
    let want = json!({ "notifications": "on", "notificationPreview": false, "language": "de", "onboardingComplete": true, "backgroundDownload": false });
    {
        let e = engine(&tmp);
        assert_eq!(
            e.rpc("mobile.settings.get", json!({})).unwrap(),
            json!({ "notifications": "off", "notificationPreview": true, "language": null, "onboardingComplete": false, "backgroundDownload": true })
        );
        assert_eq!(e.rpc("mobile.settings.set", json!({ "notifications": "on" })).unwrap()["notificationPreview"], true, "a partial set keeps the rest");
        assert_eq!(e.rpc("mobile.settings.set", json!({ "notificationPreview": false })).unwrap()["notifications"], "on");
        assert_eq!(e.rpc("mobile.settings.set", json!({ "language": "de" })).unwrap()["language"], "de");
        assert_eq!(e.rpc("mobile.settings.set", json!({ "backgroundDownload": false })).unwrap()["notifications"], "on");
        assert_eq!(e.rpc("mobile.settings.set", json!({ "onboardingComplete": true })).unwrap(), want);
    }
    assert_eq!(engine(&tmp).rpc("mobile.settings.get", json!({})).unwrap(), want, "settings survive a reopen");
}

#[test]
fn every_app_language_is_accepted() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    for code in LANGUAGES {
        assert_eq!(e.rpc("mobile.settings.set", json!({ "language": code })).unwrap()["language"], code);
    }
}

#[test]
fn a_language_outside_the_nine_is_invalid() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    e.rpc("mobile.settings.set", json!({ "language": "fr" })).unwrap();
    let before = e.rpc("mobile.settings.get", json!({})).unwrap();
    for bad in [json!({ "language": "sv" }), json!({ "language": "pt" }), json!({ "language": "DE" }), json!({ "language": "" }), json!({ "language": 3 }), json!({ "onboardingComplete": "yes" })] {
        let err = e.rpc("mobile.settings.set", bad.clone()).unwrap_err();
        assert_eq!(err.code(), "INVALID", "{bad}");
    }
    assert_eq!(e.rpc("mobile.settings.get", json!({})).unwrap(), before, "a refused set changes nothing");
}

#[test]
fn set_setting_checks_language_and_onboarding_too() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    assert!(e.set_setting("language", "klingon").is_err());
    assert!(e.set_setting("onboardingComplete", "maybe").is_err());
    e.set_setting("language", "ja").unwrap();
    e.set_setting("onboardingComplete", "true").unwrap();
    let got = e.rpc("mobile.settings.get", json!({})).unwrap();
    assert_eq!((got["language"].clone(), got["onboardingComplete"].clone()), (json!("ja"), json!(true)));
}

#[test]
fn an_unknown_setting_is_invalid() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    let before = e.rpc("mobile.settings.get", json!({})).unwrap();
    for bad in [json!({ "volume": "11" }), json!({ "notifications": "on", "volume": 1 }), json!({ "key": "notifications", "value": "on" })] {
        let err = e.rpc("mobile.settings.set", bad.clone()).unwrap_err();
        assert_eq!(err.code(), "INVALID", "{bad}");
    }
    assert_eq!(e.rpc("mobile.settings.get", json!({})).unwrap(), before, "a refused set changes nothing");
}

/// Desktop's automatic refresh interval (Settings > Mail preferences): minutes, 0 by default (the
/// phone synced only on opening and coming to the front), up to a day.
#[test]
fn the_refresh_interval_is_a_pref_in_minutes() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["refreshInterval"], 0);
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "refreshInterval": 15 })).unwrap()["refreshInterval"], 15);
    for bad in [json!({ "refreshInterval": -1 }), json!({ "refreshInterval": 1441 }), json!({ "refreshInterval": "5" })] {
        assert_eq!(e.rpc("mobile.prefs.set", bad.clone()).unwrap_err().code(), "INVALID", "{bad}");
    }
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["refreshInterval"], 15, "it survives a reopen");
}

/// Desktop's "Keep deleted emails for": 1 day unless set, 1 to 30 days.
#[test]
fn the_deleted_bin_retention_is_a_pref_in_days() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["deletedRetentionDays"], 1);
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "deletedRetentionDays": 30 })).unwrap()["deletedRetentionDays"], 30);
    for bad in [json!({ "deletedRetentionDays": 0 }), json!({ "deletedRetentionDays": 31 }), json!({ "deletedRetentionDays": "7" })] {
        assert_eq!(e.rpc("mobile.prefs.set", bad.clone()).unwrap_err().code(), "INVALID", "{bad}");
    }
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["deletedRetentionDays"], 30, "it survives a reopen");
}

/// Desktop's layout choices the phone draws: message rows, the drawer's density, a view's badge, each with desktop's values and default.
#[test]
fn the_desktop_layout_choices_are_prefs() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(&tmp);
    let got = e.rpc("mobile.prefs.get", json!({})).unwrap();
    for (key, default, other) in [
        ("emailListStyle", "compact", "default"),
        ("layoutMode", "three-column", "two-column"),
        ("sidebarDensity", "comfortable", "compact"),
        ("viewCountMode", "unread", "both"),
        ("sidebarGroupStyle", "tinted", "trailing"),
    ] {
        assert_eq!(got[key], default, "{key}");
        assert_eq!(e.rpc("mobile.prefs.set", json!({ key: other })).unwrap()[key], other, "{key}");
        assert_eq!(e.rpc("mobile.prefs.set", json!({ key: "nope" })).unwrap_err().code(), "INVALID", "{key}");
    }
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["viewCountMode"], "both", "it survives a reopen");
}

/// Settings opens in Regular on a new install (`settingsAdvanced` false). A store from before the
/// switch keeps today's full settings: it reads `true`, written back, so it stays a choice.
#[test]
fn settings_advanced_is_off_for_a_new_store_and_on_for_an_existing_one() {
    let tmp = tempfile::tempdir().unwrap();
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], false, "a new store");
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], false, "a new store stays new on a reopen");
    rusqlite::Connection::open(tmp.path().join("mobile.db"))
        .unwrap()
        .execute("DELETE FROM settings WHERE key = 'settingsAdvanced'", [])
        .unwrap();
    let e = engine(&tmp);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], true, "a store from before the setting");
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "settingsAdvanced": false })).unwrap()["settingsAdvanced"], false);
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "settingsAdvanced": "on" })).unwrap_err().code(), "INVALID");
    drop(e);
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], false, "the choice survives a reopen");
}

/// A store rebuilt because the old one was corrupt belonged to someone who used the app: Settings
/// stays on its full (Advanced) tier rather than dropping to a new install's Regular.
#[test]
fn a_store_rebuilt_after_corruption_keeps_the_advanced_settings() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("mobile.db"), b"this is not a sqlite database, just garbage bytes").unwrap();
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], true, "a rebuilt store");
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["settingsAdvanced"], true, "and on a reopen");
}

/// Account marks (desktop's `accountRowMarks`, `{ tint, bar, sidebar }`): a new install tints All
/// Inboxes rows in their account's colour; a store from before the setting keeps its rows as they
/// were, unmarked (`{}`: every mark off).
#[test]
fn account_row_marks_tint_a_new_store_and_leave_an_existing_one_unmarked() {
    let tmp = tempfile::tempdir().unwrap();
    let tint = json!({ "tint": true, "bar": false, "sidebar": false });
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["accountRowMarks"], tint, "a new store");
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["accountRowMarks"], tint, "a new store stays new on a reopen");
    rusqlite::Connection::open(tmp.path().join("mobile.db"))
        .unwrap()
        .execute("DELETE FROM settings WHERE key = 'accountRowMarks'", [])
        .unwrap();
    let e = engine(&tmp);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["accountRowMarks"], json!({}), "a store from before the setting");
    let bar = json!({ "tint": false, "bar": true, "sidebar": false });
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "accountRowMarks": bar })).unwrap()["accountRowMarks"], bar);
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "accountRowMarks": "rainbow" })).unwrap_err().code(), "INVALID");
    drop(e);
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["accountRowMarks"], bar, "the choice survives a reopen");
    // The whole store gone bad, its log too: a log left beside the garbage would hand the old
    // pages to the rebuilt file.
    std::fs::write(tmp.path().join("mobile.db"), b"this is not a sqlite database, just garbage bytes").unwrap();
    let _ = std::fs::remove_file(tmp.path().join("mobile.db-wal"));
    let _ = std::fs::remove_file(tmp.path().join("mobile.db-shm"));
    assert_eq!(engine(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["accountRowMarks"], json!({}), "a store rebuilt over a corrupt one");
}
