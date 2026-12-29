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
use mailvault_core::store_billing::{self as store, base, classify, Reply};
pub(crate) use mailvault_core::store_billing::{Fail, StoreAnswer, StorePlan};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Sends one request ([`store::call`]), waited for on the engine's runtime.
fn call(build: impl FnOnce(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<Reply, Fail> {
    block_on(store::call(build))
}

/// The UUID this install's purchases carry ([`store::purchase_id`]).
pub(crate) fn purchase_id(install_id: &str) -> Result<String, Fail> {
    block_on(store::purchase_id(install_id))
}

pub(crate) fn verify_apple(jws: &str, install_id: &str, restore: bool, app_transaction: Option<&str>) -> Result<StoreAnswer, Fail> {
    block_on(store::verify_apple(jws, install_id, restore, app_transaction))
}

pub(crate) fn verify_google(token: &str, product_id: &str, install_id: &str, restore: bool) -> Result<StoreAnswer, Fail> {
    block_on(store::verify_google(token, product_id, install_id, restore))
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

pub(crate) fn platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else {
        "ios"
    }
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

/// `POST /api/billing/signin/start {email, lang?, requestId, wait, platform}`: the server mails a 6-digit code (in
/// `lang` when it has that language), the request ref in the mail's subject. `{ok: true}` whether
/// or not the address is a subscriber's. `wait`: this request's secret, for [`signin_wait`].
pub(crate) fn signin_start(email: &str, lang: Option<&str>, request_id: &str, wait: &str) -> Result<(), Fail> {
    let url = format!("{}/api/billing/signin/start", base());
    let mut body = json!({ "email": email, "requestId": request_id, "wait": wait, "platform": platform() });
    if let Some(l) = lang {
        body["lang"] = json!(l);
    }
    classify(&call(|c| c.post(url).json(&body))?)
}

/// `POST /api/billing/signin/wait {waits}` -> the customer id once the mail's button was pressed for
/// one of these requests, on whatever device the mail was opened; none until then.
pub(crate) fn signin_wait(waits: &[String]) -> Result<Option<String>, Fail> {
    let url = format!("{}/api/billing/signin/wait", base());
    let r = call(|c| c.post(url).json(&json!({ "waits": waits })))?;
    classify(&r)?;
    Ok(text(&r.body["customerId"]))
}

/// `POST /api/billing/activate {token}` -> the customer id: the one-time token of the sign-in
/// mail's link, or of the website's welcome page. Used up or too old (410) is [`Fail::CodeExpired`].
pub(crate) fn activate(token: &str) -> Result<String, Fail> {
    let url = format!("{}/api/billing/activate", base());
    let r = call(|c| c.post(url).json(&json!({ "token": token })))?;
    if r.body.get("error").and_then(Value::as_str) == Some("invalid_token") {
        return Err(Fail::CodeExpired);
    }
    classify(&r)?;
    text(&r.body["customerId"]).ok_or(Fail::Network)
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
