//! The desktop's settings in a phone import (W1a): its global preferences apply on every import
//! that carries them, each account's own settings apply to every account of the code, every value is checked key by key, and hidden accounts leave the phone's lists. Plus the
//! stores they land in: `mobile.prefs.*` and `mobile.accountSettings.*`.

use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};
use mailvault_core::transfer::phone::{
    frames, seal_with, PhoneAccount, PhoneAccountNotifications, PhoneAccountSettings, PhoneAiEndpoint, PhoneAlias, PhoneAliasSignature, PhoneAuth, PhoneBundle, PhoneDataLimits, PhoneKind,
    PhoneQuietHours, PhoneSettings, PhoneSignature, PhoneTemplate, MAX_FRAME_CHARS,
};
use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

const PW: &str = "twelve-chars-or-more";
const CHEAP: Params = Params { m_kib: MIN_M_KIB, t: 1, p: 1 };

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn imap(email: &str) -> PhoneAccount {
    PhoneAccount {
        email: email.into(),
        display_name: "Desk Name".into(),
        kind: PhoneKind::Imap,
        auth: PhoneAuth::Password,
        provider: None,
        imap_host: Some("imap.example.test".into()),
        imap_port: Some(993),
        security: Some("ssl".into()),
        smtp_host: Some("smtp.example.test".into()),
        smtp_port: Some(587),
        smtp_security: Some("starttls".into()),
        jmap_url: None,
        login: None,
        password: Some("secret-1".into()),
        refresh: None,
        client_id: None,
        color: None,
        order: None,
        hidden: false,
        settings: None,
    }
}

fn desk_settings() -> PhoneSettings {
    PhoneSettings {
        language: Some("de".into()),
        theme: Some("light".into()),
        palette: Some("teal".into()),
        mark_as_read_mode: Some("delay".into()),
        mark_as_read_delay: Some(5),
        confirm_before_delete: Some(true),
        after_delete_select: Some("previousUnread".into()),
        swipe_left_action: Some("archive".into()),
        swipe_right_action: Some("star".into()),
        send_delay: Some(10),
        hold_external_content: Some(false),
        gravatar_enabled: Some(false),
        date_format: Some("yyyy-MM-dd".into()),
        time_format: Some("24h".into()),
        thread_mode: Some("flat".into()),
        view_style: Some("chat".into()),
        app_icon: Some("teal".into()),
        notification_preview: Some(false),
        search_index_bodies: Some(false),
        templates: Some(vec![PhoneTemplate { name: "Thanks".into(), body: "Thank you!".into() }]),
        ..PhoneSettings::default()
    }
}

fn acct_settings() -> PhoneAccountSettings {
    PhoneAccountSettings {
        signature: Some(PhoneSignature { html: "<p>Ann</p>".into(), text: "Ann".into(), enabled: true }),
        send_as: Some("ann@alias.test".into()),
        aliases: Some(vec![PhoneAlias { address: "ann@alias.test".into(), name: "Ann A".into(), source: None, signature: None }]),
        sent_folder_override: Some("Sent Items".into()),
        notifications: Some(PhoneAccountNotifications {
            enabled: Some(false),
            folders: Some(vec!["INBOX".into()]),
            quiet_hours: Some(PhoneQuietHours { enabled: true, start: "22:00".into(), end: "07:00".into() }),
        }),
        offline_window: Some("6m".into()),
        ..PhoneAccountSettings::default()
    }
}

fn code(accounts: Vec<PhoneAccount>, settings: Option<PhoneSettings>) -> Vec<String> {
    let sealed = seal_with(PW, &PhoneBundle { v: 1, accounts, settings, tags: None, fields: None, views: None, auto_tags: None, groups: None, billing: None, lessons: None }, CHEAP).unwrap();
    frames(&sealed, MAX_FRAME_CHARS).unwrap()
}

fn import(e: &Engine, frames: &[String]) -> Value {
    let r = e.rpc("mobile.transfer.import", json!({ "frames": frames, "password": PW })).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    r
}

fn id_of(e: &Engine, email: &str) -> String {
    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    list["accounts"].as_array().unwrap().iter().find(|a| a["email"] == email).unwrap()["id"].as_str().unwrap().to_string()
}

fn raw(dir: &Path, key: &str) -> Option<String> {
    Connection::open(dir.join("mobile.db"))
        .unwrap()
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
        .ok()
}

#[test]
fn prefs_follow_system_theme_with_blue_palette() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["theme"], "system");
    assert_eq!(p["appIcon"], "blue");
    assert_eq!(p["palette"], "blue");
    assert_eq!(p["markAsReadMode"], "auto");
    assert_eq!(p["confirmBeforeDelete"], false);
    assert_eq!((p["deleteAction"].clone(), p["confirmDeleteEverywhere"].clone()), (json!("trash"), json!(true)));
    assert_eq!(p["afterDeleteSelect"], "next");
    assert_eq!((p["swipeLeftAction"].clone(), p["swipeRightAction"].clone()), (json!("delete"), json!("toggleRead")));
    assert_eq!(p["sendDelay"], 0);
    assert_eq!(p["holdExternalContent"], true);
    assert_eq!(p["gravatarEnabled"], true);
    assert_eq!((p["dateFormat"].clone(), p["timeFormat"].clone()), (json!("auto"), json!("auto")));
    assert_eq!(p["templates"], json!([]));
    assert_eq!(p["desktopSettingsAppliedAt"], Value::Null);
}

