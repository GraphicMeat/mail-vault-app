//! `mobile.gravatar.get {accountId}`: the account's Gravatar picture, desktop's `gravatar` (daemon
//! `handlers/unsubscribe.rs`) on the phone. Only the SHA-256 of the account's address leaves
//! (core `gravatar`), shown on Network Activity as the account's. Answers, picture or none, are
//! kept a week in the phone's core `app.db` (`bimi_cache`, under a hashed key); a failed lookup
//! says nothing and is not kept. The app asks only while "Load account pictures from Gravatar" is
//! on (`gravatarEnabled`) and privacy mode is off.
//!
//! -> `{image: "data:image/...;base64,..." | null}`.

use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::clock::now_ms;
use mailvault_core::gravatar;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    account_id: String,
}

pub(crate) fn get(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let email = engine
        .read(|c| c.query_row("SELECT email FROM accounts WHERE id = ?1", [&p.account_id], |r| r.get::<_, String>(0)).optional())
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    let Some(email) = email else { return Ok(json!({ "image": null })) };
    let Some(key) = gravatar::cache_key(&email) else { return Ok(json!({ "image": null })) };
    let net_log = &engine.shared().net_log;
    if let Some(hit) = net_log.read(|c| gravatar::cache_get(c, &key, now_ms())).map_err(RpcError::Internal)? {
        return Ok(json!({ "image": hit }));
    }
    let lookup = email.clone();
    let image = match crate::net::block_on(mailvault_core::net_activity::with_account(email, async move { gravatar::fetch(&lookup).await })) {
        Ok(image) => image,
        Err(_) => return Ok(json!({ "image": null })),
    };
    net_log.read(|c| gravatar::cache_put(c, &key, image.as_deref(), now_ms())).map_err(RpcError::Internal)?;
    Ok(json!({ "image": image }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn engine() -> (tempfile::TempDir, Engine) {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        (tmp, e)
    }

    #[test]
    fn an_account_the_phone_does_not_have_gets_no_lookup() {
        let (_tmp, e) = engine();
        let v = e.rpc("mobile.gravatar.get", json!({ "accountId": "nope" })).unwrap();
        assert_eq!(v["image"], Value::Null);
    }
}
