//! Desktop's alias discovery (daemon `aliases.discover` / `.refresh` / `.dismiss`, core `aliases`)
//! for the desktop UI the phone runs, over the account settings `aliases` and `dismissedAliases`
//! (`account_settings.rs`), the lists `aliases.list/add/remove` read and write on the phone.
//!
//! - `mobile.aliases.discover {accountId}` -> `{provider, detected}`. `provider`: Gmail over OAuth
//!   (core `fetch_gmail_send_as`, with the account's token) or a JMAP server's identities (core
//!   `fetch_jmap_aliases`; when it lists them, the mail is not mined); else `unsupported`. Shown on
//!   Network Activity as the account's. `detected`: the senders of the account's Sent folder the
//!   phone holds (`sent_from`). The phone keeps no delivery headers, so nothing is `delivered_to`.
//! - `mobile.aliases.refresh {accountId, loginEmail?}` -> `{added, suggestions, providerStatus,
//!   aliases, dismissed, displayName}`: discover, then core `merge_discovery` into the account's
//!   lists, written back. The stored aliases keep `{address, name, source?, signature?}`.
//! - `mobile.aliases.dismiss {accountId, address}` -> `{aliases, dismissed}`: never offered again.
//!
//! Network lookups run on the RPC thread, as `bimi.rs` does; nothing here logs an address or token.

use crate::accounts::{load_account, AccountRow};
use crate::db::Engine;
use crate::net::block_on;
use crate::rpc::{parse, RpcError};
use crate::secrets::Credential;
use mailvault_core::aliases::{self, list, ProviderAliases, ProviderStatus, Source};
use mailvault_core::net_activity::with_account;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn account(engine: &Engine, id: &str) -> Result<AccountRow, RpcError> {
    load_account(engine.shared(), id).map_err(internal)?.ok_or_else(|| RpcError::Invalid("no such account".into()))
}

/// The provider's list, or why there is none.
fn provider(engine: &Engine, id: &str, row: &AccountRow) -> ProviderAliases {
    let shared = engine.shared();
    let described = json!({
        "email": row.email,
        "authType": row.auth,
        "oauth2Provider": row.provider.clone().unwrap_or_default(),
        "oauth2Transport": if row.kind == "graph" { "graph" } else { "" },
        "imapHost": row.imap_host,
        "jmapSessionUrl": row.jmap_url.clone().unwrap_or_default(),
    });
    if aliases::is_jmap(&described) {
        let cred = match shared.read_secret(id, "the account's credentials", "an alias lookup") {
            Ok(Some(s)) => Credential::parse(&s),
            _ => return ProviderAliases::empty(ProviderStatus::Error),
        };
        let Ok(config) = crate::net::core_config(row, &cred) else { return ProviderAliases::empty(ProviderStatus::Error) };
        return block_on(with_account(row.email.clone(), aliases::fetch_jmap_aliases(&config)));
    }
    if !aliases::is_gmail_oauth(&described) {
        return ProviderAliases::empty(ProviderStatus::Unsupported);
    }
    match crate::oauth::access_token(shared, id) {
        Ok(token) => block_on(with_account(row.email.clone(), aliases::fetch_gmail_send_as(&token, &row.email))),
        // No token the phone can use: the provider half is refused, never an RPC error.
        Err(_) => ProviderAliases::empty(ProviderStatus::Denied),
    }
}

/// The senders of the newest [`aliases::SCAN_LIMIT`] messages of the account's Sent folder.
fn detected(engine: &Engine, id: &str, login: &str) -> Result<Vec<aliases::DetectedAlias>, RpcError> {
    let rows: Vec<Value> = engine
        .read(|c| {
            let sent = match crate::account_settings::sent_folder_in(c, id)? {
                Some(path) => path,
                None => c
                    .query_row("SELECT path FROM folders WHERE account_id = ?1 AND special_use = '\\Sent' LIMIT 1", [id], |r| r.get(0))
                    .optional()?
                    .unwrap_or_else(|| "Sent".to_string()),
            };
            let mut st = c.prepare_cached(
                "SELECT uid, from_name, from_address FROM messages WHERE account_id = ?1 AND folder = ?2 ORDER BY date_ms DESC, uid DESC LIMIT ?3",
            )?;
            let rows = st
                .query_map(rusqlite::params![id, sent, aliases::SCAN_LIMIT as i64], |r| {
                    Ok(json!({ "uid": r.get::<_, i64>(0)?, "from": { "name": r.get::<_, String>(1)?, "address": r.get::<_, String>(2)? } }))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .map_err(internal)?;
    Ok(aliases::merge([aliases::rank(Source::SentFrom, &aliases::senders_of_rows(&rows), login)]))
}

fn discover_for(engine: &Engine, id: &str) -> Result<(AccountRow, Value), RpcError> {
    let row = account(engine, id)?;
    let provider = provider(engine, id, &row);
    // A JMAP server that lists the identities is the whole answer, as on desktop.
    let detected = if row.kind == "jmap" && provider.status == ProviderStatus::Ok { Vec::new() } else { detected(engine, id, &row.email)? };
    Ok((row, json!({ "provider": provider, "detected": detected })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscoverParams {
    account_id: String,
}

pub(crate) fn discover(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DiscoverParams = parse(params)?;
    Ok(discover_for(engine, &p.account_id)?.1)
}

/// The account's `aliases` and `dismissedAliases`.
fn lists(engine: &Engine, id: &str) -> Result<(Vec<Value>, Vec<String>), RpcError> {
    let settings = crate::account_settings::get(engine, json!({ "accountId": id }))?;
    let aliases = settings["aliases"].as_array().cloned().unwrap_or_default();
    let dismissed = settings["dismissedAliases"].as_array().map(|d| d.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
    Ok((aliases, dismissed))
}

fn store(engine: &Engine, id: &str, values: Value) -> Result<Value, RpcError> {
    crate::account_settings::set(engine, json!({ "accountId": id, "values": values }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RefreshParams {
    account_id: String,
    #[serde(default)]
    #[allow(dead_code)]
    login_email: Option<String>,
}

pub(crate) fn refresh(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RefreshParams = parse(params)?;
    let (row, found) = discover_for(engine, &p.account_id)?;
    let (aliases, dismissed) = lists(engine, &p.account_id)?;
    // The phone names an account by its address until the user gives it a name.
    let name = if row.display_name.trim().eq_ignore_ascii_case(row.email.trim()) { "" } else { row.display_name.as_str() };
    let merged = list::merge_discovery(&aliases, &dismissed, &row.email, name, &found);
    let mut values = serde_json::Map::new();
    if merged.changed {
        values.insert("aliases".into(), json!(merged.aliases));
    }
    if let Some(n) = &merged.display_name {
        values.insert("displayName".into(), json!(n));
    }
    if !values.is_empty() {
        store(engine, &p.account_id, Value::Object(values))?;
    }
    Ok(json!({
        "added": merged.added,
        "suggestions": merged.suggestions,
        "providerStatus": merged.provider_status,
        "aliases": merged.aliases,
        "dismissed": dismissed,
        "displayName": merged.display_name,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DismissParams {
    account_id: String,
    address: String,
}

pub(crate) fn dismiss(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DismissParams = parse(params)?;
    let (aliases, dismissed) = lists(engine, &p.account_id)?;
    let next = list::dismiss(&dismissed, &p.address);
    if next != dismissed {
        store(engine, &p.account_id, json!({ "dismissedAliases": next }))?;
    }
    Ok(json!({ "aliases": aliases, "dismissed": next }))
}