#[test]
fn all_shared_after_delete_modes_persist_and_invalid_values_leave_the_choice_intact() {
    let tmp = tempfile::tempdir().unwrap();
    for mode in ["none", "next", "previous", "nextUnread", "previousUnread"] {
        let value = json!({ "afterDeleteSelect": mode, "afterDeleteSameAccount": true });
        open(tmp.path()).rpc("mobile.prefs.set", value).unwrap();
        let engine = open(tmp.path());
        for invalid in [json!({"afterDeleteSelect": "sideways"}), json!({"afterDeleteSameAccount": "yes"})] {
            assert_eq!(engine.rpc("mobile.prefs.set", invalid).unwrap_err().code(), "INVALID");
        }
        let prefs = engine.rpc("mobile.prefs.get", json!({})).unwrap();
        assert_eq!(prefs["afterDeleteSelect"], mode);
        assert_eq!(prefs["afterDeleteSameAccount"], true);
    }
}

#[test]
fn every_desk_palette_is_a_palette_the_phone_takes() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    for palette in ["indigo", "graphite", "teal", "mono", "slate", "stone", "sage", "clay", "blue"] {
        let p = e.rpc("mobile.prefs.set", json!({ "palette": palette })).unwrap();
        assert_eq!(p["palette"], palette);
    }
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "palette": "neon" })).unwrap_err().code(), "INVALID");
}

#[test]
fn a_custom_palette_takes_known_colours_only() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["customPalette"], json!({}));
    let good = json!({
        "dark": { "seed": { "bg": "#161616", "text": "#e9e9e6", "accent": "#8c8c84" }, "over": { "surface": "#1d1d1d", "text-muted": "#abc" } },
        "light": { "seed": { "bg": "#f2f2f0", "text": "#202020", "accent": "#6b6b66" }, "over": {} }
    });
    let after = e.rpc("mobile.prefs.set", json!({ "palette": "custom", "customPalette": good.clone() })).unwrap();
    assert_eq!((after["palette"].clone(), after["customPalette"].clone()), (json!("custom"), good.clone()));
    for bad in [
        json!("#161616"),
        json!(["#161616"]),
        json!({ "sepia": {} }),
        json!({ "dark": { "seed": { "bg": "red" } } }),
        json!({ "dark": { "seed": { "bg": "#12345" } } }),
        json!({ "dark": { "seed": { "glow": "#123456" } } }),
        json!({ "dark": { "over": { "local": "#123456" } } }),
        json!({ "dark": { "over": { "surface": 7 } } }),
        json!({ "dark": { "seed": {}, "extra": {} } }),
    ] {
        assert_eq!(e.rpc("mobile.prefs.set", json!({ "customPalette": bad.clone() })).unwrap_err().code(), "INVALID", "{bad}");
    }
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["customPalette"], good, "a refused set changes nothing");
}

#[test]
fn shared_workspace_swipes_and_storage_preferences_survive_reopening_the_phone() {
    let tmp = tempfile::tempdir().unwrap();
    let values = json!({
        "swipeLeftAction": "archive", "swipeRightAction": "star", "trackpadSwipeEnabled": false,
        "previewTextRecognition": true,
        "searchIndexImageText": false, "searchMailboxConcurrency": 5, "fetchMode": "indexOnly"
    });
    let after = open(tmp.path()).rpc("mobile.prefs.set", values.clone()).unwrap();
    let restored = open(tmp.path()).rpc("mobile.prefs.get", json!({})).unwrap();
    for (key, value) in values.as_object().unwrap() {
        assert_eq!(after[key], *value, "{key}");
        assert_eq!(restored[key], *value, "{key}");
    }
}

#[test]
fn prefs_set_checks_every_value_and_changes_nothing_on_a_refusal() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let after = e.rpc("mobile.prefs.set", json!({ "theme": "dark", "sendDelay": 10, "swipeLeftAction": "flag" })).unwrap();
    assert_eq!((after["theme"].clone(), after["sendDelay"].clone(), after["swipeLeftAction"].clone()), (json!("dark"), json!(10), json!("flag")));
    for bad in [
        json!({ "theme": "neon" }),
        json!({ "sendDelay": 301 }),
        json!({ "sendDelay": "5" }),
        json!({ "swipeLeftAction": "purge" }),
        json!({ "searchMailboxConcurrency": 6 }),
        json!({ "searchMailboxConcurrency": 0 }),
        json!({ "searchIndexImageText": "yes" }),
        json!({ "fetchMode": "invalid" }),
        json!({ "nope": true }),
        json!({ "theme": "light", "markAsReadDelay": -1 }),
        json!({ "customDateFormat": "a\nb" }),
    ] {
        assert_eq!(e.rpc("mobile.prefs.set", bad.clone()).unwrap_err().code(), "INVALID", "{bad}");
    }
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap(), after, "a refused set changes nothing");
    // Engine::set_setting takes the same checks.
    assert!(e.set_setting("palette", "neon").is_err());
    e.set_setting("palette", "graphite").unwrap();
    e.set_setting("confirmBeforeDelete", "true").unwrap();
    assert!(e.set_setting("deleteAction", "sometimes").is_err());
    e.set_setting("deleteAction", "everywhere").unwrap();
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["deleteAction"], "everywhere");
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["palette"].clone(), p["confirmBeforeDelete"].clone()), (json!("graphite"), json!(true)));
}

