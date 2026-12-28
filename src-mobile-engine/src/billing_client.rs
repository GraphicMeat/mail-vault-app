//! The engine's calls to the MailVault billing service (`website/api`): store receipt checks, the
//! web subscription status and its device list (and freeing a device's place), and the verified
//! web sign-in. JSON over HTTPS with a 15 s limit, run
//! through [`net::block_on`](crate::net::block_on).
//!
//! The install id, the web customer id and receipts travel in these requests and nowhere else: a
//! failure is a [`Fail`] code, never reqwest's text (which quotes the URL, query and all), and a
//! reply is read into the few fields the engine uses, never kept or logged whole (the status
//! answer also carries the customer's email and every other device's client id).

use crate::net::block_on;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use serde_json::{json, Value};
use std::time::Duration;

const BASE: &str = "https://mailvaultapp.com";
const TIMEOUT: Duration = Duration::from_secs(15);

/// Why a call gave no answer the engine can use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fail {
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
pub(crate) struct StorePlan {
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
pub(crate) struct StoreAnswer {
    pub entitled: bool,
    pub expires_ms: i64,
    pub plan: Option<StorePlan>,
    /// The server's clock when it answered (`Date`), for the clock guard.
    pub server_ms: Option<i64>,
}

/// The device another sign-in signed out (`replacedClient`), without its client id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Replaced {
    pub client_name: Option<String>,
    pub platform: Option<String>,
    pub last_seen_ms: Option<i64>,
}

/// What the engine reads of `subscription-status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WebAnswer {
    /// `clientAccessGranted`: Premium and this install is one of the account's active clients.
    pub granted: bool,
    /// `premiumAccess`: the subscription grants Premium, whatever this install's place.
    pub premium_access: bool,
    /// `currentPeriodEnd` as epoch ms.
    pub period_end_ms: Option<i64>,
    pub replaced: Option<Replaced>,
    pub server_ms: Option<i64>,
    /// What desktop's Billing page shows of the subscription.
    pub plan: Plan,
}

/// The website subscription as desktop's Billing page shows it: who is signed in, the plan, and
/// when it renews or ends. Kept in the Premium cache (`premium.state`) and answered by
/// `mobile.premium.status` as `web`; no id in it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub interval: Option<String>,
    #[serde(default)]
    pub cancel_at_period_end: bool,
    #[serde(default)]
    pub current_period_end: Option<i64>,
}

/// What `register=1` sends beside the ids, so the account's device list names this phone. Kept as
/// JSON in `settings` while a registration is pending (`premium.webRegister`); no secret.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientInfo {
    pub name: Option<String>,
    pub app_version: Option<String>,
    pub os_version: Option<String>,
}

impl ClientInfo {
    /// This phone, named "MailVault for iPhone" / "MailVault for Android" unless the page names it.
    pub(crate) fn phone(name: Option<String>, app_version: Option<String>, os_version: Option<String>) -> ClientInfo {
        let default = if platform() == "android" { "MailVault for Android" } else { "MailVault for iPhone" };
        ClientInfo { name: Some(name.unwrap_or_else(|| default.to_string())), app_version, os_version }
    }
}

/// The service's origin. Debug builds take `MV_BILLING_BASE` (tests point it at a loopback stub);
/// a release build always calls production.
fn base() -> String {
    #[cfg(debug_assertions)]
    if let Ok(b) = std::env::var("MV_BILLING_BASE") {
        if !b.trim().is_empty() {
            return b.trim().trim_end_matches('/').to_string();
        }
    }
    BASE.to_string()
}

pub(crate) fn platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else {
        "ios"
    }
}

/// One reply: status, the server's `Date`, and the body as JSON (`Null` when it does not read).
struct Reply {
    status: u16,
    server_ms: Option<i64>,
    body: Value,
}

/// The one HTTP client (its TLS roots and connection pool), made on first use. The engine's
/// tokio runtime is process-wide, so its pooled connections outlive a call. A core `Tracked`
/// client, so each request is on Network Activity (`billing`: host and port only, never the path
/// or query, which carry the install id).
fn client() -> &'static mailvault_core::net_activity::Tracked {
    static CLIENT: OnceLock<mailvault_core::net_activity::Tracked> = OnceLock::new();
    CLIENT.get_or_init(|| {
        mailvault_core::net_activity::http_client_with("billing", reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()))
    })
}

