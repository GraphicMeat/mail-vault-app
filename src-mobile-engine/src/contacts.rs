//! `mobile.contacts.top {accountId?, limit?}`: desktop's contacts picker lists (ContactsPicker.jsx,
//! the daemon's `people.contacts.top`) over the mail the phone holds. Every address seen: senders
//! of mail outside the Sent folders and recipients of mail in them, one count per message, merged
//! across accounts by the core's `people::seen` (the user's own addresses left out).
//!
//! -> `{latest: [contact..], popular: [contact..]}`, each `{address, name, count, lastSeen,
//! accountIds}`; `accountId` keeps the contacts that account saw (none = every account).

use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::people::seen::{self, Entry};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

fn recipients(to_json: &str) -> Vec<(String, String)> {
    serde_json::from_str::<Value>(to_json)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|a| Some((a["address"].as_str()?.to_string(), a["name"].as_str().unwrap_or("").to_string())))
        .collect()
}

// Full scans of the mail on this thread: a test's measure of what autocomplete recomputes.
#[cfg(test)]
thread_local! { static SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

/// Every account's seen addresses (in account order) and the accounts' own logins.
type Seen = (Vec<(String, Vec<Entry>)>, Vec<String>);

/// The last [`per_account`] read and the [`crate::db::Shared::writes`] it was taken at.
#[derive(Default)]
pub(crate) struct Cache(std::sync::Mutex<Option<(u64, std::sync::Arc<Seen>)>>);

/// [`per_account`], read again only after a write (new mail, a Sent folder pick, an account added
/// or removed): autocomplete asks on every keystroke. The read runs off the cache's lock.
// ponytail: any write empties it, so keystrokes during a sync read the mail again; key it on the mail's own changes if that shows.
fn cached(engine: &Engine) -> Result<std::sync::Arc<Seen>, RpcError> {
    let shared = engine.shared();
    let at = shared.writes();
    if let Some((when, seen)) = crate::db::lock(&shared.contacts.0).as_ref() {
        if *when == at {
            return Ok(seen.clone());
        }
    }
    let seen = std::sync::Arc::new(shared.read(per_account).map_err(|e| RpcError::Internal(e.to_string()))?);
    *crate::db::lock(&shared.contacts.0) = Some((at, seen.clone()));
    Ok(seen)
}

/// Every account's seen addresses (in account order), the daemon's contacts index on the phone,
/// and the accounts' own logins.
fn per_account(c: &Connection) -> rusqlite::Result<Seen> {
    #[cfg(test)]
    SCANS.with(|n| n.set(n.get() + 1));
    let sent_paths = crate::sender::sent_folders(c)?;
    let mut own: Vec<String> = Vec::new();
    let mut order: Vec<String> = Vec::new();
    {
        let mut st = c.prepare_cached("SELECT id, email FROM accounts ORDER BY id")?;
        for row in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (id, email) = row?;
            order.push(id);
            own.push(email);
        }
    }
    // Per account, per lowercased address: the entry the core merges.
    let mut per: std::collections::HashMap<String, std::collections::HashMap<String, Entry>> = std::collections::HashMap::new();
    let mut bump = |acct: &str, address: &str, name: &str, date: i64| {
        let key = address.trim().to_lowercase();
        if key.is_empty() {
            return;
        }
        let e = per.entry(acct.to_string()).or_default().entry(key.clone()).or_insert_with(|| Entry { address: key, ..Entry::default() });
        e.count += 1;
        if date >= e.last_seen {
            e.last_seen = date;
            if !name.trim().is_empty() {
                e.name = name.trim().to_string();
            }
        } else if e.name.is_empty() {
            e.name = name.trim().to_string();
        }
    };
    let mut st = c.prepare_cached(
        "SELECT account_id, folder, from_name, from_address, to_json, date_ms FROM messages WHERE COALESCE(local_deleted, 0) = 0",
    )?;
    let rows = st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?))
    })?;
    for row in rows {
        let (acct, folder, from_name, from, to, date) = row?;
        if sent_paths.contains(&(acct.clone(), folder)) {
            for (address, name) in recipients(&to) {
                bump(&acct, &address, &name, date);
            }
        } else {
            bump(&acct, &from, &from_name, date);
        }
    }
    let per_account: Vec<(String, Vec<Entry>)> = order
        .into_iter()
        .map(|id| {
            let mut entries: Vec<Entry> = per.remove(&id).map(|m| m.into_values().collect()).unwrap_or_default();
            entries.sort_by(|a, b| a.address.cmp(&b.address));
            (id, entries)
        })
        .collect();
    Ok((per_account, own))
}

pub(crate) fn top(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let limit = p.limit.unwrap_or(50).min(200);
    let seen = cached(engine)?;
    let all = seen::merge(&seen.0, &seen.1);
    Ok(serde_json::to_value(seen::top(&all, p.account_id.as_deref(), limit)).unwrap_or(Value::Null))
}