#[test]
fn set_setting_takes_the_download_mode_through_the_preference_checks() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    assert!(e.set_setting("fetchMode", "hoarder").is_err(), "All mail without Premium");
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["fetchMode"], "keepRecent");
    e.set_setting("fetchMode", "onDemand").unwrap();
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["fetchMode"], "onDemand");
}

#[test]
fn every_import_applies_the_desktop_settings_as_they_are_now() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    // The tour already stored a language: the phone still has no desktop settings.
    e.rpc("mobile.settings.set", json!({ "language": "fr", "onboardingComplete": true })).unwrap();
    let r = import(&e, &code(vec![imap("ann@example.test")], Some(desk_settings())));
    assert_eq!(r["settingsApplied"], true);
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["theme"].clone(), p["palette"].clone()), (json!("light"), json!("teal")));
    assert_eq!((p["markAsReadMode"].clone(), p["markAsReadDelay"].clone()), (json!("delay"), json!(5)));
    assert_eq!(p["confirmBeforeDelete"], true);
    // Both apps use all five after-delete modes. The phone has archive and star swipes too.
    assert_eq!(p["afterDeleteSelect"], "previousUnread");
    assert_eq!((p["swipeLeftAction"].clone(), p["swipeRightAction"].clone()), (json!("archive"), json!("star")));
    assert_eq!((p["sendDelay"].clone(), p["holdExternalContent"].clone()), (json!(10), json!(false)));
    // Gravatar off on desktop is off on the phone: no lookup after setup.
    assert_eq!(p["gravatarEnabled"], false);
    assert_eq!((p["dateFormat"].clone(), p["timeFormat"].clone(), p["threadMode"].clone()), (json!("yyyy-MM-dd"), json!("24h"), json!("flat")));
    assert_eq!(p["templates"], json!([{ "name": "Thanks", "body": "Thank you!" }]));
    assert_eq!((p["viewStyle"].clone(), p["appIcon"].clone()), (json!("chat"), json!("teal")));
    assert_eq!((p["searchIndexBodies"].clone(), p["searchIndexAttachments"].clone()), (json!(false), json!(true)));
    assert!(p["desktopSettingsAppliedAt"].as_i64().unwrap() > 0);
    let s = e.rpc("mobile.settings.get", json!({})).unwrap();
    assert_eq!((s["language"].clone(), s["notificationPreview"].clone()), (json!("de"), json!(false)));
    // Never turned on by an import: that needs the system's permission.
    assert_eq!(s["notifications"], "off");

    // The user changes the phone; a later import makes it the desktop again, 1:1.
    e.rpc("mobile.prefs.set", json!({ "theme": "dark" })).unwrap();
    let mut other = desk_settings();
    other.palette = Some("graphite".into());
    other.send_delay = Some(30);
    let r = import(&e, &code(vec![imap("bob@example.test")], Some(other)));
    assert_eq!(r["settingsApplied"], true);
    let p2 = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p2["theme"].clone(), p2["palette"].clone(), p2["sendDelay"].clone()), (json!("light"), json!("graphite"), json!(30)));
    assert!(p2["desktopSettingsAppliedAt"].as_i64().unwrap() >= p["desktopSettingsAppliedAt"].as_i64().unwrap());
}

/// The Custom palette's colours, and any desktop setting the phone has under the same name
/// (`prefs`), each through the phone's own check; one the phone does not have or refuses is left
/// out, never the import.
#[test]
fn the_custom_palette_and_shared_prefs_arrive_by_their_desktop_names() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.palette = Some("custom".into());
    s.custom_palette = Some(json!({ "dark": { "seed": { "bg": "#101010", "accent": "#ff8800" } } }));
    s.prefs = Some(serde_json::from_value(json!({ "refreshInterval": 5, "listDensity": "compact", "noSuchPref": 1, "sendDelay": 999999 })).unwrap());
    let r = import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    assert_eq!(r["settingsApplied"], true);
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["palette"], "custom");
    assert_eq!(p["customPalette"], json!({ "dark": { "seed": { "bg": "#101010", "accent": "#ff8800" } } }));
    assert_eq!((p["refreshInterval"].clone(), p["listDensity"].clone()), (json!(5), json!("compact")));
    assert_eq!(p["sendDelay"], 10, "a refused value leaves the typed one");
    assert_eq!(p.get("noSuchPref"), None);
    // A custom palette the phone refuses leaves the phone's colours.
    let mut bad = desk_settings();
    bad.custom_palette = Some(json!({ "dark": { "seed": { "bg": "url(x)" } } }));
    import(&e, &code(vec![imap("bob@example.test")], Some(bad)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["customPalette"]["dark"]["seed"]["bg"], "#101010");
}

#[test]
fn an_import_without_settings_leaves_the_marker_unset() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let r = import(&e, &code(vec![imap("ann@example.test")], None));
    assert_eq!(r["settingsApplied"], false);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["desktopSettingsAppliedAt"], Value::Null);
    // so a later one with settings still applies them
    let r = import(&e, &code(vec![imap("bob@example.test")], Some(desk_settings())));
    assert_eq!(r["settingsApplied"], true);
}

