//! `mobile.transfer.settingsQr`, `settingsOpen` and `applyConfig`: the settings of one MailVault to
//! another by QR code, without accounts (core `transfer::phone::settings_code`), the phone's side of
//! the daemon's `transfer.settings_qr`, `settings_open` and `apply_config`. The page gathers its own
//! settings and applies the scanned ones through its stores, as on the computer; here is what only
//! the engine holds: tags, custom fields, saved views, Auto Tag rules, contacts and the AI key.
//!
//! The first two answer `{ok: false, code}` for a refusal, `code` being core's `E_…` text. Never
//! logged or put in a reply or error: the password, a frame, the bundle or the key.

use crate::db::Engine;
use crate::rpc::RpcError;
use mailvault_core::app_db::fields::GLOBAL;
use mailvault_core::transfer::app_config::{self, AppConfig};
use mailvault_core::transfer::phone::{settings_code, MAX_FRAMES, MAX_FRAME_CHARS, MIN_PASSWORD_CHARS};
use serde_json::{json, Value};
use std::collections::HashMap;
use zeroize::Zeroizing;

fn internal(e: impl std::fmt::Display) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn refused(code: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "code": code.to_string() })
}

/// Taken, not cloned: no second copy of the password stays in `params`.
fn password(params: &mut Value) -> Result<Zeroizing<String>, RpcError> {
    match params.get_mut("password") {
        Some(Value::String(s)) => Ok(Zeroizing::new(std::mem::take(s))),
        _ => Err(RpcError::Invalid("password must be a string".into())),
    }
}

fn stored_key(engine: &Engine) -> Result<Option<String>, RpcError> {
    Ok(engine.shared().read_secret(crate::ai::KEY_ID, "the AI key", "a settings code").map_err(|_| internal("the secret store refused the AI key"))?.filter(|k| !k.is_empty()))
}

/// `{password, bundle}` -> `{ok: true, frames: [svg], count, leftOut}`.
pub(crate) fn show(engine: &Engine, mut params: Value) -> Result<Value, RpcError> {
    let password = password(&mut params)?;
    let mut bundle = params.get_mut("bundle").filter(|b| b.is_object()).map(Value::take).ok_or_else(|| RpcError::Invalid("bundle must be an object".into()))?;
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Ok(refused("E_TRANSFER_PASSWORD"));
    }
    let mut cfg = engine.shared().app_db.with(app_config::snapshot).map_err(internal)?;
    // A store that cannot be read leaves its part out, never the code.
    match crate::people::export_text(engine) {
        Ok(text) => cfg.contacts = (!text.is_empty()).then_some(text),
        Err(e) => engine.shared().log(&format!("[transfer] settings code without contacts: {e:?}")),
    }
    bundle["appConfig"] = serde_json::to_value(cfg).map_err(internal)?;
    bundle["aiEndpointKey"] = json!(stored_key(engine).ok().flatten());
    match settings_code::render(&password, &bundle) {
        Ok(mut reply) => {
            reply["ok"] = json!(true);
            Ok(reply)
        }
        Err(e) => Ok(refused(e)),
    }
}

/// `{password, frames}` -> `{ok: true, bundle}`. Nothing is applied.
pub(crate) fn open(_engine: &Engine, mut params: Value) -> Result<Value, RpcError> {
    let password = password(&mut params)?;
    let frames: Vec<&str> = params["frames"]
        .as_array()
        .filter(|f| f.len() <= MAX_FRAMES)
        .and_then(|f| f.iter().map(|v| v.as_str().filter(|s| s.len() <= MAX_FRAME_CHARS)).collect())
        .ok_or_else(|| RpcError::Invalid("frames must be a list of strings".into()))?;
    Ok(match settings_code::decode(&password, &frames) {
        Ok(bundle) => json!({ "ok": true, "bundle": bundle }),
        Err(e) => refused(e),
    })
}

/// `{appConfig, accountMap, aiEndpointKey?}` -> core's merge report, `aiKeyStored`, `aiKeyError` and
/// `contactsError`, as the daemon answers. What is here stays: the code only adds.
pub(crate) fn apply_config(engine: &Engine, mut params: Value) -> Result<Value, RpcError> {
    let mut cfg: AppConfig = serde_json::from_value(params["appConfig"].take()).map_err(|_| RpcError::Invalid("appConfig is not readable".into()))?;
    let accounts: HashMap<String, String> = serde_json::from_value(params["accountMap"].take()).map_err(|_| RpcError::Invalid("accountMap must be an object".into()))?;
    // Only what the phone's own editors would save.
    cfg.fields = cfg.fields.into_iter().filter_map(crate::fields::sanitized).filter(|f| f.scope == GLOBAL || accounts.contains_key(&f.scope)).collect();
    cfg.views = cfg.views.into_iter().filter_map(|v| crate::views::checked(v).ok()).collect();
    let shared = engine.shared();
    let report = shared.app_db.with(|c| app_config::merge(c, &cfg, &accounts)).map_err(internal)?;
    crate::auto_tags::wake(shared);
    // The merge is in: whatever fails from here is named, not an error that reads as "nothing copied".
    let contacts_error = cfg.contacts.as_deref().is_some_and(|text| {
        crate::people::import_text(engine, text).map_err(|e| shared.log(&format!("[transfer] contacts not imported: {e:?}"))).is_err()
    });
    let key = params["aiEndpointKey"].as_str().map(str::trim).filter(|k| !k.is_empty());
    let (stored, key_error) = match (key, stored_key(engine)) {
        (None, _) | (Some(_), Ok(Some(_))) => (false, false),
        (Some(key), Ok(None)) => {
            let ok = engine.secrets().set(crate::ai::KEY_ID, key).is_ok();
            (ok, !ok)
        }
        (Some(_), Err(_)) => (false, true),
    };
    let mut reply = serde_json::to_value(&report).map_err(internal)?;
    reply["aiKeyStored"] = json!(stored);
    reply["aiKeyError"] = json!(key_error);
    reply["contactsError"] = json!(contacts_error);
    Ok(reply)
}
