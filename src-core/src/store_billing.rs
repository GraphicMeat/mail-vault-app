//! Store subscriptions at the MailVault billing service (`website/api/store-billing.js`): the
//! anonymous account a purchase names, and the receipt checks. The phone's engine and the desktop
//! daemon (App Store build) ask through this one client.
//!
//! The install id and receipts travel in these requests and nowhere else: a failure is a [`Fail`]
//! code, never reqwest's text (which quotes the URL), and a reply is read into a few fields.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

const BASE: &str = "https://mailvaultapp.com";
const TIMEOUT: Duration = Duration::from_secs(15);

/// Why a call gave no answer the app can use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fail {
    /// No answer: no network, a timeout, a server error or a reply that does not read.
    Network,
    /// HTTP 429, or the server's `rate_limited`.
    RateLimited,
    /// The server read the request and said no (a 4xx): an invalid receipt, a bad email.
    Refused,
    /// signin/verify: the code is wrong.
    CodeWrong,
    /// signin/verify: the code is too old.
    CodeExpired,
    /// Store verify with `restore`: HTTP 409 `install_limit`, the purchase already serves the most
    /// installs it may. The receipt itself is valid; only this install was not added.
    InstallLimit,
}

/// The store subscription as Billing shows it. Kept in the Premium cache and answered by
/// `mobile.premium.status` as `store`; no id of the purchase in it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorePlan {
    pub product_id: String,
    /// On its free trial.
    #[serde(default)]
    pub trial: bool,
    /// Set to renew; `None`: the store has not said.
    #[serde(default)]
    pub auto_renew: Option<bool>,
}

/// A store's answer: `{entitled, source, expiresMs, productId, trial, autoRenew}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreAnswer {
    pub entitled: bool,
    pub expires_ms: i64,
    pub plan: Option<StorePlan>,
    /// The server's clock when it answered (`Date`), for the clock guard.
    pub server_ms: Option<i64>,
}

/// The service's origin. Debug builds take `MV_BILLING_BASE` (tests point it at a loopback stub);
/// a release build always calls production.
pub fn base() -> String {
    #[cfg(debug_assertions)]
    if let Ok(b) = std::env::var("MV_BILLING_BASE") {
        if !b.trim().is_empty() {
            return b.trim().trim_end_matches('/').to_string();
        }
    }
    BASE.to_string()
}

/// One reply: status, the server's `Date`, and the body as JSON (`Null` when it does not read).
pub struct Reply {
    pub status: u16,
    pub server_ms: Option<i64>,
    pub body: Value,
}

/// The one HTTP client (its TLS roots and connection pool), made on first use. The engine's
/// tokio runtime is process-wide, so its pooled connections outlive a call. A core `Tracked`
/// client, so each request is on Network Activity (`billing`: host and port only, never the path
/// or query, which carry the install id).
fn client() -> &'static crate::net_activity::Tracked {
    static CLIENT: OnceLock<crate::net_activity::Tracked> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::net_activity::http_client_with("billing", reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()))
    })
}

/// Sends one request. Every transport failure is [`Fail::Network`]; the error itself is dropped
/// unread, since its text names the URL.
pub async fn call(build: impl FnOnce(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<Reply, Fail> {
    let client = client();
    let resp = client.send(build(client).header("Accept", "application/json")).await.map_err(|_| Fail::Network)?;
    let status = resp.status().as_u16();
    let server_ms = resp
        .headers()
        .get(reqwest::header::DATE)
        .and_then(|v| v.to_str().ok())
        .and_then(crate::maildir::header_date_secs)
        .map(|s| s * 1000);
    let bytes = resp.bytes().await.map_err(|_| Fail::Network)?;
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok(Reply { status, server_ms, body })
}

/// 2xx is the caller's to read; 429 is a rate limit; any other 4xx a refusal; the rest (5xx,
/// 3xx: redirects are not followed) no answer.
pub fn classify(r: &Reply) -> Result<(), Fail> {
    match r.status {
        200..=299 => Ok(()),
        429 => Err(Fail::RateLimited),
        400..=499 => Err(Fail::Refused),
        _ => Err(Fail::Network),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreBody {
    entitled: bool,
    #[serde(default)]
    expires_ms: Option<f64>,
    #[serde(default)]
    product_id: Option<String>,
    #[serde(default)]
    trial: Option<bool>,
    #[serde(default)]
    auto_renew: Option<bool>,
}

fn store_answer(r: Reply) -> Result<StoreAnswer, Fail> {
    if r.status == 409 && r.body["error"].as_str() == Some("install_limit") {
        return Err(Fail::InstallLimit);
    }
    classify(&r)?;
    let b: StoreBody = serde_json::from_value(r.body).map_err(|_| Fail::Network)?;
    let plan = b.product_id.map(|product_id| StorePlan { product_id, trial: b.trial.unwrap_or(false), auto_renew: b.auto_renew });
    Ok(StoreAnswer { entitled: b.entitled, expires_ms: b.expires_ms.map(|v| v as i64).unwrap_or(0), plan, server_ms: r.server_ms })
}

/// `POST /api/billing/store/account {installId}` -> `{purchaseId}`: the random UUID of this
/// install's anonymous account, which its purchases carry. The same one on every ask.
pub async fn purchase_id(install_id: &str) -> Result<String, Fail> {
    let url = format!("{}/api/billing/store/account", base());
    let r = call(|c| c.post(url).json(&json!({ "installId": install_id }))).await?;
    classify(&r)?;
    // StoreKit takes only a UUID.
    let id = r.body["purchaseId"].as_str().unwrap_or_default();
    let uuid = id.len() == 36 && id.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() });
    if uuid { Ok(id.to_string()) } else { Err(Fail::Network) }
}

/// `POST /api/billing/store/apple/verify {signedTransaction, installId[, restore: true
/// [, signedAppTransaction]]}`. `restore` (the user tapped Restore) lets the server bind a
/// receipt bought on another install to this one; `app_transaction` (the StoreKit 2
/// AppTransaction JWS) proves the same Apple account and is sent only with `restore`. Both are
/// left out of the body otherwise.
pub async fn verify_apple(jws: &str, install_id: &str, restore: bool, app_transaction: Option<&str>) -> Result<StoreAnswer, Fail> {
    let url = format!("{}/api/billing/store/apple/verify", base());
    let mut body = json!({ "signedTransaction": jws, "installId": install_id });
    if restore {
        body["restore"] = json!(true);
        if let Some(a) = app_transaction {
            body["signedAppTransaction"] = json!(a);
        }
    }
    store_answer(call(|c| c.post(url).json(&body)).await?)
}

/// `POST /api/billing/store/google/verify {purchaseToken, productId, installId[, restore: true]}`.
pub async fn verify_google(token: &str, product_id: &str, install_id: &str, restore: bool) -> Result<StoreAnswer, Fail> {
    let url = format!("{}/api/billing/store/google/verify", base());
    let mut body = json!({ "purchaseToken": token, "productId": product_id, "installId": install_id });
    if restore {
        body["restore"] = json!(true);
    }
    store_answer(call(|c| c.post(url).json(&body)).await?)
}