#[test]
fn values_the_phone_does_not_take_are_left_out_not_the_import() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.palette = Some("neon".into());
    s.send_delay = Some(100_000);
    s.language = Some("klingon".into());
    s.date_format = Some("YYYY".into());
    let mut a = imap("ann@example.test");
    let mut st = acct_settings();
    st.send_as = Some("not an address".into());
    st.notifications.as_mut().unwrap().quiet_hours = Some(PhoneQuietHours { enabled: true, start: "25:00".into(), end: "07:00".into() });
    st.offline_window = Some("2y".into());
    a.settings = Some(st);
    let r = import(&e, &code(vec![a], Some(s)));
    assert_eq!(r["imported"], json!(["ann@example.test"]));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["palette"].clone(), p["sendDelay"].clone(), p["dateFormat"].clone()), (json!("blue"), json!(0), json!("auto")));
    assert_eq!(p["theme"], "light", "the rest still applies");
    assert_eq!(e.rpc("mobile.settings.get", json!({})).unwrap()["language"], Value::Null);
    let id = id_of(&e, "ann@example.test");
    let got = e.rpc("mobile.accountSettings.get", json!({ "accountId": id })).unwrap();
    assert_eq!((got["sendAs"].clone(), got["quietHours"].clone()), (json!(""), Value::Null));
    assert_eq!(got["signature"]["text"], "Ann");
    assert_eq!(raw(tmp.path(), &format!("acct.{id}.offlineWindow")), None);
}

/// Each account of the code takes the desktop's own settings, 1:1, whether the import added it
/// or it was here: hidden or shown, signature, aliases, notifications, offline window.
#[test]
fn account_settings_apply_to_every_account_of_the_code() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    import(&e, &code(vec![imap("ann@example.test")], None));
    let ann = id_of(&e, "ann@example.test");
    e.rpc("mobile.accountSettings.set", json!({ "accountId": ann, "values": { "notify": true } })).unwrap();

    let mut a = imap("ann@example.test");
    a.settings = Some(acct_settings());
    a.hidden = true;
    let mut b = imap("bob@example.test");
    b.display_name = "Bob Desk".into();
    b.settings = Some(acct_settings());
    let r = import(&e, &code(vec![a, b], None));
    assert_eq!((r["imported"].clone(), r["existing"].clone()), (json!(["bob@example.test"]), json!(["ann@example.test"])));

    for (id, hidden) in [(ann.clone(), true), (id_of(&e, "bob@example.test"), false)] {
        let got = e.rpc("mobile.accountSettings.get", json!({ "accountId": id })).unwrap();
        assert_eq!(got["hidden"], hidden);
        assert_eq!(got["signature"], json!({ "html": "<p>Ann</p>", "text": "Ann", "enabled": true }));
        assert_eq!(got["sendAs"], "ann@alias.test");
        assert_eq!(got["aliases"], json!([{ "address": "ann@alias.test", "name": "Ann A" }]));
        assert_eq!(got["sentFolder"], "Sent Items");
        assert_eq!((got["notify"].clone(), got["notifyFolders"].clone()), (json!(false), json!(["INBOX"])));
        assert_eq!(got["quietHours"], json!({ "enabled": true, "start": "22:00", "end": "07:00" }));
        assert!(!e.account_notifications_on(&id));
        assert_eq!(raw(tmp.path(), &format!("acct.{id}.offlineWindow")).as_deref(), Some("6m"));
    }
    let bob = id_of(&e, "bob@example.test");
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": bob })).unwrap()["displayName"], "Bob Desk");
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": ann })).unwrap()["displayName"], "Desk Name", "the desktop's name");

    // Shown again on the desktop: shown again on the phone.
    import(&e, &code(vec![imap("ann@example.test")], None));
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": ann })).unwrap()["hidden"], false);
}

fn add_row(dir: &Path, account: &str, uid: i64, date_ms: i64) {
    let c = Connection::open(dir.join("mobile.db")).unwrap();
    c.execute("INSERT OR IGNORE INTO folders (account_id, path, name, special_use) VALUES (?1, 'INBOX', 'INBOX', NULL)", [account]).unwrap();
    c.execute(
        "INSERT INTO messages
         (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
         VALUES (?1, 'INBOX', ?2, 's', 'S', 's@example.test', ?3, '', 0, 0, 0)",
        rusqlite::params![account, uid, date_ms],
    )
    .unwrap();
}

#[test]
fn a_hidden_account_leaves_the_lists_but_stays_an_account() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut hidden = imap("hid@example.test");
    hidden.hidden = true;
    import(&e, &code(vec![imap("ann@example.test"), hidden], None));
    let (ann, hid) = (id_of(&e, "ann@example.test"), id_of(&e, "hid@example.test"));
    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    let flags: Vec<(String, bool)> =
        list["accounts"].as_array().unwrap().iter().map(|a| (a["email"].as_str().unwrap().to_string(), a["hidden"].as_bool().unwrap())).collect();
    assert_eq!(flags, vec![("ann@example.test".to_string(), false), ("hid@example.test".to_string(), true)]);

    add_row(tmp.path(), &ann, 1, 100);
    add_row(tmp.path(), &hid, 1, 200);
    let page = e.rpc("mobile.messages.page", json!({ "scope": "allInboxes", "limit": 10 })).unwrap();
    let accounts: Vec<&str> = page["rows"].as_array().unwrap().iter().map(|r| r["accountId"].as_str().unwrap()).collect();
    assert_eq!(accounts, vec![ann.as_str()]);
    assert_eq!(page["total"], 1);

    // Shown again in Settings: back in All Inboxes.
    let got = e.rpc("mobile.accountSettings.set", json!({ "accountId": hid, "values": { "hidden": false } })).unwrap();
    assert_eq!(got["hidden"], false);
    let page = e.rpc("mobile.messages.page", json!({ "scope": "allInboxes", "limit": 10 })).unwrap();
    assert_eq!(page["rows"].as_array().unwrap().len(), 2);
}