/// The accounts asked for (`accountIds`; none = every account), in that order, as the daemon's
/// `seen_contacts` answers them.
fn scoped(engine: &Engine, ids: Option<Vec<String>>) -> Result<Vec<(String, Vec<Entry>)>, RpcError> {
    let seen = cached(engine)?;
    Ok(match ids {
        Some(ids) => ids.iter().filter_map(|id| seen.0.iter().find(|(a, _)| a == id).cloned()).collect(),
        None => seen.0.clone(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchParams {
    #[serde(default)]
    account_ids: Option<Vec<String>>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    boost_account_id: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

/// `mobile.people.contacts.search {accountIds?, query, boostAccountId?, limit?}` -> `[contact]`:
/// the daemon's `people.contacts.search` (recipient autocomplete), the user's own addresses
/// (logins, `sendAs`, aliases) never offered.
pub(crate) fn search(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SearchParams = parse(params)?;
    let limit = p.limit.unwrap_or(8).min(50);
    let per = scoped(engine, p.account_ids)?;
    let own = engine.shared().read(crate::people::own_in).map_err(|e| RpcError::Internal(e.to_string()))?;
    let all = seen::merge(&per, &own);
    Ok(serde_json::to_value(seen::search(&all, p.query.as_deref().unwrap_or(""), p.boost_account_id.as_deref(), limit)).unwrap_or(Value::Null))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NamesParams {
    #[serde(default)]
    account_ids: Option<Vec<String>>,
}

/// `mobile.people.contacts.names {accountIds?}` -> `[name]`: the daemon's `people.contacts.names`
/// (the names privacy mode masks), over the same addresses `mobile.contacts.top` sees.
pub(crate) fn names(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: NamesParams = parse(params)?;
    Ok(serde_json::to_value(seen::names(&scoped(engine, p.account_ids)?)).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn engine() -> (tempfile::TempDir, Engine) {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        (tmp, e)
    }

    fn put(c: &Connection, account: &str, folder: &str, uid: i64, from_name: &str, from: &str, to: &str, date: i64) {
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, to_json)
             VALUES (?1, ?2, ?3, 's', ?4, ?5, ?6, '', 1, 0, 0, ?7)",
            (account, folder, uid, from_name, from, date, format!("[{{\"name\":\"\",\"address\":\"{to}\"}}]")),
        )
        .unwrap();
    }

    #[test]
    fn ranks_senders_and_sent_recipients_without_the_user() {
        let (_tmp, e) = engine();
        e.write(|c| {
            c.execute(
                "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
                 VALUES ('a1', 'me@home.test', '', 'h', 993, 'tls', 0), ('a2', 'me@work.test', '', 'h', 993, 'tls', 0)",
                [],
            )?;
            c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES ('a1', 'INBOX', 'Inbox', NULL), ('a1', 'Sent', 'Sent', '\\Sent'), ('a2', 'INBOX', 'Inbox', NULL)", [])?;
            put(c, "a1", "INBOX", 1, "Ada", "Ada@Example.test", "me@home.test", 10);
            put(c, "a1", "INBOX", 2, "Ada L", "ada@example.test", "me@home.test", 20);
            put(c, "a2", "INBOX", 3, "Bob", "bob@example.test", "me@work.test", 50);
            put(c, "a1", "Sent", 4, "", "me@home.test", "cy@example.test", 40);
            put(c, "a1", "INBOX", 5, "Me", "me@home.test", "me@home.test", 60);
            Ok(())
        })
        .unwrap();
        let v = e.rpc("mobile.contacts.top", json!({})).unwrap();
        let addrs = |k: &str| v[k].as_array().unwrap().iter().map(|c| c["address"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(addrs("latest"), ["bob@example.test", "cy@example.test", "ada@example.test"], "{v}");
        assert_eq!(addrs("popular")[0], "ada@example.test");
        assert_eq!(v["popular"][0]["count"], 2);
        assert_eq!(v["popular"][0]["name"], "Ada L");
        let one = e.rpc("mobile.contacts.top", json!({ "accountId": "a2", "limit": 5 })).unwrap();
        assert_eq!(one["latest"].as_array().unwrap().len(), 1, "{one}");
        assert_eq!(one["latest"][0]["accountIds"], json!(["a2"]));
    }

    /// Autocomplete asks on every keystroke: the mail is read once, and again only after a change.
    #[test]
    fn autocomplete_reads_the_mail_once_until_it_changes() {
        let (_tmp, e) = engine();
        e.write(|c| {
            c.execute("INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms) VALUES ('a1', 'me@home.test', '', 'h', 993, 'tls', 0)", [])?;
            put(c, "a1", "INBOX", 1, "Ada", "ada@example.test", "me@home.test", 10);
            Ok(())
        })
        .unwrap();
        let search = |q: &str| e.rpc("mobile.people.contacts.search", json!({ "query": q })).unwrap();
        let scans = || SCANS.with(|n| n.get());
        let start = scans();
        assert_eq!(search("a")[0]["address"], "ada@example.test");
        assert_eq!(search("ad")[0]["address"], "ada@example.test");
        e.rpc("mobile.people.contacts.names", json!({})).unwrap();
        assert_eq!(scans() - start, 1, "one read for every keystroke");
        e.write(|c| {
            put(c, "a1", "INBOX", 2, "Adam", "adam@example.test", "me@home.test", 20);
            Ok(())
        })
        .unwrap();
        assert_eq!(search("adam")[0]["address"], "adam@example.test", "new mail is offered");
        assert_eq!(scans() - start, 2);
    }
}
