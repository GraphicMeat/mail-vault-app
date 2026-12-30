//! `mobile.contacts.top {accountId?, limit?}`: desktop's contacts picker lists (ContactsPicker.jsx,
//! the daemon's `people.contacts.top`) over the mail the phone holds. Every address seen: senders
//! of mail outside the Sent folders and recipients of mail in them, one count per message, merged
//! across accounts by the core's `people::seen` (the user's own addresses left out), then the
//! address book's contacts.
//!
//! -> `{latest: [contact..], popular: [contact..]}`, each `{address, name, count, lastSeen,
//! accountIds}`; `accountId` keeps the contacts that account saw (none = every account).
//!
//! The addresses are kept in mobile.db (schema 11, [`v10_to_v11`]), written by triggers in the
//! same transaction as the message rows, so a read never goes over the mail.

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

/// Every account's seen addresses (in account order) and the accounts' own logins.
type Seen = (Vec<(String, Vec<Entry>)>, Vec<String>);

/// Every account's seen addresses (in account order), the daemon's contacts index on the phone,
/// and the accounts' own logins, from the `contacts` table: a folder's `from` rows outside the Sent
/// folders and its `to` rows in them, summed per address, the name the newest message gave.
// ponytail: reads every contact row (O(contacts), not O(mail)); rank in SQL if address books grow past a few thousand.
fn per_account(c: &Connection) -> rusqlite::Result<Seen> {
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
    let mut per: std::collections::HashMap<String, std::collections::BTreeMap<String, Entry>> = std::collections::HashMap::new();
    let mut st = c.prepare_cached("SELECT account_id, folder, role, address, name, count, last_seen FROM contacts")?;
    let rows = st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?, r.get::<_, i64>(6)?))
    })?;
    for row in rows {
        let (acct, folder, role, address, name, count, last_seen) = row?;
        if (role == "to") != sent_paths.contains(&(acct.clone(), folder)) {
            continue;
        }
        let e = per.entry(acct).or_default().entry(address.clone()).or_insert_with(|| Entry { address, ..Entry::default() });
        e.count += count.max(0) as u64;
        if !name.is_empty() && (e.name.is_empty() || last_seen >= e.last_seen) {
            e.name = name;
        }
        e.last_seen = e.last_seen.max(last_seen);
    }
    let per_account = order
        .into_iter()
        .map(|id| {
            let entries = per.remove(&id).map(|m| m.into_values().collect()).unwrap_or_default();
            (id, entries)
        })
        .collect();
    Ok((per_account, own))
}

fn seen(engine: &Engine) -> Result<Seen, RpcError> {
    engine.shared().read(per_account).map_err(|e| RpcError::Internal(e.to_string()))
}

/// The addresses mail holds, then the address book's, as the daemon's `offered_contacts`.
fn offered(engine: &Engine, per: &[(String, Vec<Entry>)], own: &[String]) -> Vec<seen::Contact> {
    let mut all = seen::merge(per, own);
    if let Ok(book) = crate::people::book(engine) {
        seen::add_book(&mut all, &book, own);
    }
    all
}

pub(crate) fn top(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let limit = p.limit.unwrap_or(50).min(200);
    let (per, own) = seen(engine)?;
    let all = offered(engine, &per, &own);
    Ok(serde_json::to_value(seen::top(&all, p.account_id.as_deref(), limit)).unwrap_or(Value::Null))
}

