//! Each account's own settings: rows `acct.<accountId>.<name>` of the `settings` table (no schema
//! of their own), read and written by the page through `mobile.accountSettings.get` / `.set`, and
//! written by a desktop import for the accounts it adds ([`apply_import`]).
//!
//! | name            | stored as                     | default (the phone without it)        |
//! |-----------------|-------------------------------|---------------------------------------|
//! | `hidden`        | `true` / `false`              | `false`: in every list                |
//! | `signature`     | JSON `{html, text, enabled}`  | none                                  |
//! | `sendAs`        | address, `""` = the login     | `""`                                  |
//! | `aliases`       | JSON `[{address, name, source?, signature?}]` | `[]`                  |
//! | `dismissedAliases` | JSON `[address]`, lowercased: never offered again (core `aliases::list`) | `[]` |
//! | `sentFolder`    | folder path                   | none: the phone finds its Sent folder |
//! | `notify`        | `true` / `false`              | `true`                                |
//! | `notifyFolders` | JSON `[path]`                 | `["INBOX"]`                           |
//! | `quietHours`    | JSON `{enabled, start, end}`  | none                                  |
//!
//! `displayName` and `color` (`#rrggbb`, the avatar's and the All Inboxes dot's colour, desktop's
//! `accountColors`; `null`: the one hashed from the address) are the account row's own columns,
//! read and written here too.
//! `offlineWindow` (`acct.<id>.offlineWindow`) shares the table but belongs to the offline
//! settings (`mobile.offline.*`); this module never writes it from the page.
//!
//! A hidden account stays an account (it syncs, it can be shown again in Settings): only the
//! account switcher, the folder drawer's account list and All Inboxes leave it out.
//! `notify` takes effect only while notifications are on (`notifications`): an import never turns
//! them on, since that needs the system's permission. `notify`, `notifyFolders` and `quietHours`
//! (with the `importantSenders` preference) decide what a background run posts, under desktop's
//! policy (`background.rs`).

use crate::backend::Identity;
use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use crate::settings::{get_in, put_in};
use mailvault_core::transfer::phone::{hex_color, PhoneAccountSettings, PhoneAlias};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Map, Value};

/// The page may read and write these (besides `displayName`).
pub(crate) const NAMES: &[&str] = &["hidden", "signature", "sendAs", "aliases", "dismissedAliases", "sentFolder", "notify", "notifyFolders", "quietHours", "image"];
/// Longest signature (html and text each), in characters: a logo is a data URL inside it.
const MAX_SIGNATURE: usize = 1024 * 1024;
/// Longest display name, in characters.
const MAX_NAME: usize = 200;

pub(crate) fn key(account_id: &str, name: &str) -> String {
    format!("acct.{account_id}.{name}")
}

/// SQL for the own picture of an account `{account}` (its `acct.<id>.image` row), NULL when none.
pub(crate) const IMAGE_SQL: &str = "(SELECT s.value FROM settings s WHERE s.key = 'acct.' || {account} || '.image')";

/// SQL true for an account `{account}` hidden by its `acct.<id>.hidden` row.
pub(crate) const HIDDEN_SQL: &str = "EXISTS (SELECT 1 FROM settings s WHERE s.key = 'acct.' || {account} || '.hidden' AND s.value = 'true')";

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn one_line(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !s.contains(['\n', '\r'])
}

fn address(s: &str) -> bool {
    one_line(s, 320) && (s.is_empty() || s.find('@').is_some_and(|i| i > 0 && i + 1 < s.len()) && !s.contains(char::is_whitespace))
}

fn hhmm(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5 && b[2] == b':' && s[..2].parse::<u8>().is_ok_and(|h| h < 24) && s[3..].parse::<u8>().is_ok_and(|m| m < 60)
}