#[test]
fn account_settings_set_checks_names_and_values() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    import(&e, &code(vec![imap("ann@example.test")], None));
    let id = id_of(&e, "ann@example.test");
    let defaults = e.rpc("mobile.accountSettings.get", json!({ "accountId": id })).unwrap();
    assert_eq!(defaults["displayName"], "Desk Name");
    assert_eq!((defaults["hidden"].clone(), defaults["notify"].clone(), defaults["sendAs"].clone()), (json!(false), json!(true), json!("")));
    for bad in [
        json!({ "offlineWindow": "all" }),
        json!({ "colour": "red" }),
        json!({ "hidden": "yes" }),
        json!({ "signature": { "html": 3 } }),
        json!({ "sendAs": "two words@x.test" }),
        json!({ "quietHours": { "enabled": true, "start": "7", "end": "08:00" } }),
        json!({ "displayName": "a\nb" }),
    ] {
        let err = e.rpc("mobile.accountSettings.set", json!({ "accountId": id, "values": bad })).unwrap_err();
        assert_eq!(err.code(), "INVALID", "{bad}");
    }
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": id })).unwrap(), defaults, "a refused set changes nothing");
    let got = e
        .rpc("mobile.accountSettings.set", json!({ "accountId": id, "values": { "displayName": " Ann  ", "signature": { "text": "-- Ann", "enabled": false } } }))
        .unwrap();
    assert_eq!(got["displayName"], "Ann");
    assert_eq!(got["signature"], json!({ "html": "", "text": "-- Ann", "enabled": false }));
    // The list shows the new name (compose's From name reads it there).
    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    assert_eq!(list["accounts"][0]["displayName"], "Ann");
    // Blank is the address; null clears back to the default.
    // Settings recommends a logo of up to 100 KB, kept in the signature as a data URL.
    let logo = format!("<img src=\"data:image/png;base64,{}\">", "A".repeat(100 * 1024 * 4 / 3));
    let got = e.rpc("mobile.accountSettings.set", json!({ "accountId": id, "values": { "signature": { "html": logo } } })).unwrap();
    assert_eq!(got["signature"]["html"], json!(logo));
    let got = e.rpc("mobile.accountSettings.set", json!({ "accountId": id, "values": { "displayName": "", "signature": null } })).unwrap();
    assert_eq!((got["displayName"].clone(), got["signature"].clone()), (json!("ann@example.test"), Value::Null));
    assert_eq!(e.rpc("mobile.accountSettings.get", json!({ "accountId": "nope" })).unwrap_err().code(), "INVALID");
}

#[test]
fn removing_an_account_forgets_its_settings() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut a = imap("ann@example.test");
    a.settings = Some(acct_settings());
    a.hidden = true;
    import(&e, &code(vec![a], None));
    let id = id_of(&e, "ann@example.test");
    assert!(raw(tmp.path(), &format!("acct.{id}.signature")).is_some());
    e.rpc("mobile.accounts.remove", json!({ "accountId": id })).unwrap();
    let left: i64 = Connection::open(tmp.path().join("mobile.db"))
        .unwrap()
        .query_row("SELECT COUNT(*) FROM settings WHERE key LIKE 'acct.%'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn the_viewer_quick_actions_default_to_the_old_toolbar_and_import_in_the_phone_vocabulary() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["quickActionsReader"], json!(["toggleRead", "flag", "move", "delete"]));
    let after = e.rpc("mobile.prefs.set", json!({ "quickActionsReader": ["reply", "delete"] })).unwrap();
    assert_eq!(after["quickActionsReader"], json!(["reply", "delete"]));
    assert_eq!(e.rpc("mobile.prefs.set", json!({ "quickActionsReader": "reply" })).unwrap_err().code(), "INVALID");

    // Gmail's reader set: archive and snooze have no phone action, the bar keeps the first four.
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.quick_actions_reader = Some(
        ["archive", "spam", "delete", "toggleRead", "move", "snooze", "reply", "replyAll", "forward"].map(String::from).to_vec(),
    );
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["quickActionsReader"], json!(["spam", "delete", "toggleRead", "move"]));

    // Star and unstar are the flag, the read pair is its toggle, every delete is delete: once each.
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.quick_actions_reader =
        Some(["star", "unstar", "markRead", "markUnread", "deleteServer", "export", "deleteEverywhere"].map(String::from).to_vec());
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["quickActionsReader"], json!(["flag", "toggleRead", "delete"]));

    // Nothing the phone has: its own bar stays.
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.quick_actions_reader = Some(["archive", "export", "source"].map(String::from).to_vec());
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["quickActionsReader"], json!(["toggleRead", "flag", "move", "delete"]));
}

