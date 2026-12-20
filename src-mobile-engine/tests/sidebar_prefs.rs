//! Desktop's sidebar layout on the phone (`mobile.prefs.*`): where the shortcuts sit, the bottom
//! bar, the account order, and Hide view mail's pick where null is desktop's "every view". A
//! desktop import carries them under desktop's names.

use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};
use mailvault_core::transfer::phone::{frames, seal_with, PhoneBundle, PhoneSettings, MAX_FRAME_CHARS};
use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

const PW: &str = "twelve-chars-or-more";
const CHEAP: Params = Params { m_kib: MIN_M_KIB, t: 1, p: 1 };

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

#[test]
fn the_sidebar_layout_defaults_round_trips_and_refuses_the_rest() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["sidebarShortcutsAt"], "top");
    assert_eq!(p["sidebarFooter"], true);
    assert_eq!(p["accountOrder"], json!([]));
    assert_eq!(p["hideViewMailViews"], Value::Null, "desktop's default: every view");
    e.rpc("mobile.prefs.set", json!({ "sidebarShortcutsAt": "bottom", "sidebarFooter": false, "accountOrder": ["b", "a"], "hideViewMailViews": ["v1"] })).unwrap();
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["sidebarShortcutsAt"].clone(), p["sidebarFooter"].clone(), p["accountOrder"].clone()), (json!("bottom"), json!(false), json!(["b", "a"])));
    assert_eq!(p["hideViewMailViews"], json!(["v1"]));
    e.rpc("mobile.prefs.set", json!({ "hideViewMailViews": null })).unwrap();
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["hideViewMailViews"], Value::Null);
    assert!(e.rpc("mobile.prefs.set", json!({ "sidebarShortcutsAt": "left" })).is_err());
}

#[test]
fn shared_sidebar_choices_are_validated_and_survive_reopening_the_engine() {
    let tmp = tempfile::tempdir().unwrap();
    {
        let e = open(tmp.path());
        let defaults = e.rpc("mobile.prefs.get", json!({})).unwrap();
        assert_eq!(defaults["sidebarAccounts"], "list");
        assert_eq!(defaults["sidebarStyle"], "list");
        assert_eq!(defaults["sidebarProgressAt"], "bottom");
        assert_eq!(defaults["viewFolderMode"], "fold");
        e.rpc("mobile.prefs.set", json!({ "viewFolderMode": "inbox" })).unwrap();
        assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["viewFolderMode"], "inbox");
        e.rpc("mobile.prefs.set", json!({
            "sidebarAccounts": "switcher", "sidebarStyle": "tagcloud", "sidebarFolders": "separate",
            "sidebarProgressAt": "top", "sidebarShortcutsAt": "bottom", "viewFolderMode": "all"
        })).unwrap();
    }
    let e = open(tmp.path());
    let saved = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(saved["sidebarAccounts"], "switcher");
    assert_eq!(saved["sidebarStyle"], "tagcloud");
    assert_eq!(saved["sidebarFolders"], "separate");
    assert_eq!(saved["sidebarProgressAt"], "top");
    assert_eq!(saved["sidebarShortcutsAt"], "bottom");
    assert_eq!(saved["viewFolderMode"], "all");
    for key in ["sidebarAccounts", "sidebarStyle", "sidebarProgressAt", "viewFolderMode"] {
        let result = e.rpc("mobile.prefs.set", json!({ (key): "invalid", "sidebarFooter": false }));
        assert_eq!(result.unwrap_err().code(), "INVALID", "{key}");
        assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap(), saved, "{key}");
    }
}

#[test]
fn a_desktop_import_carries_the_layout_and_an_every_view_pick() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    e.rpc("mobile.prefs.set", json!({ "hideViewMailViews": ["v1"] })).unwrap();
    let settings: PhoneSettings = serde_json::from_value(json!({
        "prefs": { "sidebarShortcutsAt": "bottom", "sidebarFooter": false, "hideViewMail": true, "hideViewMailViews": null }
    }))
    .unwrap();
    let bundle: PhoneBundle = serde_json::from_value(json!({ "v": 1, "accounts": [] })).unwrap();
    let bundle = PhoneBundle { settings: Some(settings), ..bundle };
    let sealed = seal_with(PW, &bundle, CHEAP).unwrap();
    let fr = frames(&sealed, MAX_FRAME_CHARS).unwrap();
    let r = e.rpc("mobile.transfer.import", json!({ "frames": fr, "password": PW })).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["sidebarShortcutsAt"].clone(), p["sidebarFooter"].clone(), p["hideViewMail"].clone()), (json!("bottom"), json!(false), json!(true)), "{r}");
    assert_eq!(p["hideViewMailViews"], Value::Null, "every view, as on desktop");
}
