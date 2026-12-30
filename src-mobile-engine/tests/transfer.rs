//! `mobile.transfer.import`: the phone's half of "Set up the mobile app". A code the desktop sealed
//! (core's `transfer::phone`, cheap key derivation here) becomes account rows and secrets, with no
//! sign-in; sync surfaces a problem later through the usual banners.

use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};
use mailvault_core::transfer::phone::{frames, seal_with, PhoneAccount, PhoneAuth, PhoneBundle, PhoneKind, MAX_FRAME_CHARS};
use mailvault_mobile_engine::{Credential, Engine, MemorySecrets, SecretStore};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::Arc;

const PW: &str = "twelve-chars-or-more";
const CHEAP: Params = Params { m_kib: MIN_M_KIB, t: 1, p: 1 };

fn engine(dir: &std::path::Path) -> (Engine, Arc<MemorySecrets>) {
    let secrets = Arc::new(MemorySecrets::default());
    let e = Engine::open(dir, &dir.join("cache"), secrets.clone()).unwrap();
    (e, secrets)
}

fn account(email: &str, kind: PhoneKind, auth: PhoneAuth) -> PhoneAccount {
    PhoneAccount {
        email: email.into(),
        display_name: String::new(),
        kind,
        auth,
        provider: None,
        imap_host: None,
        imap_port: None,
        security: None,
        smtp_host: None,
        smtp_port: None,
        smtp_security: None,
        jmap_url: None,
        login: None,
        password: None,
        refresh: None,
        client_id: None,
        color: None,
        order: None,
        hidden: false,
        settings: None,
    }
}

/// `imap(email)` as the desktop lists it: at `order`, in `color`.
fn shown(email: &str, color: &str, order: u32) -> PhoneAccount {
    let mut a = imap(email);
    a.color = Some(color.into());
    a.order = Some(order);
    a
}

/// An account added on the phone itself (no desktop color or order), `created_ms` after the rest.
fn phone_only(dir: &std::path::Path, id: &str, email: &str, created_ms: i64) {
    Connection::open(dir.join("mobile.db"))
        .unwrap()
        .execute(
            "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
             VALUES (?1, ?2, ?2, 'imap.phone.test', 993, 'ssl', ?3)",
            rusqlite::params![id, email, created_ms],
        )
        .unwrap();
}

