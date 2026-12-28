//! Encrypted account-transfer RPCs (`transfer.export`, `transfer.decrypt`,
//! `transfer.apply_config`, `transfer.phone_qr` for setting up the phone, and
//! `transfer.settings_qr` / `transfer.settings_open` for the settings alone). The app never hands the daemon a user-chosen
//! file path (Global constraints, architecture rule); only bytes cross this
//! boundary, and only inside a password-derived AEAD envelope
//! (`mailvault_core::transfer::crypto`).
//!
//! Secret hygiene: the password and every decrypted/serialized plaintext are
//! held in `Zeroizing` wrappers so they are wiped on drop, and argon2 (inside
//! `crypto::encrypt`/`crypto::decrypt`) always runs on a blocking thread,
//! never on the async worker.
use crate::credentials;
use crate::handlers::common::{blocking, str_arg};
use crate::handlers::people_write;
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use base64::Engine;
use mailvault_core::app_db;
use mailvault_core::lifecycle_mail::Store;
use mailvault_core::transfer::{app_config, bundle, crypto, phone};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::Zeroizing;

/// Same early-return shape `handlers/ai.rs` uses: an `Err(RpcResponse)` here
/// returns straight out of `route`.
macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

/// The app.db configuration, the contacts and the AI endpoint's key into `bundle` (an object), as
/// `appConfig` and `aiEndpointKey`: what a transfer file and a settings code both carry.
async fn add_app_config(state: &Arc<DaemonState>, bundle: &mut Value) -> Result<(), String> {
    let app_dir = state.app_dir.clone();
    let mut cfg = blocking(move || app_db::with(&app_dir, |conn| app_config::snapshot(conn))).await??;
    // The people live in custody, not app.db: one vCard text, paged
    // like the Contacts export so a big book never holds the lock long.
    match people_write::export_text(state, None, |_, _| {}).await {
        Ok(text) => cfg.contacts = (!text.is_empty()).then_some(text),
        // an unavailable custody store must not fail the whole settings export
        Err(e) => tracing::warn!("transfer: contacts not exported: {e}"),
    }
    bundle["appConfig"] = serde_json::to_value(cfg).map_err(|e| e.to_string())?;
    // A locked/denied keychain must not fail the export — the app
    // account data still matters even if the AI key doesn't come
    // along.
    let key = credentials::resolve_ai_endpoint_key_guarded().await.ok().flatten();
    bundle["aiEndpointKey"] = key.map(Value::String).unwrap_or(Value::Null);
    Ok(())
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if !method.starts_with("transfer.") {
        return None;
    }
    Some(match method {
        "transfer.export" => {
            let password = Zeroizing::new(req!(str_arg(&id, params, "password")));
            if password.chars().count() < 12 {
                return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "E_TRANSFER_PASSWORD".to_string()));
            }
            // A missing or non-object bundle must never reach the `["appConfig"] =`
            // writes below: `Value::IndexMut` panics on anything but an object,
            // and a silently-defaulted `{}` would export a file with no accounts.
            let mut bundle_val = match params.get("bundle") {
                Some(v) if v.is_object() => v.clone(),
                _ => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing or invalid bundle".to_string())),
            };
            let obj = bundle_val.as_object_mut().expect("validated as an object above");
            // The daemon owns the file format, not the caller: stamp the real
            // version in rather than trusting (or requiring) one in `bundle`.
            obj.insert("formatVersion".to_string(), Value::from(1));

            let problems = bundle::completeness_problems(&bundle_val);
            if !problems.is_empty() {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, format!("E_TRANSFER_INCOMPLETE: {}", problems.join(", "))));
            }

            let include_app_config = params.get("includeAppConfig").and_then(Value::as_bool).unwrap_or(false);
            if include_app_config {
                if let Err(e) = add_app_config(state, &mut bundle_val).await {
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
                }
            } else {
                let obj = bundle_val.as_object_mut().expect("validated as an object above");
                obj.insert("appConfig".to_string(), Value::Null);
                obj.insert("aiEndpointKey".to_string(), Value::Null);
            }

            // Serialize straight into the zeroized buffer rather than building
            // a throwaway `Vec` with `to_vec` and copying it in, so the
            // plaintext bundle exists in as few places as possible before it
            // is wiped.
            let mut plaintext: Zeroizing<Vec<u8>> = Zeroizing::new(Vec::with_capacity(4096));
            if let Err(e) = serde_json::to_writer(&mut *plaintext, &bundle_val) {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()));
            }

            let encrypted = match blocking(move || crypto::encrypt(&password, &plaintext)).await {
                Ok(Ok(bytes)) => bytes,
                Ok(Err(e)) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string())),
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };
            let data = base64::engine::general_purpose::STANDARD.encode(&encrypted);
            RpcResponse::success(id, serde_json::json!({ "data": data }))
        }

        "transfer.decrypt" => {
            let password = Zeroizing::new(req!(str_arg(&id, params, "password")));
            let data_b64 = req!(str_arg(&id, params, "data"));
            let encrypted = match base64::engine::general_purpose::STANDARD.decode(data_b64.as_bytes()) {
                Ok(v) => v,
                Err(e) => { tracing::debug!("[transfer] bundle format error: {e}"); return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "E_TRANSFER_FORMAT: unreadable bundle".to_string())) }
            };

            let plaintext: Zeroizing<Vec<u8>> = match blocking(move || crypto::decrypt(&password, &encrypted)).await {
                Ok(Ok(bytes)) => Zeroizing::new(bytes),
                Ok(Err(e)) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string())),
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };

            let bundle_val: Value = match serde_json::from_slice(&plaintext) {
                Ok(v) => v,
                Err(e) => { tracing::debug!("[transfer] bundle format error: {e}"); return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "E_TRANSFER_FORMAT: unreadable bundle".to_string())) }
            };
            match bundle_val.get("formatVersion").and_then(Value::as_u64) {
                Some(1) => {}
                _ => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "E_TRANSFER_FORMAT: unsupported bundle version".to_string())),
            }
            RpcResponse::success(id, bundle_val)
        }

        // The accounts (with secrets), the desktop's settings (`settings`,
        // optional), account groups (`groups`, optional) and website Premium (`billing`,
        // `{customerId?, email?}`, optional) sealed for the phone and shown as QR
        // frames: `{frames: [svg], count, skipped: [{email, reason}], leftOut: [kind]}`
        // (`leftOut`: what the code had no room for, `phone::LeftOut`). No
        // supported account is no frames, not an error.
        "transfer.phone_qr" => {
            let password = Zeroizing::new(req!(str_arg(&id, params, "password")));
            if password.chars().count() < phone::MIN_PASSWORD_CHARS {
                return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "E_TRANSFER_PASSWORD".to_string()));
            }
            let accounts = match params.get("accounts") {
                Some(v) if v.is_array() => v.clone(),
                _ => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing or invalid accounts".to_string())),
            };
            // The desktop's settings for the phone (optional: an older app sends none).
            let mut settings = params.get("settings").filter(|v| v.is_object()).cloned();
            // What only the daemon can read: the saved contacts, and the key of an AI endpoint. A
            // store or keychain that cannot be read leaves its part out, never the code.
            if let Some(s) = settings.as_mut().and_then(Value::as_object_mut) {
                match people_write::export_text(state, None, |_, _| {}).await {
                    Ok(text) if !text.is_empty() => drop(s.insert("contacts".into(), text.into())),
                    Ok(_) => {}
                    Err(e) => tracing::warn!("[transfer] phone code without contacts: {e}"),
                }
                if let Some(ai) = s.get_mut("aiEndpoint").and_then(Value::as_object_mut) {
                    if let Some(key) = credentials::resolve_ai_endpoint_key_guarded().await.ok().flatten() {
                        ai.insert("key".into(), key.into());
                    }
                }
            }
            // The desktop's account groups (optional: an older app sends none).
            let groups = phone::groups::from_desktop(params.get("groups"));
            // The desktop's website Premium (optional): the phone sets Premium up from it.
            let billing = phone::PhoneBilling::from_desktop(params.get("billing"));
            // The lessons delivered here (optional: an older app sends none).
            let lessons = params.get("lessons").cloned();
            let app_dir = state.app_dir.clone();
            // argon2 and the QR rendering both stay off the async worker.
            let built = blocking(move || -> Result<(Vec<String>, Vec<phone::Skipped>, Vec<phone::LeftOut>), String> {
                // The tags, fields, views, Auto Tag rules and what of them fits (app.db); a store that cannot be read
                // leaves that block out rather than failing the code.
                let tags = match app_db::with(&app_dir, |conn| phone::tags::snapshot(conn, &accounts)) {
                    Ok(t) => t,
                    Err(e) => {
                        tracing::warn!("[transfer] phone code without tags: {e}");
                        None
                    }
                };
                let fields = match app_db::with(&app_dir, |conn| phone::fields::snapshot(conn, &accounts)) {
                    Ok(f) => f,
                    Err(e) => {
                        tracing::warn!("[transfer] phone code without fields: {e}");
                        None
                    }
                };
                let views = match app_db::with(&app_dir, |conn| phone::views::snapshot(conn, &accounts)) {
                    Ok(v) => v,
                    Err(e) => {
                        tracing::warn!("[transfer] phone code without views: {e}");
                        None
                    }
                };
                let auto_tags = match app_db::with(&app_dir, phone::auto_tags::snapshot) {
                    Ok(a) => a,
                    Err(e) => {
                        tracing::warn!("[transfer] phone code without auto-tag rules: {e}");
                        None
                    }
                };
                let lessons = phone::PhoneLessons::from_desktop(lessons.as_ref(), &Store::load(&app_dir));
                let blocks = phone::PhoneBlocks { tags, fields, views, auto_tags, groups, billing, lessons };
                let qr = phone::encode_phone_qr_with_blocks(&password, &accounts, settings.as_ref(), blocks).map_err(|e| e.to_string())?;
                let svgs = qr.frames.iter().map(|f| phone::qr_svg(f)).collect::<Result<Vec<_>, _>>()?;
                Ok((svgs, qr.skipped, qr.left_out))
            })
            .await;
            match built {
                Ok(Ok((frames, skipped, left_out))) => {
                    RpcResponse::success(id, serde_json::json!({ "count": frames.len(), "frames": frames, "skipped": skipped, "leftOut": left_out }))
                }
                Ok(Err(e)) | Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        // This device's settings, without its accounts, as QR frames another MailVault scans:
        // `{frames: [svg], count, leftOut: [kind]}`. `bundle` is `transfer.export`'s; core sends
        // each account's id and address only (`phone::settings_code`).
        "transfer.settings_qr" => {
            let password = Zeroizing::new(req!(str_arg(&id, params, "password")));
            let mut bundle = match params.get("bundle") {
                Some(v) if v.is_object() => v.clone(),
                _ => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing or invalid bundle".to_string())),
            };
            if password.chars().count() < phone::MIN_PASSWORD_CHARS {
                return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "E_TRANSFER_PASSWORD".to_string()));
            }
            if let Err(e) = add_app_config(state, &mut bundle).await {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
            }
            let built = blocking(move || phone::settings_code::render(&password, &bundle)).await;
            match built {
                Ok(Ok(reply)) => RpcResponse::success(id, reply),
                Ok(Err(e)) | Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        // The bundle of a scanned settings code. Nothing is applied: the app shows what it would
        // change first, then applies it (`transfer.apply_config` for the app.db part).
        "transfer.settings_open" => {
            let password = Zeroizing::new(req!(str_arg(&id, params, "password")));
            let frames: Vec<String> = match params.get("frames").cloned().map(serde_json::from_value) {
                Some(Ok(f)) => f,
                _ => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing or invalid frames".to_string())),
            };
            match blocking(move || phone::settings_code::decode(&password, &frames).map_err(|e| e.to_string())).await {
                Ok(Ok(bundle)) => RpcResponse::success(id, bundle),
                Ok(Err(e)) | Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "transfer.apply_config" => {
            let cfg: app_config::AppConfig =
                match serde_json::from_value(params.get("appConfig").cloned().unwrap_or_else(|| serde_json::json!({}))) {
                    Ok(c) => c,
                    Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, format!("appConfig: {e}"))),
                };
            // Required: an empty map is a valid choice (nothing maps), but a
            // caller that forgot to send one at all must not silently merge
            // every account-scoped row as "not on this machine".
            let account_map: HashMap<String, String> = match params.get("accountMap") {
                Some(v) if v.is_object() => match serde_json::from_value(v.clone()) {
                    Ok(m) => m,
                    Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, format!("accountMap: {e}"))),
                },
                _ => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing accountMap".to_string())),
            };

            let app_dir = state.app_dir.clone();
            let contacts = cfg.contacts.clone();
            let report = match blocking(move || app_db::with(&app_dir, |conn| app_config::merge(conn, &cfg, &account_map))).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) | Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };

            // The people go into custody, one undoable import, a chunk of cards
            // per lock. Like the AI key below, a failure here must not read as
            // "nothing merged": the app.db half already committed.
            let contacts_error = match contacts {
                Some(text) => match people_write::import_chunked(state, text).await {
                    Ok(_) => {
                        crate::people_snapshot::note_change();
                        false
                    }
                    Err(e) => {
                        tracing::warn!("transfer: contacts not imported: {e}");
                        true
                    }
                },
                None => false,
            };

            // The app.db merge above already committed. A keychain hiccup on
            // the AI key must never turn into an RPC error at this point — the
            // caller would have no way to tell "nothing merged" from "merged,
            // but the key didn't make it" apart, and would be tempted to retry
            // the whole import. Report it as a plain (non-secret) flag instead.
            // Never overwrite a key the target already has; an absent key in
            // the bundle (nothing to offer) is the same as "don't store".
            let (ai_key_stored, ai_key_error) = match params.get("aiEndpointKey").and_then(Value::as_str) {
                Some(key) => match credentials::resolve_ai_endpoint_key_guarded().await {
                    Ok(None) => match credentials::store_ai_endpoint_key_guarded(key.to_string()).await {
                        Ok(()) => (true, false),
                        Err(_) => (false, true),
                    },
                    Ok(Some(_)) => (false, false),
                    Err(_) => (false, true),
                },
                None => (false, false),
            };

            let mut body = match serde_json::to_value(&report) {
                Ok(Value::Object(m)) => m,
                _ => serde_json::Map::new(),
            };
            body.insert("aiKeyStored".to_string(), Value::Bool(ai_key_stored));
            body.insert("aiKeyError".to_string(), Value::Bool(ai_key_error));
            body.insert("contactsError".to_string(), Value::Bool(contacts_error));
            RpcResponse::success(id, Value::Object(body))
        }

        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn st() -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-transfer-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        DaemonState::for_test(dir.clone(), dir, true)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    fn sample_bundle() -> Value {
        json!({
            "formatVersion": 1,
            "exportedAt": 1_790_000_000_000i64,
            "appVersion": "2.16.0",
            "accounts": [
                { "id": "a1", "email": "a@x.com", "authType": "password", "password": "pw" },
                { "id": "a2", "email": "b@x.com", "authType": "oauth2", "oauth2RefreshToken": "rt", "oauth2ClientId": "own.apps.googleusercontent.com" }
            ],
            "accountSettings": {},
            "accountOrder": ["a1", "a2"],
            "appSettings": null,
        })
    }

    /// Registration guard, not a behaviour test: reached through
    /// `server::handle_request`, an unwired module answers "Unknown method"
    /// to an app that looks entirely healthy otherwise.
    #[tokio::test]
    async fn the_routes_are_reachable_through_the_servers_dispatch() {
        let s = st();
        for method in ["transfer.export", "transfer.decrypt", "transfer.apply_config", "transfer.phone_qr", "transfer.settings_qr", "transfer.settings_open"] {
            let params = match method {
                "transfer.export" => json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": false }),
                "transfer.decrypt" => json!({ "password": "correct horse battery", "data": "not-valid-base64!!" }),
                "transfer.phone_qr" => json!({ "password": "short", "accounts": [] }),
                "transfer.settings_qr" => json!({ "password": "short", "bundle": {} }),
                "transfer.settings_open" => json!({ "password": "short", "frames": [] }),
                _ => json!({ "appConfig": {}, "accountMap": {} }),
            };
            let resp = crate::test_support::handle_request_for_test(&s, method, params).await;
            assert!(resp.result.is_some() || resp.error.is_some(), "{method} is not routed");
            // Unknown method is the one shape a wired-but-erroring route never
            // produces; that text is the registration-guard signal.
            if let Some(err) = &resp.error {
                assert!(!err.message.contains("Unknown method"), "{method} is not routed: {err:?}");
            }
        }
    }

    /// The code a page shows is drawn; core's own test reads frame texts back. Here: the daemon adds
    /// what only it can read, refuses a short password, and opens what core sealed.
    #[tokio::test]
    async fn a_settings_code_is_shown_and_opened_and_says_what_did_not_fit() {
        let s = st();
        let cards: String = (0..3000).map(|i| format!("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Person {}\r\nEMAIL:p{i}@x.test\r\nEND:VCARD\r\n", uuid::Uuid::new_v4())).collect();
        people_write::import_chunked(&s, cards).await.unwrap();
        let out = call(&s, "transfer.settings_qr", json!({ "password": "correct horse battery", "bundle": sample_bundle() })).await.result.expect("shown");
        assert!(out["frames"][0].as_str().unwrap().contains("<svg"));
        assert_eq!(out["count"], json!(out["frames"].as_array().unwrap().len()));
        assert_eq!(out["leftOut"], json!(["contacts"]), "the daemon read the contacts");

        let short = call(&s, "transfer.settings_qr", json!({ "password": "short", "bundle": sample_bundle() })).await;
        assert_eq!(short.error.expect("refused").message, "E_TRANSFER_PASSWORD");

        let texts = phone::settings_code::encode("correct horse battery", &sample_bundle()).unwrap().frames;
        let bundle = call(&s, "transfer.settings_open", json!({ "password": "correct horse battery", "frames": texts })).await.result.expect("opened");
        assert_eq!(bundle["accounts"], json!([{ "id": "a1", "email": "a@x.com" }, { "id": "a2", "email": "b@x.com" }]));
        let wrong = call(&s, "transfer.settings_open", json!({ "password": "wrong horse battery", "frames": texts })).await;
        assert_eq!(wrong.error.expect("refused").message, "E_TRANSFER_DECRYPT");
    }

    fn phone_accounts() -> Value {
        json!([
            { "id": "a1", "email": "a@x.com", "authType": "password", "password": "pw", "imapHost": "imap.x.com", "imapPort": 993,
              "smtpHost": "smtp.x.com", "smtpPort": 587 },
            { "id": "a2", "email": "b@gmail.com", "authType": "oauth2", "oauth2Provider": "google", "oauth2RefreshToken": "rt",
              "imapHost": "imap.gmail.com", "smtpHost": "smtp.gmail.com" },
            { "id": "a3", "email": "c@x.com", "authType": "password", "password": "", "imapHost": "imap.x.com" }
        ])
    }

    #[tokio::test]
    async fn phone_qr_returns_svg_frames_and_names_the_skipped_accounts() {
        let s = st();
        let resp = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": phone_accounts() })).await;
        let out = resp.result.expect("phone_qr must succeed");
        let frames = out["frames"].as_array().expect("frames");
        assert!(!frames.is_empty());
        assert_eq!(out["count"], json!(frames.len()));
        for f in frames {
            let svg = f.as_str().unwrap();
            assert!(svg.contains("<svg"), "not an svg");
            // ciphertext only: no secret, no address
            assert!(!svg.contains("b@gmail.com") && !svg.contains("correct horse"));
        }
        assert_eq!(out["skipped"], json!([{ "email": "c@x.com", "reason": "no-secret" }]));
    }

    #[tokio::test]
    async fn phone_qr_takes_the_desktop_settings_and_never_fails_on_them() {
        let s = st();
        let big = "x".repeat(200_000);
        for settings in [
            json!({ "theme": "dark", "sendDelay": 10, "templates": [{ "name": "t", "body": big }] }),
            json!("not an object"),
            json!(null),
        ] {
            let resp = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": phone_accounts(), "settings": settings })).await;
            let out = resp.result.expect("phone_qr must succeed with any settings");
            assert!(out["count"].as_u64().unwrap() >= 1);
        }
        // The code says what it had no room for, and nothing when everything went.
        let mut noise = String::new();
        for i in 0..20_000u64 {
            noise.push_str(&format!("{:x}", i.wrapping_mul(0x9E37_79B9_7F4A_7C15)));
        }
        for (body, left) in [("Hello".to_string(), json!([])), (noise, json!(["templates"]))] {
            let settings = json!({ "templates": [{ "name": "t", "body": body }] });
            let resp = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": phone_accounts(), "settings": settings })).await;
            assert_eq!(resp.result.unwrap()["leftOut"], left);
        }
    }

    #[tokio::test]
    async fn phone_qr_takes_the_desktop_groups_and_never_fails_on_them() {
        let s = st();
        for groups in [json!({ "list": [{ "name": "Work", "color": "#aa3300", "icon": "💼" }], "members": [] }), json!("nope"), json!(null)] {
            let resp = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": phone_accounts(), "groups": groups })).await;
            let out = resp.result.expect("phone_qr must succeed with any groups");
            assert!(out["count"].as_u64().unwrap() >= 1);
        }
    }

    /// A book too big for the code is named: the daemon read it, and put it in the settings.
    #[tokio::test]
    async fn phone_qr_adds_the_saved_contacts() {
        let s = st();
        let cards: String = (0..3000).map(|i| format!("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Person {}\r\nEMAIL:p{i}@x.test\r\nEND:VCARD\r\n", uuid::Uuid::new_v4())).collect();
        people_write::import_chunked(&s, cards).await.unwrap();
        let resp = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": phone_accounts(), "settings": { "language": "de" } })).await;
        assert_eq!(resp.result.expect("phone_qr must succeed")["leftOut"], json!(["contacts"]));
    }

    #[tokio::test]
    async fn phone_qr_refuses_a_password_under_twelve_characters() {
        let s = st();
        let resp = call(&s, "transfer.phone_qr", json!({ "password": "short-11-ch", "accounts": phone_accounts() })).await;
        assert_eq!(resp.error.expect("must be refused").message, "E_TRANSFER_PASSWORD");
    }

    #[tokio::test]
    async fn phone_qr_requires_an_accounts_array() {
        let s = st();
        for params in [json!({ "password": "correct horse battery" }), json!({ "password": "correct horse battery", "accounts": {} })] {
            let resp = call(&s, "transfer.phone_qr", params).await;
            let err = resp.error.expect("must be refused");
            assert_eq!(err.code, ipc::INVALID_PARAMS);
        }
    }

    #[tokio::test]
    async fn phone_qr_with_nothing_to_send_returns_no_frames() {
        let s = st();
        let accounts = json!([{ "email": "c@x.com", "authType": "password", "password": "", "imapHost": "imap.x.com" }]);
        let out = call(&s, "transfer.phone_qr", json!({ "password": "correct horse battery", "accounts": accounts })).await.result.unwrap();
        assert_eq!(out["frames"], json!([]));
        assert_eq!(out["count"], json!(0));
        assert_eq!(out["skipped"][0]["reason"], json!("no-secret"));
    }

    #[tokio::test]
    async fn export_then_decrypt_roundtrips_the_accounts() {
        let s = st();
        let bundle = sample_bundle();
        let exported = call(
            &s,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": bundle.clone(), "includeAppConfig": false }),
        )
        .await;
        let data = exported.result.expect("export must succeed")["data"].as_str().unwrap().to_string();

        let decrypted = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await;
        let out = decrypted.result.expect("decrypt must succeed");
        assert_eq!(out["accounts"], bundle["accounts"]);
        assert_eq!(out["appConfig"], Value::Null);
        assert_eq!(out["aiEndpointKey"], Value::Null);
    }

    #[tokio::test]
    async fn export_refuses_a_bundle_with_a_missing_secret() {
        let s = st();
        let mut bundle = sample_bundle();
        bundle["accounts"][0]["password"] = json!("");
        let resp = call(&s, "transfer.export", json!({ "password": "correct horse battery", "bundle": bundle, "includeAppConfig": false })).await;
        let msg = resp.error.expect("incomplete bundle must be refused").message;
        assert!(msg.starts_with("E_TRANSFER_INCOMPLETE"), "{msg}");
        assert!(msg.contains("a@x.com"), "{msg}");
    }

    #[tokio::test]
    async fn export_refuses_a_password_under_twelve_characters() {
        let s = st();
        let resp = call(&s, "transfer.export", json!({ "password": "short-11-ch", "bundle": sample_bundle(), "includeAppConfig": false })).await;
        assert_eq!(resp.error.expect("must be refused").message, "E_TRANSFER_PASSWORD");
    }

    #[tokio::test]
    async fn decrypt_with_the_wrong_password_is_a_generic_error() {
        let s = st();
        let exported = call(
            &s,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": false }),
        )
        .await;
        let data = exported.result.unwrap()["data"].as_str().unwrap().to_string();

        let resp = call(&s, "transfer.decrypt", json!({ "password": "wrong horse battery!", "data": data })).await;
        assert_eq!(resp.error.expect("must be refused").message, "E_TRANSFER_DECRYPT");
    }

    #[tokio::test]
    async fn decrypt_rejects_bad_base64_as_a_format_error() {
        let s = st();
        let resp = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": "%%%not-base64%%%" })).await;
        let msg = resp.error.expect("must be refused").message;
        assert!(msg.starts_with("E_TRANSFER_FORMAT"), "{msg}");
    }

    #[tokio::test]
    async fn export_with_app_config_carries_the_snapshot_and_the_ai_key() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path().join("ai_key"));
        credentials::store_ai_endpoint_key_guarded("sk-export-test".to_string()).await.unwrap();

        let s = st();
        let exported = call(
            &s,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": true }),
        )
        .await;
        let data = exported.result.expect("export must succeed")["data"].as_str().unwrap().to_string();
        let decrypted = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await;
        let out = decrypted.result.unwrap();
        assert_eq!(out["aiEndpointKey"], "sk-export-test");
        assert!(out["appConfig"].is_object(), "{out}");
        assert_eq!(out["appConfig"]["tags"], json!([]));

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    #[tokio::test]
    async fn export_still_succeeds_without_contacts_when_custody_is_unavailable() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path().join("ai_key"));

        let s = st();
        *mailvault_core::custody::lock(&s.custody.db) = None;
        let exported = call(
            &s,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": true }),
        )
        .await;
        let data = exported.result.expect("export must succeed")["data"].as_str().unwrap().to_string();
        let out = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await.result.unwrap();
        assert!(out["appConfig"].is_object(), "{out}");
        assert!(out["appConfig"]["contacts"].is_null(), "{out}");

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    #[tokio::test]
    async fn apply_config_stores_the_ai_key_only_when_the_target_has_none() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path().join("ai_key"));

        let s = st();
        let resp = call(&s, "transfer.apply_config", json!({ "appConfig": {}, "accountMap": {}, "aiEndpointKey": "sk-imported" })).await;
        let body = resp.result.expect("apply_config must succeed");
        assert_eq!(body["aiKeyStored"], true);
        assert_eq!(credentials::resolve_ai_endpoint_key_guarded().await.unwrap().as_deref(), Some("sk-imported"));

        // A second import, now that the target has a key, must not clobber it.
        let resp2 = call(&s, "transfer.apply_config", json!({ "appConfig": {}, "accountMap": {}, "aiEndpointKey": "sk-other" })).await;
        assert_eq!(resp2.result.unwrap()["aiKeyStored"], false);
        assert_eq!(credentials::resolve_ai_endpoint_key_guarded().await.unwrap().as_deref(), Some("sk-imported"));

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    /// The people live in custody.db, which app.db's snapshot/merge cannot
    /// reach: they travel as one vCard text in `appConfig.contacts`.
    #[tokio::test]
    async fn contacts_travel_in_the_app_config_and_a_second_apply_adds_nothing() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path().join("ai_key"));
        let rpc = |s: &Arc<DaemonState>, m: &'static str, p: Value| {
            let s = Arc::clone(s);
            async move { serde_json::to_value(crate::test_support::handle_request_for_test(&s, m, p).await).unwrap() }
        };

        let src = st();
        let al = rpc(&src, "people.create", json!({ "displayName": "Al", "emails": ["a@x.io"], "notes": "met at the fair" })).await["result"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        rpc(&src, "people.update", json!({ "id": al, "patch": { "vip": true } })).await;
        rpc(&src, "people.create", json!({ "displayName": "Bo", "emails": ["b@x.io"] })).await;

        let exported = call(
            &src,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": true }),
        )
        .await;
        let data = exported.result.expect("export must succeed")["data"].as_str().unwrap().to_string();
        let out = call(&src, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await.result.unwrap();
        let cfg = out["appConfig"].clone();
        let text = cfg["contacts"].as_str().expect("contacts carried").to_string();
        assert!(text.contains("FN:Al") && text.contains("FN:Bo") && text.contains("NOTE:met at the fair"), "{text}");

        let dst = st();
        for round in 0..2 {
            let resp = call(&dst, "transfer.apply_config", json!({ "appConfig": cfg.clone(), "accountMap": {} })).await;
            assert_eq!(resp.result.expect("apply_config must succeed")["contactsError"], false, "round {round}");
            let list = rpc(&dst, "people.list", json!({})).await;
            assert_eq!(list["result"]["total"], 2, "round {round}: the second apply must add nothing");
        }
        let list = rpc(&dst, "people.list", json!({})).await;
        let al = list["result"]["items"].as_array().unwrap().iter().find(|p| p["displayName"] == "Al").expect("Al came across").clone();
        assert_eq!(al["vip"], true);
        let card = rpc(&dst, "people.get", json!({ "id": al["id"] })).await;
        assert_eq!(card["result"]["notes"], "met at the fair");
        assert_eq!(card["result"]["emails"][0]["address"], "a@x.io");

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    #[tokio::test]
    async fn apply_config_merges_tags_and_reports_the_count() {
        let s = st();
        let cfg = json!({ "tags": [{ "id": "f1", "name": "Work", "color": "#00f", "position": 0 }] });
        let resp = call(&s, "transfer.apply_config", json!({ "appConfig": cfg, "accountMap": {} })).await;
        let body = resp.result.expect("apply_config must succeed");
        assert_eq!(body["tagsAdded"], 1);
        assert_eq!(body["aiKeyStored"], false);
    }

    /// Fix round 1, Important 1: a non-object `bundle` used to reach
    /// `bundle_val["appConfig"] = ...`, which panics on anything but an
    /// object. It must be refused before that, not crash the handler.
    #[tokio::test]
    async fn export_refuses_a_non_object_bundle_without_panicking() {
        let s = st();
        for bad in [json!([]), json!("x"), json!(5), Value::Null] {
            let resp = call(&s, "transfer.export", json!({ "password": "correct horse battery", "bundle": bad, "includeAppConfig": false })).await;
            assert_eq!(resp.error.expect("must be refused").code, ipc::INVALID_PARAMS);
        }
    }

    #[tokio::test]
    async fn export_refuses_a_missing_bundle() {
        let s = st();
        let resp = call(&s, "transfer.export", json!({ "password": "correct horse battery", "includeAppConfig": false })).await;
        assert_eq!(resp.error.expect("must be refused").code, ipc::INVALID_PARAMS);
    }

    /// Fix round 1 ruling: the daemon stamps `formatVersion` itself, so a
    /// caller need not (and cannot) get it wrong.
    #[tokio::test]
    async fn export_stamps_format_version_even_when_the_caller_omits_it() {
        let s = st();
        let mut bundle = sample_bundle();
        bundle.as_object_mut().unwrap().remove("formatVersion");
        let exported = call(&s, "transfer.export", json!({ "password": "correct horse battery", "bundle": bundle, "includeAppConfig": false })).await;
        let data = exported.result.expect("export must succeed")["data"].as_str().unwrap().to_string();

        let decrypted = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await;
        assert_eq!(decrypted.result.expect("decrypt must succeed")["formatVersion"], 1);
    }

    /// A well-formed container whose JSON bundle claims a future format must
    /// be refused, not partially trusted.
    #[tokio::test]
    async fn decrypt_refuses_a_bundle_declaring_a_future_format_version() {
        let mut bundle = sample_bundle();
        bundle["formatVersion"] = json!(2);
        let plaintext = serde_json::to_vec(&bundle).unwrap();
        let container = crypto::encrypt("correct horse battery", &plaintext).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(&container);

        let s = st();
        let resp = call(&s, "transfer.decrypt", json!({ "password": "correct horse battery", "data": data })).await;
        let msg = resp.error.expect("must be refused").message;
        assert!(msg.starts_with("E_TRANSFER_FORMAT"), "{msg}");
    }

    /// A keychain that cannot be read (forced here by pointing the test file
    /// bypass at a directory, so the read fails rather than just missing)
    /// must not stop the account/app-config export from producing a file.
    #[tokio::test]
    async fn export_still_produces_a_file_when_the_ai_key_read_fails() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        // A directory, not a file: `resolve_ai_endpoint_key`'s `read_to_string`
        // fails with something other than `NotFound`, forcing the `Err` arm
        // rather than the ordinary "nothing stored yet" `Ok(None)`.
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path());

        let s = st();
        let exported = call(
            &s,
            "transfer.export",
            json!({ "password": "correct horse battery", "bundle": sample_bundle(), "includeAppConfig": true }),
        )
        .await;
        let body = exported.result.expect("export must still succeed");
        assert!(body["data"].as_str().is_some_and(|d| !d.is_empty()));

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    /// Fix round 1, Important 2: an AI-key failure must never turn into an
    /// RPC error once `merge` has already committed the app.db change.
    #[tokio::test]
    async fn apply_config_reports_an_ai_key_error_instead_of_failing_after_the_merge_committed() {
        let _guard = credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_AI_KEY", dir.path());

        let s = st();
        let cfg = json!({ "tags": [{ "id": "f1", "name": "Work", "color": "#00f", "position": 0 }] });
        let resp = call(&s, "transfer.apply_config", json!({ "appConfig": cfg, "accountMap": {}, "aiEndpointKey": "sk-x" })).await;
        let body = resp.result.expect("must succeed despite the keychain failure");
        assert_eq!(body["aiKeyStored"], false);
        assert_eq!(body["aiKeyError"], true);
        // The merge itself must still have landed.
        assert_eq!(body["tagsAdded"], 1);

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }

    #[tokio::test]
    async fn apply_config_requires_account_map() {
        let s = st();
        let resp = call(&s, "transfer.apply_config", json!({ "appConfig": {} })).await;
        assert_eq!(resp.error.expect("must be refused").code, ipc::INVALID_PARAMS);

        let resp2 = call(&s, "transfer.apply_config", json!({ "appConfig": {}, "accountMap": "not-a-map" })).await;
        assert_eq!(resp2.error.expect("must be refused").code, ipc::INVALID_PARAMS);
    }
}
