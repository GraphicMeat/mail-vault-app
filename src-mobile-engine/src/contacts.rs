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

pub(crate) fn top_in(c: &Connection, account: Option<&str>, limit: usize) -> rusqlite::Result<Value> {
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
    let all = seen::merge(&per_account, &own);
    Ok(serde_json::to_value(seen::top(&all, account, limit)).unwrap_or(Value::Null))
}

pub(crate) fn top(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let limit = p.limit.unwrap_or(50).min(200);
    engine.shared().read(|c| top_in(c, p.account_id.as_deref(), limit)).map_err(|e| RpcError::Internal(e.to_string()))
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
}