/// `mobile.accounts.list` as (email, color) in list order.
fn listed(e: &Engine) -> Vec<(String, Option<String>)> {
    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    list["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| (a["email"].as_str().unwrap().to_string(), a["color"].as_str().map(str::to_string)))
        .collect()
}

fn pair(email: &str, color: Option<&str>) -> (String, Option<String>) {
    (email.to_string(), color.map(str::to_string))
}

fn imap(email: &str) -> PhoneAccount {
    let mut a = account(email, PhoneKind::Imap, PhoneAuth::Password);
    a.display_name = "Ann Example".into();
    a.imap_host = Some("imap.example.test".into());
    a.imap_port = Some(993);
    a.security = Some("ssl".into());
    a.smtp_host = Some("smtp.example.test".into());
    a.smtp_port = Some(587);
    a.smtp_security = Some("starttls".into());
    a.password = Some("imap-secret-1".into());
    a
}

fn google(email: &str) -> PhoneAccount {
    let mut a = account(email, PhoneKind::Imap, PhoneAuth::OAuth2);
    a.provider = Some("google".into());
    a.imap_host = Some("imap.gmail.com".into());
    a.imap_port = Some(993);
    a.security = Some("ssl".into());
    a.smtp_host = Some("smtp.gmail.com".into());
    a.smtp_port = Some(587);
    a.smtp_security = Some("starttls".into());
    a.refresh = Some("google-refresh-1".into());
    a.client_id = Some("desktop-client.apps.googleusercontent.com".into());
    a
}

fn graph(email: &str) -> PhoneAccount {
    let mut a = account(email, PhoneKind::Graph, PhoneAuth::OAuth2);
    a.provider = Some("microsoft".into());
    a.refresh = Some("ms-refresh-1".into());
    a.client_id = Some("ms-client".into());
    a
}

fn jmap(email: &str, auth: PhoneAuth) -> PhoneAccount {
    let mut a = account(email, PhoneKind::Jmap, auth);
    a.jmap_url = Some("https://api.fastmail.test/jmap/session".into());
    a.password = Some("jmap-token-1".into());
    a
}

/// The frame texts the desktop shows for `accounts`, sealed with `password`.
fn code(password: &str, accounts: Vec<PhoneAccount>) -> Vec<String> {
    let bundle = PhoneBundle { v: 1, accounts, settings: None, tags: None, fields: None, views: None, auto_tags: None, groups: None, billing: None, lessons: None };
    let sealed = seal_with(password, &bundle, CHEAP).unwrap();
    frames(&sealed, MAX_FRAME_CHARS).unwrap()
}

fn import(e: &Engine, frames: &[String], password: &str) -> Value {
    e.rpc("mobile.transfer.import", json!({ "frames": frames, "password": password })).unwrap()
}

struct Row {
    id: String,
    display_name: String,
    imap_host: String,
    imap_port: i64,
    security: String,
    smtp: (Option<String>, Option<i64>, Option<String>),
    kind: String,
    auth: String,
    provider: Option<String>,
    jmap_url: Option<String>,
    needs_auth: i64,
}

fn row(dir: &std::path::Path, email: &str) -> Row {
    Connection::open(dir.join("mobile.db"))
        .unwrap()
        .query_row(
            "SELECT id, display_name, imap_host, imap_port, security, smtp_host, smtp_port, smtp_security, kind, auth, provider, jmap_url, needs_auth
             FROM accounts WHERE email = ?1",
            [email],
            |r| {
                Ok(Row {
                    id: r.get(0)?,
                    display_name: r.get(1)?,
                    imap_host: r.get(2)?,
                    imap_port: r.get(3)?,
                    security: r.get(4)?,
                    smtp: (r.get(5)?, r.get(6)?, r.get(7)?),
                    kind: r.get(8)?,
                    auth: r.get(9)?,
                    provider: r.get(10)?,
                    jmap_url: r.get(11)?,
                    needs_auth: r.get(12)?,
                })
            },
        )
        .unwrap()
}

fn count(dir: &std::path::Path) -> i64 {
    Connection::open(dir.join("mobile.db")).unwrap().query_row("SELECT count(*) FROM accounts", [], |r| r.get(0)).unwrap()
}

fn cred(secrets: &MemorySecrets, id: &str) -> Credential {
    Credential::parse(&secrets.get(id).unwrap().expect("a secret is stored"))
}

#[test]
fn an_imap_password_account_gets_its_row_and_secret() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, secrets) = engine(tmp.path());
    let reply = import(&e, &code(PW, vec![imap("ann@example.test")]), PW);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["imported"], json!(["ann@example.test"]));
    assert_eq!(reply["existing"], json!([]));
    assert_eq!(reply["skipped"], json!([]));

    let r = row(tmp.path(), "ann@example.test");
    assert!(r.id.starts_with("acc_"));
    assert_eq!((r.kind.as_str(), r.auth.as_str(), r.provider), ("imap", "password", None));
    assert_eq!((r.imap_host.as_str(), r.imap_port, r.security.as_str()), ("imap.example.test", 993, "ssl"));
    assert_eq!(r.smtp, (Some("smtp.example.test".into()), Some(587), Some("starttls".into())));
    assert_eq!(r.display_name, "Ann Example");
    assert_eq!(r.needs_auth, 0);
    let c = cred(&secrets, &r.id);
    assert_eq!(c.password.as_deref(), Some("imap-secret-1"));
    assert!(c.refresh.is_none());

    // It is listed like any added account.
    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    assert_eq!(list["accounts"][0]["email"], "ann@example.test");
    assert_eq!(list["accounts"][0]["oauth"], false);
}

#[test]
fn an_oauth_account_carries_its_refresh_token_and_client_id() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, secrets) = engine(tmp.path());
    let reply = import(&e, &code(PW, vec![google("g@gmail.test"), graph("m@outlook.test")]), PW);
    assert_eq!(reply["imported"], json!(["g@gmail.test", "m@outlook.test"]), "{reply}");

    let g = row(tmp.path(), "g@gmail.test");
    assert_eq!((g.kind.as_str(), g.auth.as_str(), g.provider.as_deref()), ("imap", "oauth2", Some("google")));
    assert_eq!((g.imap_host.as_str(), g.imap_port, g.security.as_str()), ("imap.gmail.com", 993, "ssl"));
    assert_eq!(g.smtp, (Some("smtp.gmail.com".into()), Some(587), Some("starttls".into())));
    assert_eq!(g.display_name, "g@gmail.test", "no name: the address");
    let c = cred(&secrets, &g.id);
    assert_eq!(c.refresh.as_deref(), Some("google-refresh-1"));
    assert_eq!(c.client_id.as_deref(), Some("desktop-client.apps.googleusercontent.com"));
    // No access token: the first sync refreshes one.
    assert!(c.access.is_none() && c.expires_ms.is_none() && c.password.is_none());

    let m = row(tmp.path(), "m@outlook.test");
    assert_eq!((m.kind.as_str(), m.auth.as_str(), m.provider.as_deref()), ("graph", "oauth2", Some("microsoft")));
    // The column is required; Graph needs no host (same as a Microsoft sign-in).
    assert_eq!((m.imap_host.as_str(), m.imap_port, m.security.as_str()), ("outlook.office365.com", 993, "ssl"));
    assert_eq!(m.smtp, (None, None, None));
    let c = cred(&secrets, &m.id);
    assert_eq!((c.refresh.as_deref(), c.client_id.as_deref()), (Some("ms-refresh-1"), Some("ms-client")));

    let list = e.rpc("mobile.accounts.list", json!({})).unwrap();
    assert!(list["accounts"].as_array().unwrap().iter().all(|a| a["oauth"] == true && a["needsAuth"] == false), "{list}");
}