#[test]
fn the_row_and_selection_quick_actions_are_an_object_pref_and_import_as_one() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    // Nothing set: the page's own defaults (desktop's, with the wheel for the row) apply.
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["quickActions"], json!({}));
    let cfg = json!({ "defaults": { "row": { "mode": "radial", "entries": [{ "id": "reply", "action": "reply" }] } } });
    let after = e.rpc("mobile.prefs.set", json!({ "quickActions": cfg })).unwrap();
    assert_eq!(after["quickActions"], cfg);
    for bad in [json!("row"), json!(["row"]), json!(3), json!({ "defaults": { "noise": "x".repeat(70_000) } })] {
        assert_eq!(e.rpc("mobile.prefs.set", json!({ "quickActions": bad })).unwrap_err().code(), "INVALID");
    }
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["quickActions"], cfg);

    // A desktop import carries it, the reader's list is untouched.
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.quick_actions = Some(cfg.clone());
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["quickActions"], cfg);
    assert_eq!(p["quickActionsReader"], json!(["toggleRead", "flag", "move", "delete"]));
}

#[test]
fn the_folder_icon_style_and_picks_are_prefs_and_import_keyed_to_the_phone_accounts() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["folderIconStyle"], json!("colorful"));
    assert_eq!(p["folderIconColors"], json!({}));
    let after = e.rpc("mobile.prefs.set", json!({ "folderIconStyle": "theme", "folderIconColors": { "a1|Work": "#ef4444" } })).unwrap();
    assert_eq!(after["folderIconStyle"], json!("theme"));
    assert_eq!(after["folderIconColors"], json!({ "a1|Work": "#ef4444" }));
    for bad in [json!({ "folderIconStyle": "rainbow" }), json!({ "folderIconColors": ["#ef4444"] }), json!({ "folderIconColors": "red" })] {
        assert_eq!(e.rpc("mobile.prefs.set", bad).unwrap_err().code(), "INVALID");
    }

    // A desktop import carries the style, and the picks of the accounts it added, under the
    // phone's own account ids; a pick of an unknown address or with a bad colour is dropped.
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.folder_icon_style = Some("theme".into());
    s.folder_icon_colors = Some(json!({
        "ann@example.test|Work": "#EF4444",
        "ann@example.test|Bad": "red",
        "gone@example.test|Work": "#00ff00",
    }));
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let id = id_of(&e, "ann@example.test");
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["folderIconStyle"], json!("theme"));
    assert_eq!(p["folderIconColors"], json!({ format!("{id}|Work"): "#ef4444" }));
}

#[test]
fn desktop_folder_colours_reach_accounts_already_on_the_phone() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    // The account is here first, from an import that carried no settings.
    import(&e, &code(vec![imap("ann@example.test")], None));
    let id = id_of(&e, "ann@example.test");
    let mut s = desk_settings();
    s.folder_icon_colors = Some(json!({
        "ANN@example.test|Work": "#EF4444",
        "gone@example.test|Work": "#00ff00",
    }));
    let r = import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    assert_eq!(r["imported"], json!([]), "{r}");
    assert_eq!(r["existing"], json!(["ann@example.test"]), "{r}");
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(p["folderIconColors"], json!({ format!("{id}|Work"): "#ef4444" }));
}

#[test]
fn an_oversized_map_of_picks_keeps_what_fits_instead_of_dropping_every_pick() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    let long: serde_json::Map<String, Value> =
        (0..300).map(|i| (format!("ann@example.test|{}{i:03}", "x".repeat(110)), json!("#ef4444"))).collect();
    s.folder_icon_colors = Some(Value::Object(long));
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    let picks = p["folderIconColors"].as_object().expect("an object");
    assert!(!picks.is_empty(), "an import never silently drops every pick");
    assert!(picks.len() < 300, "{}", picks.len());
    assert!(p["folderIconColors"].to_string().len() <= 32 * 1024);
}

/// Desktop's AI on an endpoint arrives as the phone's AI settings; never a key or a review (the
/// bundle has neither), and a loopback URL (the desktop's own computer) not at all.
#[test]
fn an_endpoint_ai_setup_arrives_and_a_loopback_one_does_not() {
    let ai = |url: &str| PhoneAiEndpoint {
        enabled: Some(true),
        endpoint_url: Some(url.into()),
        endpoint_model: Some("llama3".into()),
        skip_preview: Some(true),
        key: Some("sk-desk".into()),
    };
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.ai_endpoint = Some(ai(" https://ai.example.test/v1 "));
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!(
        (p["aiEnabled"].clone(), p["aiEndpointUrl"].clone(), p["aiEndpointModel"].clone(), p["aiSkipPreview"].clone()),
        (json!(true), json!("https://ai.example.test/v1"), json!("llama3"), json!(true))
    );
    assert_eq!(e.rpc("mobile.ai.status", json!({})).unwrap(), json!({ "hasKey": true, "reviewed": false }));
    assert!(!e.rpc("mobile.prefs.get", json!({})).unwrap().to_string().contains("sk-desk"));

    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut s = desk_settings();
    s.ai_endpoint = Some(ai("http://localhost:11434/v1"));
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
    assert_eq!((p["aiEnabled"].clone(), p["aiEndpointUrl"].clone()), (json!(false), json!("")));
    assert_eq!(e.rpc("mobile.ai.status", json!({})).unwrap()["hasKey"], false, "the key of this computer's own server came along");
}