/// `value` as stored under `name`, or `None` when it is not one `name` takes.
pub(crate) fn encode(name: &str, value: &Value) -> Option<String> {
    match name {
        "hidden" | "notify" => value.as_bool().map(|b| b.to_string()),
        "signature" => {
            let o = value.as_object()?;
            let text = |k: &str| match o.get(k) {
                None | Some(Value::Null) => Some(String::new()),
                Some(Value::String(s)) if s.chars().count() <= MAX_SIGNATURE => Some(s.clone()),
                _ => None,
            };
            let enabled = match o.get("enabled") {
                None | Some(Value::Null) => true,
                Some(Value::Bool(b)) => *b,
                _ => return None,
            };
            Some(json!({ "html": text("html")?, "text": text("text")?, "enabled": enabled }).to_string())
        }
        "sendAs" => value.as_str().filter(|s| address(s)).map(str::to_string),
        "aliases" => {
            let list = value.as_array()?;
            if list.len() > 100 {
                return None;
            }
            let mut out = Vec::with_capacity(list.len());
            for a in list {
                let addr = a.get("address")?.as_str().filter(|s| !s.is_empty() && address(s))?;
                let name = match a.get("name") {
                    None | Some(Value::Null) => "",
                    Some(Value::String(s)) if one_line(s, MAX_NAME) => s,
                    _ => return None,
                };
                let mut alias = json!({ "address": addr, "name": name });
                // Desktop's record: where it came from, and its own signature (`{html, text}`).
                if let Some(source) = a.get("source").and_then(Value::as_str).filter(|s| matches!(*s, "manual" | "detected" | "provider")) {
                    alias["source"] = json!(source);
                }
                if let Some(sig) = a.get("signature").filter(|v| !v.is_null()) {
                    let o = sig.as_object()?;
                    let text = |k: &str| match o.get(k) {
                        None | Some(Value::Null) => Some(String::new()),
                        Some(Value::String(s)) if s.chars().count() <= MAX_SIGNATURE => Some(s.clone()),
                        _ => None,
                    };
                    alias["signature"] = json!({ "html": text("html")?, "text": text("text")? });
                }
                out.push(alias);
            }
            Some(Value::Array(out).to_string())
        }
        "dismissedAliases" => {
            let list = value.as_array()?;
            if list.len() > 500 || !list.iter().all(|a| a.as_str().is_some_and(|s| !s.is_empty() && one_line(s, 320))) {
                return None;
            }
            Some(value.to_string())
        }
        "sentFolder" => value.as_str().filter(|s| !s.is_empty() && one_line(s, 1000)).map(str::to_string),
        // The account's own picture (Settings > the account > Advanced): a small png, jpeg or webp
        // data URL, never a path. Shown instead of the initial (`accounts.list` `image`).
        "image" => value.as_str().filter(|s| mailvault_core::gravatar::own_picture_ok(s)).map(str::to_string),
        "notifyFolders" => {
            let list = value.as_array()?;
            if list.len() > 200 || !list.iter().all(|f| f.as_str().is_some_and(|s| !s.is_empty() && one_line(s, 1000))) {
                return None;
            }
            Some(value.to_string())
        }
        "quietHours" => {
            let o = value.as_object()?;
            let enabled = o.get("enabled").map_or(Some(false), Value::as_bool)?;
            let start = o.get("start")?.as_str().filter(|s| hhmm(s))?;
            let end = o.get("end")?.as_str().filter(|s| hhmm(s))?;
            Some(json!({ "enabled": enabled, "start": start, "end": end }).to_string())
        }
        _ => None,
    }
}

fn decode(name: &str, stored: Option<String>) -> Value {
    let default = || match name {
        "hidden" => json!(false),
        "notify" => json!(true),
        "sendAs" => json!(""),
        "aliases" | "dismissedAliases" => json!([]),
        "notifyFolders" => json!(["INBOX"]),
        _ => Value::Null,
    };
    let Some(s) = stored else { return default() };
    let v = match name {
        "hidden" | "notify" => match s.as_str() {
            "true" => json!(true),
            "false" => json!(false),
            _ => return default(),
        },
        "sendAs" | "sentFolder" | "image" => json!(s),
        _ => match serde_json::from_str::<Value>(&s) {
            Ok(v) => v,
            Err(_) => return default(),
        },
    };
    if encode(name, &v).is_some() {
        v
    } else {
        default()
    }
}