#[test]
fn a_jmap_account_keeps_its_session_url_and_auth() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, secrets) = engine(tmp.path());
    let mut named = jmap("b@fastmail.test", PhoneAuth::Password);
    named.login = Some("bee".into());
    let reply = import(&e, &code(PW, vec![jmap("t@fastmail.test", PhoneAuth::Bearer), named]), PW);
    assert_eq!(reply["imported"], json!(["t@fastmail.test", "b@fastmail.test"]), "{reply}");

    let t = row(tmp.path(), "t@fastmail.test");
    assert_eq!((t.kind.as_str(), t.auth.as_str()), ("jmap", "bearer"));
    assert_eq!(t.jmap_url.as_deref(), Some("https://api.fastmail.test/jmap/session"));
    assert_eq!((t.imap_host.as_str(), t.imap_port, t.security.as_str()), ("api.fastmail.test", 443, "ssl"));
    assert_eq!(cred(&secrets, &t.id).password.as_deref(), Some("jmap-token-1"));
    assert_eq!(row(tmp.path(), "b@fastmail.test").auth, "password");
}

#[test]
fn an_address_already_here_is_existing_and_left_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, secrets) = engine(tmp.path());
    assert_eq!(import(&e, &code(PW, vec![imap("ann@example.test")]), PW)["ok"], true);
    let first = row(tmp.path(), "ann@example.test").id;

    let mut again = imap("ANN@example.test");
    again.password = Some("a-newer-password".into());
    let reply = import(&e, &code(PW, vec![again, imap("bob@example.test"), imap("bob@example.test")]), PW);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["imported"], json!(["bob@example.test"]));
    assert_eq!(reply["existing"], json!(["ANN@example.test", "bob@example.test"]));
    assert_eq!(count(tmp.path()), 2);
    assert_eq!(cred(&secrets, &first).password.as_deref(), Some("imap-secret-1"), "the stored secret is untouched");
}

#[test]
fn imported_accounts_take_the_desktop_order_and_colors() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    // The bundle's list order is not the desktop order: `order` is.
    let reply = import(&e, &code(PW, vec![shown("zed@example.test", "#ec4899", 1), shown("amy@example.test", "#14B8A6", 0)]), PW);
    assert_eq!(reply["imported"], json!(["zed@example.test", "amy@example.test"]), "{reply}");
    assert_eq!(listed(&e), vec![pair("amy@example.test", Some("#14b8a6")), pair("zed@example.test", Some("#ec4899"))]);
}

/// An address with a non-ASCII capital (SQLite's NOCASE folds ASCII only) still takes its
/// desktop position and color, and a phone-only account still follows the bundle's.
#[test]
fn a_non_ascii_capital_address_takes_the_desktop_order_and_color() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    phone_only(tmp.path(), "acc_phone", "phone@phone.test", 1);
    let reply = import(&e, &code(PW, vec![shown("Ünal@example.test", "#ec4899", 1), shown("amy@example.test", "#14B8A6", 0)]), PW);
    assert_eq!(reply["imported"], json!(["Ünal@example.test", "amy@example.test"]), "{reply}");
    assert_eq!(
        listed(&e),
        vec![pair("amy@example.test", Some("#14b8a6")), pair("Ünal@example.test", Some("#ec4899")), pair("phone@phone.test", None)]
    );
}

#[test]
fn an_existing_account_takes_the_desktop_color_and_order_and_phone_only_ones_follow() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, secrets) = engine(tmp.path());
    assert_eq!(import(&e, &code(PW, vec![imap("ann@example.test")]), PW)["ok"], true);
    let ann = row(tmp.path(), "ann@example.test").id;
    // Added on the phone, in this order: older, then newer.
    phone_only(tmp.path(), "acc_older", "older@phone.test", 1);
    phone_only(tmp.path(), "acc_newer", "newer@phone.test", i64::MAX);

    let mut again = shown("ANN@example.test", "#8b5cf6", 1);
    again.password = Some("a-newer-password".into());
    let reply = import(&e, &code(PW, vec![again, shown("bob@example.test", "#84cc16", 0)]), PW);
    assert_eq!(reply["imported"], json!(["bob@example.test"]), "{reply}");
    assert_eq!(reply["existing"], json!(["ANN@example.test"]));
    assert_eq!(
        listed(&e),
        vec![
            pair("bob@example.test", Some("#84cc16")),
            pair("ann@example.test", Some("#8b5cf6")),
            pair("older@phone.test", None),
            pair("newer@phone.test", None),
        ]
    );
    assert_eq!(cred(&secrets, &ann).password.as_deref(), Some("imap-secret-1"), "the stored secret is untouched");
}

#[test]
fn a_color_that_is_not_hex_is_dropped_and_the_account_kept() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let reply = import(&e, &code(PW, vec![shown("ann@example.test", "red; background:url(https://x.test/)", 0)]), PW);
    assert_eq!(reply["imported"], json!(["ann@example.test"]), "{reply}");
    assert_eq!(listed(&e), vec![pair("ann@example.test", None)]);
}