/// The accounts asked for (`accountIds`; none = every account), in that order, as the daemon's
/// `seen_contacts` answers them.
fn scoped(engine: &Engine, ids: Option<Vec<String>>) -> Result<Vec<(String, Vec<Entry>)>, RpcError> {
    let (mut per, _) = seen(engine)?;
    Ok(match ids {
        Some(ids) => ids.iter().filter_map(|id| per.iter().position(|(a, _)| a == id).map(|i| per.swap_remove(i))).collect(),
        None => per,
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
    let all = offered(engine, &per, &own);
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

// ── Schema 11: the tables, kept by triggers ─────────────────────────────────────────────────────

/// Core's address rules as SQL functions, on every connection the process opens (registered as an
/// SQLite auto extension, `db::sqlite_setup`), so the triggers write what core's indexer would:
/// `mv_normalize(text)` (`message_addr::normalize`, NULL when not an address), `mv_trim(text)`
/// (Rust's `trim`, '' when not text), `mv_counted(folder)` (`counts_mailbox`) and
/// `mv_msg_key(message_id, folder, uid)` (`app_db::identity::msg_key`).
pub(crate) fn sql_functions(c: Connection) -> rusqlite::Result<()> {
    use mailvault_core::people::message_addr;
    use rusqlite::functions::FunctionFlags;
    let pure = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_INNOCUOUS;
    c.create_scalar_function("mv_normalize", 1, pure, |x| Ok(x.get_raw(0).as_str().ok().and_then(message_addr::normalize)))?;
    c.create_scalar_function("mv_trim", 1, pure, |x| Ok(x.get_raw(0).as_str().map(|s| s.trim().to_string()).unwrap_or_default()))?;
    c.create_scalar_function("mv_counted", 1, pure, |x| Ok(message_addr::counts_mailbox(x.get_raw(0).as_str().unwrap_or("")) as i64))?;
    c.create_scalar_function("mv_msg_key", 3, pure, |x| {
        let uid = x.get::<i64>(2)?;
        Ok(mailvault_core::app_db::identity::msg_key(x.get_raw(0).as_str().ok(), x.get_raw(1).as_str().unwrap_or(""), uid as u32))
    })
}

/// The `message_addr` rows of the messages in `src` (a FROM item named `x` with the `messages`
/// columns), as core's `message_addr::index_row` writes them: `from`, each `to` and each `cc`
/// (`thread_json.cc`) address, one row per role and address, through core's own rules
/// ([`sql_functions`]). A row the user deleted on the phone (`local_deleted`) has none. An address
/// listed twice in one role keeps its first name (core keeps the last); under an outer
/// `INSERT OR REPLACE INTO messages` (test seeding only) such a twice-listed address would count
/// twice in `contacts`.
fn addr_rows(src: &str) -> String {
    // Once per message, not per address.
    let msg = format!(
        "(SELECT x.account_id, x.folder, x.uid, x.date_ms, x.from_address, x.from_name, x.to_json, x.thread_json,
                 mv_counted(x.folder) AS counted, mv_msg_key(x.message_id, x.folder, x.uid) AS msg_key
            FROM {src} WHERE COALESCE(x.local_deleted, 0) = 0)"
    );
    let cols = "m.account_id, m.folder, m.uid, m.date_ms, m.counted, m.msg_key";
    format!(
        "INSERT OR IGNORE INTO message_addr (account_id, mailbox_path, uid, address, role, name, sort_ms, counted, msg_key)
         SELECT account_id, folder, uid, address, role, name, date_ms, counted, msg_key
           FROM (SELECT r.*, mv_normalize(r.raw) AS address, mv_trim(r.rawname) AS name
                   FROM (SELECT {cols}, 'from' AS role, m.from_address AS raw, m.from_name AS rawname FROM {msg} m
                         UNION ALL
                         SELECT {cols}, 'to', j.value ->> 'address', j.value ->> 'name'
                           FROM {msg} m, json_each(CASE WHEN json_valid(m.to_json) THEN m.to_json ELSE '[]' END) j WHERE j.type = 'object'
                         UNION ALL
                         SELECT {cols}, 'cc', j.value ->> 'address', j.value ->> 'name'
                           FROM {msg} m, json_each(CASE WHEN json_valid(m.thread_json) THEN m.thread_json ELSE '{{}}' END, '$.cc') j
                          WHERE j.type = 'object') r)
          WHERE address IS NOT NULL;"
    )
}

/// `messages` columns as a FROM item `x` holding one row: the trigger's `NEW`.
const NEW_ROW: &str = "(SELECT NEW.account_id AS account_id, NEW.folder AS folder, NEW.uid AS uid, NEW.date_ms AS date_ms,
    NEW.message_id AS message_id, NEW.from_address AS from_address, NEW.from_name AS from_name, NEW.to_json AS to_json,
    NEW.thread_json AS thread_json, NEW.local_deleted AS local_deleted) x";

/// One contact row's key, from a `message_addr` row (`NEW` or `OLD`).
fn contact_key(row: &str) -> String {
    format!("account_id = {row}.account_id AND folder = {row}.mailbox_path AND role = {row}.role AND address = {row}.address")
}

/// Schema 10 to 11: contacts and the people address index kept in the store, not recomputed from
/// all mail. `message_addr` is core's per-message address index (the people workspace's counts and
/// lists read it through the people connection, `people.rs`). `contacts` sums its `from` and `to`
/// rows per account, folder and address: how many messages, the newest name and date (whether a
/// folder is Sent, which decides which role counts, is read when the contacts are, so a new Sent
/// pick needs no rewrite). Triggers keep both in the transaction that writes `messages`: a row
/// inserted, changed (its addresses, folder, date or local delete), replaced or deleted, by any
/// path (sync, Graph and JMAP, actions, purge, the window's eviction, account removal). Existing
/// mail is indexed here, set-based, before the triggers exist, and the indexes built after it; a
/// file that already had them (an older version written by a newer build) gets them rebuilt. A
/// deleted row costs a few index seeks whatever the address's row count: its contact's newest date
/// (`message_addr_by_contact`) and name (`message_addr_named`) are looked up only when it held
/// them, and a contact with no row left goes (a count off from its rows never fails the delete).
pub(crate) fn v10_to_v11() -> String {
    let del = |row: &str, folder: &str| {
        format!("DELETE FROM message_addr WHERE account_id = {row}.account_id AND mailbox_path = {row}.{folder} AND uid = {row}.uid;")
    };
    // OLD's contact's rows, each lookup a seek in `message_addr_by_contact` / `message_addr_named`.
    let same = "n.account_id = OLD.account_id AND n.mailbox_path = OLD.mailbox_path AND n.role = OLD.role AND n.address = OLD.address";
    let old_key = contact_key("OLD");
    let changed = ["account_id", "folder", "uid", "from_name", "from_address", "to_json", "thread_json", "message_id", "date_ms"]
        .iter()
        .map(|c| format!("OLD.{c} IS NOT NEW.{c}"))
        .collect::<Vec<_>>()
        .join(" OR ");
    let key = "account_id, mailbox_path, role, address";
    format!(
        "DROP TRIGGER IF EXISTS messages_addr_insert; DROP TRIGGER IF EXISTS messages_addr_update;
         DROP TRIGGER IF EXISTS messages_addr_delete; DROP TRIGGER IF EXISTS message_addr_contact_insert;
         DROP TRIGGER IF EXISTS message_addr_contact_delete; DROP TABLE IF EXISTS contacts; DROP TABLE IF EXISTS message_addr;
         CREATE TABLE message_addr (
           account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, uid INTEGER NOT NULL, address TEXT NOT NULL,
           role TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', sort_ms INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1,
           msg_key TEXT NOT NULL DEFAULT '', PRIMARY KEY (account_id, mailbox_path, uid, role, address)
         ) WITHOUT ROWID;
         CREATE TABLE contacts (
           account_id TEXT NOT NULL, folder TEXT NOT NULL, role TEXT NOT NULL, address TEXT NOT NULL,
           name TEXT NOT NULL, count INTEGER NOT NULL, last_seen INTEGER NOT NULL,
           PRIMARY KEY (account_id, folder, role, address)
         ) WITHOUT ROWID;
         {backfill}
         CREATE INDEX message_addr_by_address ON message_addr (address, sort_ms DESC);
         CREATE INDEX message_addr_by_contact ON message_addr ({key}, sort_ms DESC);
         CREATE INDEX message_addr_named ON message_addr ({key}, sort_ms DESC) WHERE name <> '';
         INSERT INTO contacts (account_id, folder, role, address, name, count, last_seen)
           SELECT {key}, '', count(*), max(sort_ms) FROM message_addr WHERE role IN ('from', 'to') GROUP BY {key};
         UPDATE contacts SET name = n.name
           FROM (SELECT {key}, name, max(sort_ms) FROM message_addr WHERE role IN ('from', 'to') AND name <> '' GROUP BY {key}) n
          WHERE contacts.account_id = n.account_id AND contacts.folder = n.mailbox_path AND contacts.role = n.role
            AND contacts.address = n.address;
         CREATE TRIGGER messages_addr_insert AFTER INSERT ON messages BEGIN
           {del_new}
           {insert_new}
         END;
         CREATE TRIGGER messages_addr_update AFTER UPDATE OF account_id, folder, uid, from_name, from_address, to_json, thread_json,
           message_id, date_ms, local_deleted ON messages
           WHEN {changed} OR COALESCE(OLD.local_deleted, 0) <> COALESCE(NEW.local_deleted, 0)
         BEGIN
           {del_old}
           {del_new}
           {insert_new}
         END;
         CREATE TRIGGER messages_addr_delete AFTER DELETE ON messages BEGIN
           {del_old}
         END;
         CREATE TRIGGER message_addr_contact_insert AFTER INSERT ON message_addr WHEN NEW.role IN ('from', 'to') BEGIN
           INSERT INTO contacts (account_id, folder, role, address, name, count, last_seen)
             VALUES (NEW.account_id, NEW.mailbox_path, NEW.role, NEW.address, NEW.name, 1, NEW.sort_ms)
             ON CONFLICT (account_id, folder, role, address) DO UPDATE SET count = count + 1,
               name = CASE WHEN excluded.name <> '' AND (excluded.last_seen >= last_seen OR name = '') THEN excluded.name ELSE name END,
               last_seen = max(last_seen, excluded.last_seen);
         END;
         CREATE TRIGGER message_addr_contact_delete AFTER DELETE ON message_addr WHEN OLD.role IN ('from', 'to') BEGIN
           UPDATE contacts SET count = count - 1 WHERE {old_key};
           DELETE FROM contacts WHERE {old_key} AND (count <= 0 OR NOT EXISTS (SELECT 1 FROM message_addr n WHERE {same}));
           UPDATE contacts SET
             last_seen = CASE WHEN OLD.sort_ms >= last_seen THEN (SELECT max(n.sort_ms) FROM message_addr n WHERE {same}) ELSE last_seen END,
             name = CASE WHEN OLD.name <> '' AND OLD.name = name
                         THEN COALESCE((SELECT n.name FROM message_addr n WHERE {same} AND n.name <> '' ORDER BY n.sort_ms DESC LIMIT 1), '')
                         ELSE name END
             WHERE {old_key} AND (OLD.sort_ms >= last_seen OR (OLD.name <> '' AND OLD.name = name));
         END;",
        backfill = addr_rows("messages x"),
        del_new = del("NEW", "folder"),
        del_old = del("OLD", "folder"),
        insert_new = addr_rows(NEW_ROW),
    )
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

        e.rpc("mobile.people.create", json!({ "displayName": "Adam New", "emails": ["adam@example.test"] })).unwrap();
        let one = e.rpc("mobile.contacts.top", json!({ "accountId": "a2" })).unwrap();
        assert_eq!(one["latest"][1]["address"], "adam@example.test", "{one}");
        let found = e.rpc("mobile.people.contacts.search", json!({ "query": "ad" })).unwrap();
        assert_eq!(found[1]["name"], "Adam New", "{found}");
        let made = e.rpc("mobile.people.create", json!({ "displayName": "Bob", "emails": ["bob@example.test"] })).unwrap();
        e.rpc("mobile.people.update", json!({ "id": made["person"]["id"], "patch": { "blocked": true } })).unwrap();
        let v = e.rpc("mobile.contacts.top", json!({})).unwrap();
        assert!(!v.to_string().contains("bob@"), "{v}");
        assert_eq!(e.rpc("mobile.people.contacts.search", json!({ "query": "bob" })).unwrap(), json!([]));
    }
}