fn account_name(c: &Connection, account_id: &str) -> rusqlite::Result<Option<(String, Option<String>)>> {
    c.query_row("SELECT display_name, color FROM accounts WHERE id = ?1", [account_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()
}

/// The account's settings, every name of [`NAMES`] and `displayName`; `None` when no such account.
pub(crate) fn read_in(c: &Connection, account_id: &str) -> rusqlite::Result<Option<Value>> {
    let Some((name, color)) = account_name(c, account_id)? else { return Ok(None) };
    let mut out = Map::new();
    out.insert("accountId".into(), json!(account_id));
    out.insert("displayName".into(), json!(name));
    out.insert("color".into(), json!(color));
    for n in NAMES {
        out.insert((*n).into(), decode(n, get_in(c, &key(account_id, n))?));
    }
    Ok(Some(Value::Object(out)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetParams {
    account_id: String,
}

/// `mobile.accountSettings.get {accountId}` -> `{accountId, displayName, color, hidden, signature,
/// sendAs, aliases, sentFolder, notify, notifyFolders, quietHours}`. `INVALID` for an account the
/// phone does not have.
pub(crate) fn get(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: GetParams = parse(params)?;
    engine.read(|c| read_in(c, &p.account_id)).map_err(internal)?.ok_or_else(|| RpcError::Invalid("no such account".into()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetParams {
    account_id: String,
    values: Map<String, Value>,
}

/// `mobile.accountSettings.set {accountId, values: {displayName?, color?, <name of NAMES>?}}` -> the
/// account's settings after the write. `null` clears a name (back to its default). A name not
/// listed, or a value it does not take, is `INVALID` and changes nothing.
pub(crate) fn set(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SetParams = parse(params)?;
    let mut writes: Vec<(String, Option<String>)> = Vec::new();
    let mut display_name = None;
    // `Some(None)`: back to the colour hashed from the address.
    let mut color: Option<Option<String>> = None;
    for (name, value) in &p.values {
        if name == "color" {
            color = Some(if value.is_null() {
                None
            } else {
                Some(value.as_str().and_then(hex_color).ok_or_else(|| RpcError::Invalid("color must be #rrggbb".into()))?)
            });
            continue;
        }
        if name == "displayName" {
            let s = value.as_str().map(str::trim).filter(|s| one_line(s, MAX_NAME)).ok_or_else(|| RpcError::Invalid("displayName must be one line of text".into()))?;
            display_name = Some(s.to_string());
            continue;
        }
        if !NAMES.contains(&name.as_str()) {
            return Err(RpcError::Invalid(format!("{name} is not an account setting")));
        }
        let stored = if value.is_null() {
            None
        } else {
            Some(encode(name, value).ok_or_else(|| RpcError::Invalid(format!("{name} has a value it does not take")))?)
        };
        writes.push((key(&p.account_id, name), stored));
    }
    let out = engine
        .write(|c| {
            let Some(email) = c.query_row("SELECT email FROM accounts WHERE id = ?1", [&p.account_id], |r| r.get::<_, String>(0)).optional()? else {
                return Ok(None);
            };
            if let Some(n) = &display_name {
                // Blank is the address, as on add.
                let n = if n.is_empty() { email.as_str() } else { n.as_str() };
                c.execute("UPDATE accounts SET display_name = ?1 WHERE id = ?2", (n, &p.account_id))?;
            }
            if let Some(v) = &color {
                c.execute("UPDATE accounts SET color = ?1 WHERE id = ?2", (v, &p.account_id))?;
            }
            let old_folders = notify_folders_in(c, &p.account_id)?;
            for (k, v) in &writes {
                match v {
                    Some(v) => put_in(c, k, v)?,
                    None => {
                        c.execute("DELETE FROM settings WHERE key = ?1", [k])?;
                    }
                }
            }
            if p.values.contains_key("notifyFolders") {
                drop_unwatched_marks(c, &p.account_id, &old_folders, &notify_folders_in(c, &p.account_id)?)?;
            }
            read_in(c, &p.account_id)
        })
        .map_err(internal)?;
    out.ok_or_else(|| RpcError::Invalid("no such account".into()))
}

/// What an import writes for each account of the code, new on the phone or already here (1:1
/// with the desktop): its name, its `hidden` flag and its desktop settings, each checked like a
/// page write (a value it does not take is left out, a setting the code lacks keeps the phone's),
/// and its offline window (`offlineWindow`, one of `1m 3m 6m 12m all`). Inside the import's write.
pub(crate) fn apply_import(c: &Connection, account_id: &str, display_name: &str, hidden: bool, s: Option<&PhoneAccountSettings>) -> rusqlite::Result<()> {
    let put = |name: &str, value: Value| -> rusqlite::Result<()> {
        if let Some(v) = encode(name, &value) {
            put_in(c, &key(account_id, name), &v)?;
        }
        Ok(())
    };
    let name = display_name.trim();
    if !name.is_empty() && one_line(name, MAX_NAME) {
        c.execute("UPDATE accounts SET display_name = ?1 WHERE id = ?2", (name, account_id))?;
    }
    put("hidden", json!(hidden))?;
    let Some(s) = s else { return Ok(()) };
    if let Some(sig) = &s.signature {
        put("signature", json!({ "html": sig.html, "text": sig.text, "enabled": sig.enabled }))?;
    }
    if let Some(a) = s.send_as.as_deref().filter(|a| !a.is_empty()) {
        put("sendAs", json!(a))?;
    }
    if let Some(list) = s.aliases.as_ref().filter(|l| !l.is_empty()) {
        let own = |a: &PhoneAlias| {
            let mut v = json!({ "address": a.address, "name": a.name });
            if let Some(source) = &a.source {
                v["source"] = json!(source);
            }
            if let Some(sig) = &a.signature {
                v["signature"] = json!({ "html": sig.html, "text": sig.text });
            }
            v
        };
        put("aliases", json!(list.iter().map(own).collect::<Vec<_>>()))?;
    }
    if let Some(list) = &s.dismissed_aliases {
        put("dismissedAliases", json!(list))?;
    }
    if let Some(image) = &s.image {
        put("image", json!(image))?;
    }
    if let Some(limits) = &s.data_limits {
        crate::usage::apply_import(c, account_id, limits)?;
    }
    if let Some(f) = s.sent_folder_override.as_deref().filter(|f| !f.is_empty()) {
        put("sentFolder", json!(f))?;
    }
    if let Some(n) = &s.notifications {
        if let Some(on) = n.enabled {
            put("notify", json!(on))?;
        }
        if let Some(folders) = &n.folders {
            let old_folders = notify_folders_in(c, account_id)?;
            put("notifyFolders", json!(folders))?;
            drop_unwatched_marks(c, account_id, &old_folders, &notify_folders_in(c, account_id)?)?;
        }
        if let Some(q) = &n.quiet_hours {
            put("quietHours", json!({ "enabled": q.enabled, "start": q.start, "end": q.end }))?;
        }
    }
    if let Some(w) = s.offline_window.as_deref().filter(|w| ["1m", "3m", "6m", "12m", "all"].contains(w)) {
        put_in(c, &key(account_id, "offlineWindow"), w)?;
    }
    Ok(())
}

/// Every `acct.<id>.*` row of an account that is removed. Inside the removal's write.
pub(crate) fn forget(c: &Connection, account_id: &str) -> rusqlite::Result<()> {
    let prefix = format!("acct.{account_id}.");
    c.execute("DELETE FROM settings WHERE substr(key, 1, ?2) = ?1", rusqlite::params![prefix, prefix.chars().count() as i64])?;
    Ok(())
}

/// The account's watched folders (`acct.<id>.notifyFolders`, `["INBOX"]` unless set), as stored.
pub(crate) fn notify_folders_in(c: &Connection, account_id: &str) -> rusqlite::Result<Vec<String>> {
    let v = decode("notifyFolders", get_in(c, &key(account_id, "notifyFolders"))?);
    Ok(v.as_array().map(|a| a.iter().filter_map(|f| f.as_str().map(str::to_string)).collect()).unwrap_or_default())
}

/// The account's entry of the notification policy, as desktop keeps it under
/// `notificationSettings.accounts.<id>` (`mailvault_core::notify_policy`): `{enabled, folders,
/// quietHours}` from its `notify`, `notifyFolders` and `quietHours` rows (each at its default
/// when unset). The phone always has an entry: its defaults are INBOX, on, no quiet hours.
pub(crate) fn policy_entry_in(c: &Connection, account_id: &str) -> rusqlite::Result<Value> {
    let get = |n: &str| -> rusqlite::Result<Value> { Ok(decode(n, get_in(c, &key(account_id, n))?)) };
    Ok(json!({ "enabled": get("notify")?, "folders": get("notifyFolders")?, "quietHours": get("quietHours")? }))
}

/// Same name on both sides: INBOX in any case, anything else exactly.
fn same_folder(a: &str, b: &str) -> bool {
    a == b || (crate::sync::is_inbox(a) && crate::sync::is_inbox(b))
}

/// `notifyFolders` changed from `old` to `new`: every background watermark of a folder other than
/// INBOX that was not watched both before and after goes, so a folder watched again takes a new
/// baseline on its next run rather than announcing what came while it was not watched. INBOX
/// keeps its watermark (a run always reads it: a priority sender notifies from it, watched or
/// not). Inside the write.
fn drop_unwatched_marks(c: &Connection, account_id: &str, old: &[String], new: &[String]) -> rusqlite::Result<()> {
    let marks: Vec<String> = {
        let mut st = c.prepare("SELECT folder FROM notify_state WHERE account_id = ?1")?;
        let rows = st.query_map([account_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        rows
    };
    for folder in marks {
        let kept = crate::sync::is_inbox(&folder)
            || (old.iter().any(|f| same_folder(f, &folder)) && new.iter().any(|f| same_folder(f, &folder)));
        if !kept {
            c.execute("DELETE FROM notify_state WHERE account_id = ?1 AND folder = ?2", (account_id, &folder))?;
        }
    }
    Ok(())
}

/// The account's `sendAs` and `aliases` (address, name), read once.
fn sending(c: &Connection, account_id: &str) -> rusqlite::Result<(String, Vec<(String, String)>)> {
    let send_as = decode("sendAs", get_in(c, &key(account_id, "sendAs"))?).as_str().unwrap_or("").trim().to_string();
    let aliases = decode("aliases", get_in(c, &key(account_id, "aliases"))?)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| Some((a["address"].as_str()?.trim().to_string(), a["name"].as_str().unwrap_or("").trim().to_string())))
        .collect();
    Ok((send_as, aliases))
}

/// Whether account `account_id` (signing in as `login`) may send from `from`: the login, its
/// `sendAs` or one of its aliases, in any case. Checked when a message is queued, with no network.
pub(crate) fn may_send_from(c: &Connection, account_id: &str, login: &str, from: &str) -> rusqlite::Result<bool> {
    let from = from.trim();
    if from.eq_ignore_ascii_case(login.trim()) {
        return Ok(true);
    }
    let (send_as, aliases) = sending(c, account_id)?;
    Ok(send_as.eq_ignore_ascii_case(from) || aliases.iter().any(|(a, _)| a.eq_ignore_ascii_case(from)))
}

/// The From a message of account `account_id` (signing in as `login`) gets when compose picked
/// none: its `sendAs`, else the login. Read when the message is queued and stored with it. A read
/// failure counts as no `sendAs`.
pub(crate) fn default_from(shared: &Shared, account_id: &str, login: &str) -> String {
    let (send_as, _) = shared.read(|c| sending(c, account_id)).unwrap_or_default();
    if send_as.is_empty() {
        login.trim().to_string()
    } else {
        send_as
    }
}

/// Every address of the user's own across the accounts: each account's `sendAs` and aliases, by
/// account id, as core's compose preparation reads them (`sendAsAddresses`, `aliases`). A read
/// failure leaves that account's out.
pub(crate) fn own_addresses(c: &Connection, account_ids: &[String]) -> Value {
    let mut send_as = serde_json::Map::new();
    let mut aliases = serde_json::Map::new();
    for id in account_ids {
        if let Ok((address, list)) = sending(c, id) {
            send_as.insert(id.clone(), json!(address));
            aliases.insert(id.clone(), Value::Array(list.into_iter().map(|(a, n)| json!({ "address": a, "name": n })).collect()));
        }
    }
    json!({ "sendAsAddresses": send_as, "aliases": aliases })
}

/// Who a message of account `account_id` goes out as. `from` is the address stored with it when
/// it was queued (compose's pick, checked by [`may_send_from`], or the default of then:
/// [`default_from`]); a row with none (queued before the default was stored) goes out as the
/// login. The name is the alias's own when it has one, else the account's name (`display_name`).
/// An alias removed while its message waited still sends from the address it was written from,
/// under the account's name. A read failure counts as no aliases.
pub(crate) fn identity(shared: &Shared, account_id: &str, login: &str, display_name: &str, from: &str) -> Identity {
    let (_, aliases) = shared.read(|c| sending(c, account_id)).unwrap_or_default();
    let address = match from.trim() {
        "" => login.trim().to_string(),
        picked => picked.to_string(),
    };
    let own = aliases.iter().find(|(a, n)| a.eq_ignore_ascii_case(&address) && !n.is_empty()).map(|(_, n)| n.clone());
    Identity { name: own.unwrap_or_else(|| display_name.trim().to_string()), address }
}

/// The folder the user picked for the account's Sent copies (`sentFolder`), if any.
pub(crate) fn sent_folder_in(c: &Connection, account_id: &str) -> rusqlite::Result<Option<String>> {
    Ok(decode("sentFolder", get_in(c, &key(account_id, "sentFolder"))?).as_str().map(str::to_string))
}

impl Engine {
    /// The account's notifications are on (`acct.<id>.notify`, on unless set to `false`). Counts
    /// only while `notifications` is on. A read failure counts as on: the global switch decides.
    pub fn account_notifications_on(&self, account_id: &str) -> bool {
        self.setting(&key(account_id, "notify")).ok().flatten().as_deref() != Some("false")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_own_picture_is_a_small_image_data_url_and_never_a_path() {
        let png = "data:image/png;base64,iVBORw0KGgo=";
        assert_eq!(encode("image", &json!(png)).as_deref(), Some(png));
        assert_eq!(decode("image", Some(png.to_string())), json!(png));
        assert_eq!(decode("image", None), Value::Null);
        for bad in [json!("/var/mobile/me.png"), json!("data:image/svg+xml;base64,PHN2Zy8+"), json!(7), json!(format!("data:image/png;base64,{}", "A".repeat(300 * 1024)))] {
            assert_eq!(encode("image", &bad), None, "{bad}");
        }
    }

    /// Desktop's alias record: where it came from and its own signature travel with it.
    #[test]
    fn an_alias_keeps_its_source_and_own_signature() {
        let list = json!([
            { "address": "a@x.io", "name": "A", "source": "detected", "signature": { "html": "<b>A</b>", "text": "A" } },
            { "address": "b@x.io", "name": "" }
        ]);
        assert_eq!(decode("aliases", encode("aliases", &list)), list);
        // A source it does not know is left out, not the alias.
        let odd = json!([{ "address": "c@x.io", "name": "", "source": "elsewhere" }]);
        assert_eq!(decode("aliases", encode("aliases", &odd)), json!([{ "address": "c@x.io", "name": "" }]));
    }
}