#[test]
fn a_wrong_password_writes_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let reply = import(&e, &code(PW, vec![imap("ann@example.test")]), "another-twelve-chars");
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["code"], "BAD_PASSWORD");
    assert_eq!(count(tmp.path()), 0);
}

#[test]
fn a_short_password_is_refused_before_any_work() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let reply = import(&e, &code(PW, vec![imap("ann@example.test")]), "short-pw");
    assert_eq!((reply["ok"].clone(), reply["code"].clone()), (json!(false), json!("PASSWORD_SHORT")));
    assert_eq!(count(tmp.path()), 0);
}

#[test]
fn damaged_or_missing_frames_are_invalid() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let mut good = code(PW, vec![imap("ann@example.test")]);

    for frames in [vec!["not a frame".to_string()], vec![], vec!["MVQR1:0000000g:1/1:AAAA".to_string()]] {
        let reply = import(&e, &frames, PW);
        assert_eq!((reply["ok"].clone(), reply["code"].clone()), (json!(false), json!("INVALID")), "{frames:?}");
    }
    // A code with a part missing.
    let one = good.remove(0);
    assert!(good.is_empty() && one.contains(":1/1:"), "one account fits one frame");
    let partial = one.replacen(":1/1:", ":1/2:", 1);
    let reply = import(&e, &[partial], PW);
    assert_eq!(reply["code"], "INVALID", "{reply}");
    assert_eq!(count(tmp.path()), 0);
}

#[test]
fn bad_params_name_the_field_never_the_value() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    for params in [json!({ "frames": ["x"], "password": 123456789012345_u64 }), json!({ "frames": "MVQR1:secret", "password": PW }), json!(null)] {
        let reply = e.rpc("mobile.transfer.import", params.clone()).unwrap();
        assert_eq!(reply["code"], "INVALID", "{params}");
        let text = reply.to_string();
        assert!(!text.contains("123456789012345") && !text.contains("MVQR1:secret"), "{text}");
    }
    let reply = import(&e, &code(PW, vec![imap("ann@example.test")]), "wrong-password-here");
    assert!(!reply.to_string().contains("wrong-password-here"));
}

#[test]
fn an_account_the_phone_cannot_store_is_skipped_and_the_rest_imported() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let mut no_host = imap("nohost@example.test");
    no_host.imap_host = Some("  ".into());
    let mut http = jmap("http@example.test", PhoneAuth::Bearer);
    http.jmap_url = Some("http://jmap.example.test/session".into());
    let mut no_secret = google("nosecret@gmail.test");
    no_secret.refresh = None;
    let mut no_smtp = imap("nosmtp@example.test");
    no_smtp.smtp_host = None;
    no_smtp.smtp_port = None;
    no_smtp.smtp_security = None;
    let reply = import(&e, &code(PW, vec![no_host, http, no_secret, imap("ok@example.test"), no_smtp]), PW);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["imported"], json!(["ok@example.test", "nosmtp@example.test"]));
    assert_eq!(
        reply["skipped"],
        json!([
            { "email": "nohost@example.test", "reason": "invalid" },
            { "email": "http@example.test", "reason": "invalid" },
            { "email": "nosecret@gmail.test", "reason": "no-secret" },
        ])
    );
    // No SMTP server on the desktop: none here either (sending says so), never a guessed host.
    assert_eq!(row(tmp.path(), "nosmtp@example.test").smtp, (None, None, None));
}

#[test]
fn a_repeat_whose_first_copy_was_skipped_is_not_existing() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let mut bad = imap("cara@example.test");
    bad.imap_host = None;
    let mut bad_too = imap("dan@example.test");
    bad_too.imap_host = None;
    let reply = import(&e, &code(PW, vec![bad, imap("cara@example.test"), bad_too.clone(), bad_too]), PW);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["imported"], json!(["cara@example.test"]));
    assert_eq!(reply["existing"], json!([]));
    // cara got in from its second copy, so it is not reported skipped; dan is named once.
    assert_eq!(reply["skipped"], json!([{ "email": "dan@example.test", "reason": "invalid" }]));
}

