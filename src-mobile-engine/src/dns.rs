//! Desktop's DNS lookups (daemon `handlers/dns.rs`, core `dns`) for the desktop UI the phone runs,
//! with the daemon's params and reply shapes. Each lookup is a Network Activity row under the
//! daemon's purpose; one from a message is shown as the reading account's.
//!
//! - `mobile.dkimKey {domain, selector, accountEmail?}` -> `{key}` (`null`: none, or a name off
//!   the message that is not a DNS name, which asks nobody).
//! - `mobile.dnsMailHealth {domain, newImapHost?}` -> core's health object.
//! - `mobile.resolveEmailSettings {domain}` -> core's settings object.

use crate::db::Engine;
use crate::net::block_on;
use crate::rpc::{parse, RpcError};
use mailvault_core::{dns, net_activity};
use serde::Deserialize;
use serde_json::{json, Value};

/// A name read off a message, checked before it is put in a DNS query (the daemon's rule): dotted
/// labels of letters, digits, `-` and (for a selector) `_`.
fn dns_name_ok(name: &str, selector: bool) -> bool {
    !name.is_empty()
        && name.len() <= 253
        && (selector || name.contains('.'))
        && !name.starts_with('.')
        && !name.contains("..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || (selector && c == '_'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DkimParams {
    #[serde(default)]
    domain: String,
    #[serde(default)]
    selector: String,
    #[serde(default)]
    account_email: Option<String>,
}

pub(crate) fn dkim_key(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DkimParams = parse(params)?;
    let clean = |s: &str| s.trim().trim_end_matches('.').to_ascii_lowercase();
    let (domain, selector) = (clean(&p.domain), clean(&p.selector));
    if !dns_name_ok(&domain, false) || !dns_name_ok(&selector, true) {
        return Ok(json!({ "key": null }));
    }
    let lookup = net_activity::with_purpose("open message", dns::dkim_key_for(&domain, &selector));
    let found = match p.account_email.filter(|e| !e.trim().is_empty()) {
        Some(email) => block_on(net_activity::with_account(email, lookup)),
        None => block_on(lookup),
    };
    let key = found.unwrap_or_else(|e| {
        engine.shared().log(&format!("[dkim] {selector}._domainkey.{domain}: {e}"));
        None
    });
    Ok(json!({ "key": key }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DomainParams {
    domain: String,
    #[serde(default)]
    new_imap_host: Option<String>,
}

fn domain_of(params: Value) -> Result<DomainParams, RpcError> {
    let p: DomainParams = parse(params)?;
    if p.domain.trim().is_empty() {
        return Err(RpcError::Invalid("Missing domain".into()));
    }
    Ok(p)
}

fn answer<T: serde::Serialize>(found: Result<T, String>) -> Result<Value, RpcError> {
    serde_json::to_value(found.map_err(RpcError::Internal)?).map_err(|e| RpcError::Internal(e.to_string()))
}

pub(crate) fn mail_health(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p = domain_of(params)?;
    answer(block_on(net_activity::with_purpose("account setup", dns::mail_dns_health(p.domain.trim(), p.new_imap_host.as_deref()))))
}

pub(crate) fn resolve_email_settings(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p = domain_of(params)?;
    answer(block_on(net_activity::with_purpose("account setup", dns::resolve_email_settings(p.domain.trim()))))
}
