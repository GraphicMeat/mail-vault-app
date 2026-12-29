//! `mobile.transfer.settingsQr`, `settingsOpen`, `applyConfig` and `mobile.prefs.check`: settings
//! alone, by QR code, between any two devices.

use mailvault_core::transfer::phone::settings_code;
use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

const PW: &str = "twelve-chars-or-more";

fn engine(dir: &std::path::Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn config() -> Value {
    json!({
        "tags": [{ "id": "t1", "name": "Work", "color": "#336699", "position": 0 }],
        "fields": [
            { "id": "f1", "scope": "*", "name": "Status", "kind": "text", "options": [], "position": 0 },
            { "id": "f2", "scope": "elsewhere", "name": "Other", "kind": "text", "options": [], "position": 0 },
        ],
        "views": [
            { "id": "v1", "name": "Work mail", "icon": "tag", "position": 0, "builtin": null, "def": { "tags": ["t1"], "accounts": ["acc"] } },
            { "id": "v2", "name": "Not here", "icon": "tag", "position": 1, "builtin": null, "def": { "accounts": ["elsewhere"] } },
        ],
        "contacts": "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Al\r\nEMAIL:al@example.test\r\nEND:VCARD\r\n",
    })
}

#[test]
fn the_phone_shows_and_opens_a_settings_code() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(tmp.path());
    let bundle = json!({ "accounts": [{ "id": "a", "email": "a@example.test", "password": "never" }], "theme": "dark" });
    let shown = e.rpc("mobile.transfer.settingsQr", json!({ "password": PW, "bundle": bundle })).unwrap();
    assert_eq!(shown["ok"], json!(true));
    assert!(shown["frames"][0].as_str().unwrap().contains("<svg"));
    assert_eq!(shown["leftOut"], json!([]));
    let short = e.rpc("mobile.transfer.settingsQr", json!({ "password": "short", "bundle": bundle })).unwrap();
    assert_eq!(short, json!({ "ok": false, "code": "E_TRANSFER_PASSWORD" }));

    let frames = settings_code::encode(PW, &bundle).unwrap().frames;
    let opened = e.rpc("mobile.transfer.settingsOpen", json!({ "password": PW, "frames": frames })).unwrap();
    assert_eq!(opened["bundle"]["accounts"], json!([{ "id": "a", "email": "a@example.test" }]));
    assert_eq!(opened["bundle"]["theme"], "dark");
    let wrong = e.rpc("mobile.transfer.settingsOpen", json!({ "password": "another-password", "frames": frames })).unwrap();
    assert_eq!(wrong, json!({ "ok": false, "code": "E_TRANSFER_DECRYPT" }));
}

#[test]
fn applying_adds_what_is_missing_and_keeps_what_is_here() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(tmp.path());
    let apply = || e.rpc("mobile.transfer.applyConfig", json!({ "appConfig": config(), "accountMap": { "acc": "here" }, "aiEndpointKey": "sk-1" })).unwrap();
    let first = apply();
    assert_eq!((&first["tagsAdded"], &first["fieldsAdded"], &first["viewsAdded"]), (&json!(1), &json!(1), &json!(1)));
    assert_eq!((&first["aiKeyStored"], &first["aiKeyError"], &first["contactsError"]), (&json!(true), &json!(false), &json!(false)));
    let views = e.rpc("mobile.views.list", json!({})).unwrap();
    let view = views["views"].as_array().unwrap().iter().find(|v| v["name"] == "Work mail").unwrap().clone();
    assert_eq!((&view["id"], &view["def"]["accounts"]), (&json!("v1"), &json!(["here"])));

    let again = apply();
    assert_eq!((&again["tagsAdded"], &again["viewsAdded"], &again["aiKeyStored"]), (&json!(0), &json!(0), &json!(false)));
}

#[test]
fn a_value_the_phone_does_not_take_is_named_and_nothing_is_written() {
    let tmp = tempfile::tempdir().unwrap();
    let e = engine(tmp.path());
    let reply = e.rpc("mobile.prefs.check", json!({ "theme": "dark", "swipeLeftAction": "a-new-one", "notAPref": 1 })).unwrap();
    assert_eq!(reply, json!({ "refused": ["notAPref", "swipeLeftAction"] }));
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["theme"], "system");
}