/// The desktop's tags come with the code: every tag, and each assignment on an account of the code
/// by the desktop's key, so the phone's own row of that message carries it. A desktop uid key goes
/// to an IMAP account only. An older code (no tags) imports as before, with `tags: null`.
#[test]
fn an_import_brings_the_desktop_tags_and_their_assignments() {
    use mailvault_core::transfer::phone::{PhoneTag, PhoneTagged, PhoneTags};
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    // An older desktop's code.
    let plain = import(&e, &code(PW, vec![imap("old@example.test")]), PW);
    assert_eq!(plain["ok"], true, "{plain}");
    assert_eq!(plain["tags"], Value::Null);

    let tags = PhoneTags {
        list: vec![PhoneTag { name: "Work".into(), color: "#AABBCC".into() }, PhoneTag { name: "Bad color".into(), color: "url(x)".into() }],
        assigned: vec![
            PhoneTagged { email: "Ann@Example.test".into(), tag: 0, keys: vec!["one@x".into(), "u:INBOX:7".into()] },
            PhoneTagged { email: "o@outlook.test".into(), tag: 1, keys: vec!["two@x".into(), "u:INBOX:3".into()] },
            PhoneTagged { email: "not-in-the-code@example.test".into(), tag: 0, keys: vec!["three@x".into()] },
        ],
    };
    let bundle = PhoneBundle { v: 1, accounts: vec![imap("ann@example.test"), graph("o@outlook.test")], settings: None, tags: Some(tags), fields: None, views: None, auto_tags: None, groups: None, billing: None, lessons: None };
    let frames = frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap();
    let r = import(&e, &frames, PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["tags"], json!({ "tags": 2, "assigned": 3 }), "the Graph account's uid key is dropped");

    let listed = e.rpc("mobile.tags.list", json!({})).unwrap()["tags"].clone();
    assert_eq!(listed[0]["name"], "Work");
    assert_eq!(listed[0]["color"], "#aabbcc");
    assert_eq!(listed[1]["color"], "", "a color that is not #rrggbb is left out");

    // The phone's own rows of those messages carry the tags.
    let ann = e.rpc("mobile.accounts.list", json!({})).unwrap()["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["email"] == "ann@example.test")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    for (uid, mid) in [(1, "<one@x>"), (7, "")] {
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
             VALUES (?1, 'INBOX', ?2, 's', 'S', 's@x', 1, '', 0, 0, 0, ?3)",
            rusqlite::params![ann, uid, mid],
        )
        .unwrap();
    }
    let got = e
        .rpc("mobile.tags.forMessages", json!({ "items": [{ "accountId": ann, "folder": "INBOX", "uid": 1 }, { "accountId": ann, "folder": "INBOX", "uid": 7 }] }))
        .unwrap();
    let work = listed[0]["id"].clone();
    assert_eq!(got["tags"], json!([[work.clone()], [work]]));

    // The same code again changes nothing.
    let again = import(&e, &frames, PW);
    assert_eq!(again["tags"], json!({ "tags": 2, "assigned": 3 }));
    assert_eq!(e.rpc("mobile.tags.list", json!({})).unwrap()["tags"].as_array().unwrap().len(), 2);
}