#[test]
fn data_limits_and_contacts_arrive_and_a_second_code_doubles_none() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let mut a = imap("ann@example.test");
    a.settings = Some(PhoneAccountSettings {
        data_limits: Some(PhoneDataLimits { cap_enabled: Some(true), warn_enabled: Some(false), daily_down_limit_bytes: Some(5_000_000), daily_up_limit_bytes: Some(u64::MAX) }),
        ..PhoneAccountSettings::default()
    });
    let mut s = desk_settings();
    s.contacts = Some("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Bo\r\nEMAIL:bo@x.test\r\nNOTE:met\r\nX-MAILVAULT-VIP:1\r\nEND:VCARD\r\n".into());
    for _ in 0..2 {
        import(&e, &code(vec![a.clone()], Some(s.clone())));
        let got = e.rpc("mobile.dataUsage.get", json!({})).unwrap()["accounts"][0]["typed"].clone();
        assert_eq!((got["dailyDownLimitBytes"].clone(), got["dailyUpLimitBytes"].clone()), (json!(5_000_000), Value::Null));
        let people = e.rpc("mobile.people.list", json!({})).unwrap();
        assert_eq!((people["total"].clone(), people["people"][0]["displayName"].clone(), people["people"][0]["vip"].clone()), (json!(1), json!("Bo"), json!(true)));
    }
    let shown = e.rpc("mobile.dataUsage.get", json!({})).unwrap()["accounts"][0]["limits"].clone();
    assert_eq!((shown["capEnabled"].clone(), shown["warnEnabled"].clone()), (json!(true), json!(false)));
}

#[test]
fn bookmarks_and_histories_join_the_phones_own_and_privacy_only_turns_on() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let graph = || {
        let mut a = imap("out@example.test");
        (a.kind, a.auth, a.provider) = (PhoneKind::Graph, PhoneAuth::OAuth2, Some("microsoft".into()));
        (a.password, a.refresh, a.smtp_host) = (None, Some("r".into()), None);
        a
    };
    let accounts = || vec![imap("ann@example.test"), graph()];
    import(&e, &code(accounts(), None));
    let (ann, out) = (id_of(&e, "ann@example.test"), id_of(&e, "out@example.test"));
    let mine = json!({ "accountId": ann, "mailbox": "INBOX", "uid": 3, "keptAt": 1, "messageId": null, "subject": "", "sender": {} });
    e.rpc("mobile.prefs.set", json!({
        "searchHistory": ["old"],
        "sharedSettings": {
            "mailvault-keep": { "state": { "items": [mine], "dock": { "side": "left", "top": 0.2 } }, "version": 0 },
            "mailvault-focus": { "state": { "durationMin": 25, "scene": "sea", "endsAt": 77 }, "version": 0 },
        },
    })).unwrap();
    let mark = |email: &str, uid: u32, mid: &str| json!({ "email": email, "mailbox": "INBOX", "uid": uid, "keptAt": 5, "messageId": mid, "subject": "S", "sender": { "name": "B", "address": "" } });
    let mut s = desk_settings();
    s.shared = json!({
        "bookmarks": [mark("Ann@example.test", 9, "<a@x>"), mark("ann@example.test", 3, "<dup@x>"), mark("out@example.test", 9, "<g@x>"), mark("gone@example.test", 1, "<n@x>")],
        "focus": { "durationMin": 50, "scene": "town" }, "privacyMode": true, "searchHistory": ["invoice", "old"],
        "filterUsageHistory": [{ "type": "sender", "value": "bo", "timestamp": 1 }, { "bad": 1 }],
        "lastComposeIdentity": { "email": "ann@example.test", "address": "me@alias.test" },
    }).as_object().cloned();
    for _ in 0..2 {
        import(&e, &code(accounts(), Some(s.clone())));
        let p = e.rpc("mobile.prefs.get", json!({})).unwrap();
        let shared = &p["sharedSettings"];
        let keep = &shared["mailvault-keep"]["state"];
        let got: Vec<_> = keep["items"].as_array().unwrap().iter().map(|i| (i["accountId"].clone(), i["uid"].clone(), i["elsewhere"].clone())).collect();
        // Outlook's uids are each device's own: a stand-in until the page finds the message.
        assert_eq!(got, vec![(json!(ann), json!(3), Value::Null), (json!(ann), json!(9), Value::Null), (json!(out), json!(4_000_000_000u64), json!(true))]);
        assert_eq!(keep["dock"]["side"], "left");
        assert_eq!(shared["mailvault-focus"]["state"], json!({ "durationMin": 50, "scene": "town", "endsAt": 77 }));
        assert_eq!(shared["mailvault-privacy"]["state"]["enabled"], true);
        assert_eq!(shared["lastComposeIdentity"], json!({ "accountId": ann, "address": "me@alias.test" }));
        assert_eq!(p["searchHistory"], json!(["invoice", "old"]));
        assert_eq!(p["filterUsageHistory"], json!([{ "type": "sender", "value": "bo", "timestamp": 1 }]));
    }
    // A computer with none of them changes none.
    let before = e.rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"].clone();
    s.shared = json!({ "bookmarks": [], "searchHistory": [] }).as_object().cloned();
    import(&e, &code(accounts(), Some(s)));
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"], before);
}

#[test]
fn a_message_is_found_by_its_message_id() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    import(&e, &code(vec![imap("ann@example.test")], None));
    let ann = id_of(&e, "ann@example.test");
    add_row(tmp.path(), &ann, 7, 1);
    Connection::open(tmp.path().join("mobile.db")).unwrap().execute("UPDATE messages SET message_id = '<m@x>'", []).unwrap();
    let find = |mid: &str| e.rpc("mobile.messages.find", json!({ "accountId": ann, "messageId": mid })).unwrap()["found"].clone();
    assert_eq!(find("m@x"), json!([{ "folder": "INBOX", "uid": 7 }]));
    assert_eq!((find("<other@x>"), find("")), (json!([]), json!([])));
}

