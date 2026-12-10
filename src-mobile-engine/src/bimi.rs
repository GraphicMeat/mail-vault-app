//! `mobile.bimi.logo {accountId, domain, authenticationResults}`: the sender's BIMI logo, desktop's
//! `bimi_logo` (daemon `handlers/unsubscribe.rs`) on the phone. No lookup at all unless the
//! receiving server's Authentication-Results say this message passed DMARC for exactly this From
//! domain; then the domain's BIMI record (only under an enforcing DMARC policy, core `dns`) names an
//! https SVG, fetched through core's SSRF gate and shown on Network Activity as the account's.
//! Answers, found or not, are kept in the phone's core `app.db` (`bimi_cache`: a week for a logo,
//! a day for none); a failed fetch says nothing about the domain and is not kept.
//!
//! -> `{logo: "data:image/svg+xml;base64,..." | null}`.

use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::app_db::unsubscribe as store;
use mailvault_core::bimi::{data_uri, svg_ok, valid_domain, NEGATIVE_TTL_MS, TTL_MS};
use mailvault_core::clock::now_ms;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    account_id: String,
    domain: String,
    #[serde(default)]
    authentication_results: String,
}

/// `Ok(None)`: the domain has no logo (worth keeping). `Err`: the fetch failed.
fn fetch(domain: &str, account_email: String) -> Result<Option<Vec<u8>>, String> {
    crate::net::block_on(mailvault_core::net_activity::with_account(account_email, async {
        let lookup = mailvault_core::dns::bimi_logo_url_for(domain);
        let Some(url) = mailvault_core::net_activity::with_purpose("open message", lookup).await? else {
            return Ok(None);
        };
        let mut response = mailvault_core::guarded_http::send_guarded(&url, "open message", TIMEOUT, true, |c, u| c.get(u)).await?;
        let status = response.status();
        if status.is_server_error() {
            return Err(format!("http {}", status.as_u16()));
        }
        let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if !status.is_success() || !svg_ok(&content_type, response.content_length().unwrap_or(0) as usize) {
            return Ok(None);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| format!("read failed: {e}"))? {
            body.extend_from_slice(&chunk);
            if !svg_ok(&content_type, body.len()) {
                return Ok(None);
            }
        }
        Ok(Some(body))
    }))
}

pub(crate) fn logo(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let domain = p.domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if !valid_domain(&domain) || !mailvault_core::unsubscribe::dmarc_pass_for(&p.authentication_results, &domain) {
        return Ok(json!({ "logo": null }));
    }
    let as_logo = |svg: Option<Vec<u8>>| json!({ "logo": svg.map(|b| data_uri(&b)) });
    let net_log = &engine.shared().net_log;
    if let Some(hit) = net_log.read(|c| store::bimi_get(c, &domain, now_ms())).map_err(RpcError::Internal)? {
        return Ok(as_logo(hit));
    }
    let account_email = engine
        .read(|c| c.query_row("SELECT email FROM accounts WHERE id = ?1", [&p.account_id], |r| r.get::<_, String>(0)).optional())
        .map_err(|e| RpcError::Internal(e.to_string()))?
        .unwrap_or_default();
    let svg = match fetch(&domain, account_email) {
        Ok(svg) => svg,
        Err(_) => return Ok(json!({ "logo": null })),
    };
    let ttl = if svg.is_some() { TTL_MS } else { NEGATIVE_TTL_MS };
    net_log.read(|c| store::bimi_put(c, &domain, svg.as_deref(), now_ms() + ttl)).map_err(RpcError::Internal)?;
    Ok(as_logo(svg))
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

    const PASS: &str = "mx.test; dmarc=pass header.from=brand.test";

    #[test]
    fn no_dmarc_pass_for_the_domain_means_no_lookup() {
        let (_tmp, e) = engine();
        // A logo kept for the domain is still not handed to a message that did not pass.
        e.shared().net_log.read(|c| store::bimi_put(c, "brand.test", Some(b"<svg/>"), i64::MAX)).unwrap();
        for auth in ["", "mx.test; dmarc=fail header.from=brand.test", "mx.test; dmarc=pass header.from=other.test"] {
            let v = e.rpc("mobile.bimi.logo", json!({ "accountId": "a1", "domain": "brand.test", "authenticationResults": auth })).unwrap();
            assert_eq!(v["logo"], Value::Null, "{auth}");
        }
        let v = e.rpc("mobile.bimi.logo", json!({ "accountId": "a1", "domain": "localhost", "authenticationResults": PASS })).unwrap();
        assert_eq!(v["logo"], Value::Null);
    }

    #[test]
    fn a_kept_answer_is_used_without_the_network() {
        let (_tmp, e) = engine();
        e.shared().net_log.read(|c| store::bimi_put(c, "brand.test", Some(b"<svg/>"), i64::MAX)).unwrap();
        let v = e.rpc("mobile.bimi.logo", json!({ "accountId": "a1", "domain": "Brand.test.", "authenticationResults": PASS })).unwrap();
        assert_eq!(v["logo"], "data:image/svg+xml;base64,PHN2Zy8+");
        e.shared().net_log.read(|c| store::bimi_put(c, "none.test", None, i64::MAX)).unwrap();
        let v = e
            .rpc("mobile.bimi.logo", json!({ "accountId": "a1", "domain": "none.test", "authenticationResults": "mx.test; dmarc=pass header.from=none.test" }))
            .unwrap();
        assert_eq!(v["logo"], Value::Null);
    }
}