/// The desktop's custom fields come with the code: the shared ones and those of an account of the
/// code, under the desktop's ids, with each value that fits its field by the desktop's key. A
/// field the phone already has by name in that scope is kept, the desktop's mapped onto it. An
/// older code (no fields) imports as before, with `fields: null`; a malformed block loses only
/// the fields.
#[test]
fn an_import_brings_the_desktop_fields_and_their_values() {
    use mailvault_core::app_db::fields::FieldOption;
    use mailvault_core::transfer::phone::{PhoneField, PhoneFieldValues, PhoneFields};
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let plain = import(&e, &code(PW, vec![imap("old@example.test")]), PW);
    assert_eq!(plain["fields"], Value::Null, "{plain}");

    let option = |id: &str, color: &str| FieldOption { id: id.into(), label: id.to_uppercase(), color: color.into() };
    let fields = PhoneFields {
        list: vec![
            PhoneField { id: "g1".into(), email: None, name: "Owner".into(), kind: "text".into(), options: vec![] },
            PhoneField { id: "f1".into(), email: Some("Ann@Example.test".into()), name: "Priority".into(), kind: "select".into(),
                options: vec![option("hi", "#AA0000"), option("lo", "url(x)")] },
            PhoneField { id: "f2".into(), email: Some("not-in-the-code@example.test".into()), name: "Gone".into(), kind: "text".into(), options: vec![] },
            PhoneField { id: "f3".into(), email: None, name: "Stars".into(), kind: "rating".into(), options: vec![] },
        ],
        values: vec![
            PhoneFieldValues { email: "ann@example.test".into(), field: 1, values: vec![("one@x".into(), json!("hi")), ("two@x".into(), json!("nope")), ("u:INBOX:7".into(), json!("lo"))] },
            PhoneFieldValues { email: "o@outlook.test".into(), field: 0, values: vec![("two@x".into(), json!("Bo")), ("u:INBOX:3".into(), json!("Cy"))] },
            PhoneFieldValues { email: "o@outlook.test".into(), field: 1, values: vec![("two@x".into(), json!("hi"))] },
        ],
    };
    let bundle = PhoneBundle { v: 1, accounts: vec![imap("ann@example.test"), graph("o@outlook.test")], settings: None, tags: None, fields: Some(fields), views: None, auto_tags: None, groups: None, billing: None, lessons: None };
    let frames = frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap();
    let r = import(&e, &frames, PW);
    assert_eq!(r["ok"], true, "{r}");
    // hi on one@x, lo on u:INBOX:7 (IMAP), Bo on two@x; not "nope" (no such choice), not the Graph
    // account's uid key, not Ann's field on the Graph account.
    assert_eq!(r["fields"], json!({ "fields": 2, "values": 3 }));

    let ids = e.rpc("mobile.accounts.list", json!({})).unwrap()["accounts"].clone();
    let id_of = |email: &str| ids.as_array().unwrap().iter().find(|a| a["email"] == email).unwrap()["id"].as_str().unwrap().to_string();
    let (ann, o) = (id_of("ann@example.test"), id_of("o@outlook.test"));
    let listed = e.rpc("mobile.fields.list", json!({ "accountId": ann })).unwrap()["fields"].clone();
    assert_eq!(listed.as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap()).collect::<Vec<_>>(), vec!["g1", "f1"]);
    assert_eq!(listed[1]["scope"], ann.as_str(), "the account's own field is the phone account's");
    assert_eq!(listed[1]["options"][0]["color"], "#aa0000");
    assert_eq!(listed[1]["options"][1]["color"], "", "a color that is not #rrggbb is left out");

    let c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    for (account, uid, mid) in [(&ann, 1, "<one@x>"), (&ann, 7, ""), (&o, 2, "<two@x>")] {
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
             VALUES (?1, 'INBOX', ?2, 's', 'S', 's@x', 1, '', 0, 0, 0, ?3)",
            rusqlite::params![account, uid, mid],
        )
        .unwrap();
    }
    let item = |a: &str, uid: u32| json!({ "accountId": a, "folder": "INBOX", "uid": uid });
    let got = e.rpc("mobile.fields.values", json!({ "items": [item(&ann, 1), item(&ann, 7), item(&o, 2)] })).unwrap();
    assert_eq!(got["values"], json!([{ "f1": "hi" }, { "f1": "lo" }, { "g1": "Bo" }]));

    // Again: nothing doubles. A phone field of the same name in that scope wins over the desktop's id.
    let again = import(&e, &frames, PW);
    assert_eq!(again["fields"], json!({ "fields": 2, "values": 3 }));
    assert_eq!(e.rpc("mobile.fields.list", json!({ "accountId": ann })).unwrap()["fields"].as_array().unwrap().len(), 2);

    // A block of another shape: the accounts still come, the fields do not.
    let mut v = serde_json::to_value(PhoneBundle { v: 1, accounts: vec![imap("new@example.test")], settings: None, tags: None, fields: None, views: None, auto_tags: None, groups: None, billing: None, lessons: None }).unwrap();
    v["fields"] = json!({ "list": "nope" });
    let odd: PhoneBundle = serde_json::from_value(v).unwrap();
    let r = import(&e, &mailvault_core::transfer::phone::frames(&seal_with(PW, &odd, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap(), PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["fields"], Value::Null);
}

/// The desktop's views come with the code, under the desktop's ids, their accounts by address and
/// their tags by name; one the phone cannot follow is left out whole, never widened. A desktop
/// whose starters were seeded makes its list the phone's: a starter it deleted is not seeded here.
#[test]
fn an_import_brings_the_desktop_views_it_can_follow() {
    use mailvault_core::app_db::fields::FieldFilter;
    use mailvault_core::app_db::views::ViewDef;
    use mailvault_core::transfer::phone::{PhoneField, PhoneFields, PhoneTag, PhoneTags, PhoneView, PhoneViews};
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let view = |id: &str, builtin: Option<&str>, def: ViewDef| PhoneView { id: id.into(), name: if builtin.is_some() { String::new() } else { id.into() }, icon: "tag".into(), builtin: builtin.map(str::to_string), def };
    let filter = |id: &str| FieldFilter { field_id: id.into(), op: "isSet".into(), value: Value::Null };
    let views = PhoneViews {
        seeded: true,
        list: vec![
            view("builtin-starred", Some("starred"), ViewDef { starred: Some(true), query: "edited".into(), ..ViewDef::default() }),
            view("bills", None, ViewDef { accounts: vec!["Ann@Example.test".into()], tags: vec!["work".into()], fields: vec![filter("g1")], ..ViewDef::default() }),
            view("not-here", None, ViewDef { accounts: vec!["nobody@example.test".into()], ..ViewDef::default() }),
            view("no-tag", None, ViewDef { tags: vec!["Missing".into()], ..ViewDef::default() }),
            view("no-field", None, ViewDef { fields: vec![filter("zzz")], ..ViewDef::default() }),
        ],
    };
    let tags = PhoneTags { list: vec![PhoneTag { name: "Work".into(), color: String::new() }], assigned: vec![] };
    let fields = PhoneFields { list: vec![PhoneField { id: "g1".into(), email: None, name: "Owner".into(), kind: "text".into(), options: vec![] }], values: vec![] };
    let bundle = PhoneBundle { v: 1, accounts: vec![imap("ann@example.test")], settings: None, tags: Some(tags), fields: Some(fields), views: Some(views), auto_tags: None, groups: None, billing: None, lessons: None };
    let frames = frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap();
    let r = import(&e, &frames, PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["views"], json!({ "views": 2 }));

    let listed = e.rpc("mobile.views.list", json!({})).unwrap()["views"].clone();
    let ids: Vec<&str> = listed.as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["builtin-starred", "bills"], "the desktop's list, not the phone's starters");
    assert_eq!(listed[0]["def"]["query"], "edited", "the desktop's edit of a starter");
    let ann = e.rpc("mobile.accounts.list", json!({})).unwrap()["accounts"][0]["id"].clone();
    assert_eq!(listed[1]["def"]["accounts"], json!([ann]));
    let work = e.rpc("mobile.tags.list", json!({})).unwrap()["tags"][0]["id"].clone();
    assert_eq!(listed[1]["def"]["tags"], json!([work]));
    assert_eq!(listed[1]["def"]["fields"][0]["fieldId"], "g1");
}