/// Sends one request. Every transport failure is [`Fail::Network`]; the error itself is dropped
/// unread, since its text names the URL.
fn call(build: impl FnOnce(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<Reply, Fail> {
    block_on(async move {
        let client = client();
        let resp = client.send(build(client).header("Accept", "application/json")).await.map_err(|_| Fail::Network)?;
        let status = resp.status().as_u16();
        let server_ms = resp
            .headers()
            .get(reqwest::header::DATE)
            .and_then(|v| v.to_str().ok())
            .and_then(mailvault_core::maildir::header_date_secs)
            .map(|s| s * 1000);
        let bytes = resp.bytes().await.map_err(|_| Fail::Network)?;
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        Ok(Reply { status, server_ms, body })
    })
}

/// 2xx is the caller's to read; 429 is a rate limit; any other 4xx a refusal; the rest (5xx,
/// 3xx: redirects are not followed) no answer.
fn classify(r: &Reply) -> Result<(), Fail> {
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
pub(crate) fn purchase_id(install_id: &str) -> Result<String, Fail> {
    let url = format!("{}/api/billing/store/account", base());
    let r = call(|c| c.post(url).json(&json!({ "installId": install_id })))?;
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
pub(crate) fn verify_apple(jws: &str, install_id: &str, restore: bool, app_transaction: Option<&str>) -> Result<StoreAnswer, Fail> {
    let url = format!("{}/api/billing/store/apple/verify", base());
    let mut body = json!({ "signedTransaction": jws, "installId": install_id });
    if restore {
        body["restore"] = json!(true);
        if let Some(a) = app_transaction {
            body["signedAppTransaction"] = json!(a);
        }
    }
    store_answer(call(|c| c.post(url).json(&body))?)
}

/// `POST /api/billing/store/google/verify {purchaseToken, productId, installId[, restore: true]}`.
pub(crate) fn verify_google(token: &str, product_id: &str, install_id: &str, restore: bool) -> Result<StoreAnswer, Fail> {
    let url = format!("{}/api/billing/store/google/verify", base());
    let mut body = json!({ "purchaseToken": token, "productId": product_id, "installId": install_id });
    if restore {
        body["restore"] = json!(true);
    }
    store_answer(call(|c| c.post(url).json(&body))?)
}

/// Epoch ms of a status date: the ISO string mysql2 dates serialize to, or a number.
fn date_ms(v: &Value) -> Option<i64> {
    match v {
        Value::String(s) => crate::sync::rfc3339_ms(s),
        Value::Number(n) => n.as_f64().map(|f| f as i64),
        _ => None,
    }
}

fn text(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// One of the account's active devices (`activeClients`). `client_id` stays in the engine: the
/// page gets an opaque key for it (`premium::devices`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Device {
    pub client_id: String,
    pub name: Option<String>,
    pub platform: Option<String>,
    pub app_version: Option<String>,
    pub last_seen_ms: Option<i64>,
}

/// The account's device list and how many it may hold (`clientLimit`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Devices {
    pub limit: Option<i64>,
    pub devices: Vec<Device>,
}

fn devices_of(b: &Value) -> Devices {
    let devices = b["activeClients"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|c| {
                    Some(Device {
                        client_id: text(&c["clientId"])?,
                        name: text(&c["clientName"]),
                        platform: text(&c["platform"]),
                        app_version: text(&c["appVersion"]),
                        last_seen_ms: date_ms(&c["lastSeenAt"]),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Devices { limit: b["clientLimit"].as_i64(), devices }
}

/// The status endpoint read for its device list only: no registration, by customer id.
pub(crate) fn web_devices(customer_id: &str, client_id: &str) -> Result<Devices, Fail> {
    let r = status_call(customer_id, client_id, None)?;
    Ok(devices_of(&r.body))
}

/// `POST /api/billing/unregister-client {customerId, clientId}` -> the device list after it.
/// Never by email.
pub(crate) fn unregister_client(customer_id: &str, client_id: &str) -> Result<Devices, Fail> {
    let url = format!("{}/api/billing/unregister-client", base());
    let body = json!({ "customerId": customer_id, "clientId": client_id });
    let r = call(|c| c.post(url).json(&body))?;
    classify(&r)?;
    if !r.body.is_object() {
        return Err(Fail::Network);
    }
    Ok(devices_of(&r.body))
}

/// The status call itself; a reply whose body is not an object is no answer.
fn status_call(customer_id: &str, client_id: &str, register: Option<&ClientInfo>) -> Result<Reply, Fail> {
    let mut url = url::Url::parse(&format!("{}/api/billing/subscription-status", base())).map_err(|_| Fail::Network)?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("customerId", customer_id).append_pair("clientId", client_id);
        if let Some(info) = register {
            q.append_pair("register", "1").append_pair("platform", platform());
            for (k, v) in [("appVersion", &info.app_version), ("osVersion", &info.os_version), ("clientName", &info.name)] {
                if let Some(v) = v {
                    q.append_pair(k, v);
                }
            }
        }
    }
    let r = call(|c| c.get(url))?;
    match r.status {
        200..=299 => {}
        429 => return Err(Fail::RateLimited),
        // A customer id the server no longer knows answers 200 with no subscription; any other
        // status is no answer.
        _ => return Err(Fail::Network),
    }
    if !r.body.is_object() {
        return Err(Fail::Network);
    }
    Ok(r)
}

/// `GET /api/billing/subscription-status?customerId&clientId[&register=1&platform&appVersion&osVersion&clientName]`.
/// `client_id` is this install's id. `register` only on the first status call after a verified
/// sign-in code: the server's register path takes a revoked client back with no limit check.
/// Never by email (anyone can type one).
pub(crate) fn web_status(customer_id: &str, client_id: &str, register: Option<&ClientInfo>) -> Result<WebAnswer, Fail> {
    let r = status_call(customer_id, client_id, register)?;
    let b = &r.body;
    let replaced = b.get("replacedClient").filter(|v| v.is_object()).map(|v| Replaced {
        client_name: text(&v["clientName"]),
        platform: text(&v["platform"]),
        last_seen_ms: date_ms(&v["lastSeenAt"]),
    });
    Ok(WebAnswer {
        granted: b["clientAccessGranted"].as_bool().unwrap_or(false),
        premium_access: b["premiumAccess"].as_bool().unwrap_or(false),
        period_end_ms: date_ms(&b["currentPeriodEnd"]),
        replaced,
        server_ms: r.server_ms,
        plan: Plan {
            email: text(&b["customerEmail"]),
            status: text(&b["status"]),
            interval: text(&b["interval"]),
            cancel_at_period_end: b["cancelAtPeriodEnd"].as_bool().unwrap_or(false),
            current_period_end: date_ms(&b["currentPeriodEnd"]),
        },
    })
}

/// `POST /api/billing/signin/start {email, lang?, requestId}`: the server mails a 6-digit code (in
/// `lang` when it has that language), the request ref in the mail's subject. `{ok: true}` whether
/// or not the address is a subscriber's.
pub(crate) fn signin_start(email: &str, lang: Option<&str>, request_id: &str) -> Result<(), Fail> {
    let url = format!("{}/api/billing/signin/start", base());
    let mut body = json!({ "email": email, "requestId": request_id });
    if let Some(l) = lang {
        body["lang"] = json!(l);
    }
    classify(&call(|c| c.post(url).json(&body))?)
}

/// `POST /api/billing/signin/verify {email, code, requestIds?}` -> the customer id. `request_ids`:
/// this phone's live request refs; the server matches and spends only their codes (none: only
/// codes asked for without a ref). The server's `error` is read whatever the HTTP status; a 4xx
/// without a known one is [`Fail::Refused`].
pub(crate) fn signin_verify(email: &str, code: &str, request_ids: &[String]) -> Result<String, Fail> {
    let url = format!("{}/api/billing/signin/verify", base());
    let mut body = json!({ "email": email, "code": code });
    if !request_ids.is_empty() {
        body["requestIds"] = json!(request_ids);
    }
    let r = call(|c| c.post(url).json(&body))?;
    match r.body.get("error").and_then(Value::as_str) {
        Some("code_wrong") => return Err(Fail::CodeWrong),
        Some("code_expired") => return Err(Fail::CodeExpired),
        Some("rate_limited") => return Err(Fail::RateLimited),
        _ => {}
    }
    // A refusal that names no code reason (a malformed address, a missing field) stays
    // `Refused`: the code was never judged, so it is not called wrong.
    classify(&r)?;
    text(&r.body["customerId"]).ok_or(Fail::Network)
}