#[test]
fn an_alias_signature_removed_aliases_and_the_account_picture_arrive() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let picture = "data:image/png;base64,iVBORw0KGgo=";
    let mut a = imap("ann@example.test");
    a.settings = Some(PhoneAccountSettings {
        aliases: Some(vec![PhoneAlias {
            address: "ann@alias.test".into(),
            name: "Ann A".into(),
            source: Some("manual".into()),
            signature: Some(PhoneAliasSignature { html: "<i>A</i>".into(), text: "A".into() }),
        }]),
        dismissed_aliases: Some(vec!["old@alias.test".into()]),
        image: Some(picture.into()),
        ..PhoneAccountSettings::default()
    });
    import(&e, &code(vec![a], None));
    let got = e.rpc("mobile.accountSettings.get", json!({ "accountId": id_of(&e, "ann@example.test") })).unwrap();
    assert_eq!(got["aliases"], json!([{ "address": "ann@alias.test", "name": "Ann A", "source": "manual", "signature": { "html": "<i>A</i>", "text": "A" } }]));
    assert_eq!(got["dismissedAliases"], json!(["old@alias.test"]));
    assert_eq!(got["image"], picture);
}

#[test]
fn the_shared_choices_arrive_under_the_phones_account_ids() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    import(&e, &code(vec![imap("ann@example.test"), imap("solo@example.test")], None));
    let (ann, solo) = (id_of(&e, "ann@example.test"), id_of(&e, "solo@example.test"));
    let shared = |e: &Engine| e.rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"].clone();
    e.rpc("mobile.prefs.set", json!({ "sharedSettings": {
        "autoSaveInterval": 60, "listPaneSize": 500, "mailvault-keep": { "items": [] },
        "pinnedFolders": { ann.clone(): ["Old"], solo.clone(): ["Mine"] }, "notesHiddenAccounts": { ann.clone(): true, solo.clone(): true },
    } })).unwrap();

    let mut s = desk_settings();
    s.shared = json!({
        "autoSaveInterval": null, "defaultSignatureEnabled": false, "keyboardShortcuts": { "reply": "x" }, "customCategories": ["Bills"],
        "pinnedFolders": { "Ann@example.test": ["Work"], "gone@example.test": ["X"] },
        "notesHiddenAccounts": null,
        "foldedAccounts": { "__unified": true, "ann@example.test": false },
        // Not the import's to set, or of another shape: left out.
        "listPaneSize": 1, "mailvault-keep": { "items": [1] }, "spellcheckEnabled": "no", "madeUp": true,
    }).as_object().cloned();
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    assert_eq!(shared(&e), json!({
        "defaultSignatureEnabled": false, "keyboardShortcuts": { "reply": "x" }, "customCategories": ["Bills"],
        "pinnedFolders": { ann.clone(): ["Work"], solo.clone(): ["Mine"] }, "notesHiddenAccounts": { solo: true },
        "foldedAccounts": { "__unified": true, ann: false },
        "listPaneSize": 500, "mailvault-keep": { "items": [] },
    }));

    // A code without them (an older desktop) changes none.
    let before = shared(&e);
    import(&e, &code(vec![imap("ann@example.test")], Some(desk_settings())));
    assert_eq!(shared(&e), before);
}

#[test]
fn quick_actions_set_for_one_account_arrive_under_its_phone_id() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let scope = |account: Value| json!(["mailbox", account, "INBOX", "list", "all", null]).to_string();
    let row = json!({ "row": { "mode": "radial", "entries": [] } });
    let mut s = desk_settings();
    s.quick_actions = Some(json!({
        "overrides": { scope(json!("ann@example.test")): row, scope(json!("gone@example.test")): row, scope(Value::Null): row },
        "styleLinks": { "global": false, "overrides": { scope(json!("ann@example.test")): true, scope(json!("gone@example.test")): true } },
    }));
    import(&e, &code(vec![imap("ann@example.test")], Some(s)));
    let ann = id_of(&e, "ann@example.test");
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["quickActions"], json!({
        "overrides": { scope(json!(ann)): row, scope(Value::Null): row },
        "styleLinks": { "global": false, "overrides": { scope(json!(ann)): true } },
    }));
}

/// The phone's own account order (Customize Sidebar) gives way to the desktop's.
#[test]
fn an_import_takes_the_desktop_order_over_one_set_on_the_phone() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    import(&e, &code(vec![imap("ann@example.test"), imap("bob@example.test")], None));
    e.rpc("mobile.prefs.set", json!({ "accountOrder": [id_of(&e, "bob@example.test"), id_of(&e, "ann@example.test")] })).unwrap();
    import(&e, &code(vec![imap("ann@example.test"), imap("bob@example.test")], None));
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["accountOrder"], json!([]));
}

#[test]
fn a_snooze_swipe_is_kept_and_comes_over_from_the_desktop() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let p = e.rpc("mobile.prefs.set", json!({ "swipeLeftAction": "snooze" })).unwrap();
    assert_eq!(p["swipeLeftAction"], "snooze");
    let desk = PhoneSettings { swipe_right_action: Some("snooze".into()), ..desk_settings() };
    import(&e, &code(vec![imap("ann@example.test")], Some(desk)));
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["swipeRightAction"], "snooze");
}