/// The desktop's Auto Tag rules come with the code, under the desktop's ids, their tag by name;
/// one whose tag the phone does not have stays home. An enabled rule is turned on as of the
/// import (never reaching back over mail already here), and keeps the endpoint it was allowed for.
#[test]
fn an_import_brings_the_desktop_auto_tag_rules_it_can_follow() {
    use mailvault_core::app_db::auto_tags::InboxAction;
    use mailvault_core::transfer::phone::{PhoneAutoTag, PhoneAutoTags, PhoneEndpoint, PhoneTag, PhoneTags};
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let rule = |id: &str, tag: &str, endpoint: Option<PhoneEndpoint>| PhoneAutoTag {
        id: id.into(), name: id.into(), instruction: "receipts".into(), constraints: Default::default(), tag: tag.into(),
        inbox_action: InboxAction::Hide, min_confidence: 0.8, allow_remote: endpoint.is_some(), endpoint, enabled: true,
    };
    let endpoint = PhoneEndpoint { url: "https://ai.example.test/v1".into(), model: "m".into() };
    let rules = PhoneAutoTags { list: vec![rule("receipts", "work", Some(endpoint)), rule("orphan", "Missing", None)] };
    let tags = PhoneTags { list: vec![PhoneTag { name: "Work".into(), color: String::new() }], assigned: vec![] };
    let bundle = PhoneBundle { v: 1, accounts: vec![imap("ann@example.test")], settings: None, tags: Some(tags), fields: None, views: None, auto_tags: Some(rules), groups: None, billing: None, lessons: None };
    let frames = frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap();
    let before = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let r = import(&e, &frames, PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["autoTags"], json!({ "autoTags": 1 }));

    let listed = e.rpc("mobile.autoTags.list", json!({})).unwrap()["rules"].clone();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    let work = e.rpc("mobile.tags.list", json!({})).unwrap()["tags"][0]["id"].clone();
    let got = &listed[0];
    assert_eq!((got["id"].clone(), got["tagId"].clone(), got["inboxAction"].clone(), got["enabled"].clone()), (json!("receipts"), work, json!("hide"), json!(true)));
    assert_eq!(got["provider"], json!({ "type": "endpoint", "url": "https://ai.example.test/v1", "model": "m" }));
    assert!(got["enabledAt"].as_i64().unwrap() >= before, "turned on as of the import");

    // Again: the same rule, not a second one.
    let r = import(&e, &frames, PW);
    assert_eq!(r["autoTags"], json!({ "autoTags": 1 }));
    assert_eq!(e.rpc("mobile.autoTags.list", json!({})).unwrap()["rules"].as_array().unwrap().len(), 1);
}

#[test]
fn a_code_without_auto_tags_imports_as_before() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let r = import(&e, &code(PW, vec![imap("ann@example.test")]), PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["autoTags"], Value::Null);
    assert!(e.rpc("mobile.autoTags.list", json!({})).unwrap()["rules"].as_array().unwrap().is_empty());
}

/// The desktop's view list, 1:1: its order, and none of the phone's starters it does not have.
/// A view the phone made itself (or an earlier code brought) that this code lacks stays, after.
#[test]
fn imported_views_take_the_desktop_order_and_drop_the_starters_it_deleted() {
    use mailvault_core::app_db::views::ViewDef;
    use mailvault_core::transfer::phone::{PhoneView, PhoneViews};
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    // The phone seeded its own starters.
    let before = e.rpc("mobile.views.list", json!({})).unwrap()["views"].as_array().unwrap().len();
    assert!(before >= 2, "the phone seeds starters");
    let view = |id: &str, builtin: Option<&str>| PhoneView {
        id: id.into(),
        name: if builtin.is_some() { String::new() } else { id.into() },
        icon: "tag".into(),
        builtin: builtin.map(str::to_string),
        def: ViewDef { query: id.into(), ..ViewDef::default() },
    };
    let send = |list: Vec<PhoneView>, seeded: bool| {
        let bundle = PhoneBundle { v: 1, accounts: vec![imap("ann@example.test")], settings: None, tags: None, fields: None, views: Some(PhoneViews { list, seeded }), auto_tags: None, groups: None, billing: None, lessons: None };
        import(&e, &frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap(), PW)
    };
    send(vec![view("older", None)], false);
    let r = send(vec![view("b", None), view("builtin-starred", Some("starred")), view("a", None)], true);
    assert_eq!(r["views"], json!({ "views": 3 }));
    let listed = e.rpc("mobile.views.list", json!({})).unwrap()["views"].clone();
    let ids: Vec<&str> = listed.as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["b", "builtin-starred", "a", "older"]);
}

fn group_code(accounts: Vec<PhoneAccount>, groups: Value) -> Vec<String> {
    let groups = mailvault_core::transfer::phone::groups::from_desktop(Some(&groups));
    let bundle = PhoneBundle { v: 1, accounts, settings: None, tags: None, fields: None, views: None, auto_tags: None, groups, billing: None, lessons: None };
    frames(&seal_with(PW, &bundle, CHEAP).unwrap(), MAX_FRAME_CHARS).unwrap()
}

fn id_of(e: &Engine, email: &str) -> String {
    let all = e.rpc("mobile.accounts.list", json!({})).unwrap()["accounts"].clone();
    all.as_array().unwrap().iter().find(|a| a["email"] == email).unwrap()["id"].as_str().unwrap().to_string()
}

/// The desktop's groups land in the phone's `accountGroups` preference, 1:1: every group in the
/// desktop's order with its colour, icon and fold, and each account of the code in its group by
/// the phone's own account id.
#[test]
fn an_import_brings_the_desktop_groups_keyed_to_the_phone_accounts() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let groups = json!({
        "list": [{ "name": "Work", "color": "#aa3300", "icon": "💼", "collapsed": true }, { "name": "Home" }, { "name": "Empty" }],
        "members": [{ "email": "ann@example.test", "group": "Work" }, { "email": "bob@example.test", "group": "Home" }],
    });
    let r = import(&e, &group_code(vec![imap("ann@example.test"), imap("bob@example.test"), imap("cat@example.test")], groups), PW);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["groups"], json!({ "groups": 3, "members": 2 }));
    let (ann, bob) = (id_of(&e, "ann@example.test"), id_of(&e, "bob@example.test"));
    let got = e.rpc("mobile.prefs.get", json!({})).unwrap()["accountGroups"].clone();
    assert_eq!(got["list"], json!([{ "name": "Work", "color": "#aa3300", "icon": "💼", "collapsed": true }, { "name": "Home" }, { "name": "Empty" }]));
    assert_eq!(got["members"], json!({ (ann.clone()): "Work", (bob): "Home" }));
}

/// A later code is the desktop as it is now: its list replaces the phone's, its accounts move to
/// their new groups (or out of every group). A phone-only account keeps its group while the
/// desktop still has a group of that name.
#[test]
fn a_later_import_replaces_the_groups_and_keeps_a_phone_only_member_whose_group_remains() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    let first = json!({ "list": [{ "name": "Work" }, { "name": "Old" }], "members": [{ "email": "ann@example.test", "group": "Work" }, { "email": "bob@example.test", "group": "Old" }] });
    import(&e, &group_code(vec![imap("ann@example.test"), imap("bob@example.test")], first), PW);
    let (ann, bob) = (id_of(&e, "ann@example.test"), id_of(&e, "bob@example.test"));
    // The second code carries Ann only, now ungrouped; Bob is phone-only for it.
    let second = json!({ "list": [{ "name": "work" }, { "name": "New" }], "members": [] });
    import(&e, &group_code(vec![imap("ann@example.test")], second), PW);
    let got = e.rpc("mobile.prefs.get", json!({})).unwrap()["accountGroups"].clone();
    assert_eq!(got["list"], json!([{ "name": "work" }, { "name": "New" }]));
    assert_eq!(got["members"], json!({}), "Ann left her group, Bob's group is gone");
    let _ = (ann, bob);
    // A phone-only account in a group the desktop still has keeps it (by name, any case).
    let third = json!({ "list": [{ "name": "Work" }], "members": [{ "email": "ann@example.test", "group": "Work" }] });
    import(&e, &group_code(vec![imap("ann@example.test"), imap("bob@example.test")], json!({ "list": [{ "name": "Work" }], "members": [{ "email": "bob@example.test", "group": "Work" }] })), PW);
    import(&e, &group_code(vec![imap("ann@example.test")], third), PW);
    let got = e.rpc("mobile.prefs.get", json!({})).unwrap()["accountGroups"].clone();
    assert_eq!(got["members"], json!({ (id_of(&e, "ann@example.test")): "Work", (id_of(&e, "bob@example.test")): "Work" }));
}

#[test]
fn a_code_without_groups_leaves_the_phone_groups_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let (e, _) = engine(tmp.path());
    import(&e, &group_code(vec![imap("ann@example.test")], json!({ "list": [{ "name": "Work" }], "members": [{ "email": "ann@example.test", "group": "Work" }] })), PW);
    let r = import(&e, &code(PW, vec![imap("ann@example.test")]), PW);
    assert_eq!(r["groups"], Value::Null);
    assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap()["accountGroups"]["list"], json!([{ "name": "Work" }]));
}
