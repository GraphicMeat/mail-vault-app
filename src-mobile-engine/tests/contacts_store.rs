//! Contacts and the people address index kept in mobile.db (schema 11): `message_addr` (core's
//! per-message address rows) and `contacts` (per account, folder, role and address: how many
//! messages, the newest name and date) follow every message row write in the same transaction,
//! whoever writes it, so autocomplete and the people workspace read them instead of all the mail.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

/// A second connection to the engine's file, as another engine of the same dir (a background
/// run's) writes through.
fn raw(dir: &Path) -> Connection {
    let c = Connection::open(dir.join("mobile.db")).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    c
}

fn seed_account(c: &Connection) {
    c.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'me@h.io', 'Me', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES ('a1', 'INBOX', 'INBOX', NULL), ('a1', 'Sent', 'Sent', '\\Sent')", [])
        .unwrap();
}

#[allow(clippy::too_many_arguments)]
fn put(c: &Connection, folder: &str, uid: i64, from_name: &str, from: &str, to_json: &str, thread_json: &str, message_id: &str, date: i64) {
    c.execute(
        "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged,
           has_attachments, message_id, to_json, thread_json)
         VALUES ('a1', ?1, ?2, 's', ?3, ?4, ?5, '', 1, 0, 0, ?6, ?7, ?8)",
        rusqlite::params![folder, uid, from_name, from, date, message_id, to_json, thread_json],
    )
    .unwrap();
}

fn to(address: &str) -> String {
    json!([{ "name": "", "address": address }]).to_string()
}

/// `(count, name, last_seen)` of an address's received mail (`from` rows outside Sent) in `a1`;
/// `None` when no row (or no table).
fn received(c: &Connection, address: &str) -> Option<(i64, String, i64)> {
    c.query_row(
        "SELECT count, name, last_seen FROM contacts WHERE account_id = 'a1' AND folder = 'INBOX' AND role = 'from' AND address = ?1",
        [address],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .ok()
}

fn rows(c: &Connection, table: &str) -> i64 {
    c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap_or(-1)
}

#[test]
fn the_store_is_the_newest_schema() {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    let v: i64 = raw(tmp.path()).query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(v, i64::from(mailvault_mobile_engine::SCHEMA_VERSION));
}

/// A contact appears with the first message from the address, keeps the newest name and date,
/// survives one of two deletes and leaves with the last.
#[test]
fn a_contact_follows_the_messages_that_name_it() {
    let tmp = tempfile::tempdir().unwrap();
    let _e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    put(&c, "INBOX", 1, "Ada", "Ada@Example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
    assert_eq!(received(&c, "ada@example.test"), Some((1, "Ada".into(), 10)));
    put(&c, "INBOX", 2, "Ada L", "ada@example.test", &to("me@h.io"), "{}", "<m2@x>", 20);
    assert_eq!(received(&c, "ada@example.test"), Some((2, "Ada L".into(), 20)));
    c.execute("DELETE FROM messages WHERE uid = 2", []).unwrap();
    assert_eq!(received(&c, "ada@example.test"), Some((1, "Ada".into(), 10)), "the older message's name and date come back");
    c.execute("DELETE FROM messages WHERE uid = 1", []).unwrap();
    assert_eq!(received(&c, "ada@example.test"), None);
    assert_eq!(rows(&c, "contacts"), 0);
    assert_eq!(rows(&c, "message_addr"), 0);
}

/// A local delete takes the message's addresses out, its undo puts them back; a header that
/// changes on a resync (an upsert, or a REPLACE) moves the count to the new address.
#[test]
fn local_delete_undo_and_rewritten_headers_keep_the_counts_exact() {
    let tmp = tempfile::tempdir().unwrap();
    let _e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    put(&c, "INBOX", 1, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
    c.execute("UPDATE messages SET local_deleted = 1 WHERE uid = 1", []).unwrap();
    assert_eq!(received(&c, "ada@example.test"), None);
    c.execute("UPDATE messages SET local_deleted = NULL WHERE uid = 1", []).unwrap();
    assert_eq!(received(&c, "ada@example.test"), Some((1, "Ada".into(), 10)));
    // Flag changes leave the rows alone.
    c.execute("UPDATE messages SET seen = 0, flagged = 1 WHERE uid = 1", []).unwrap();
    assert_eq!(received(&c, "ada@example.test"), Some((1, "Ada".into(), 10)));
    c.execute(
        "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
         VALUES ('a1', 'INBOX', 1, 's', 'Bo', 'bo@example.test', 30, '', 1, 0, 0)
         ON CONFLICT (account_id, folder, uid) DO UPDATE SET from_name = excluded.from_name, from_address = excluded.from_address, date_ms = excluded.date_ms",
        [],
    )
    .unwrap();
    assert_eq!(received(&c, "ada@example.test"), None);
    assert_eq!(received(&c, "bo@example.test"), Some((1, "Bo".into(), 30)));
    c.execute(
        "INSERT OR REPLACE INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
         VALUES ('a1', 'INBOX', 1, 's', 'Cy', 'cy@example.test', 40, '', 1, 0, 0)",
        [],
    )
    .unwrap();
    assert_eq!(received(&c, "bo@example.test"), None);
    assert_eq!(received(&c, "cy@example.test"), Some((1, "Cy".into(), 40)));
    assert_eq!(rows(&c, "contacts"), 1, "nothing left behind");
}

/// Removing the account empties both tables of its rows.
#[test]
fn account_removal_clears_its_contacts() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    put(&c, "INBOX", 1, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
    put(&c, "Sent", 2, "Me", "me@h.io", &to("cy@example.test"), "{}", "<m2@x>", 20);
    assert!(rows(&c, "contacts") > 0);
    e.rpc("mobile.accounts.remove", json!({ "accountId": "a1" })).unwrap();
    assert_eq!(rows(&c, "contacts"), 0);
    assert_eq!(rows(&c, "message_addr"), 0);
}

/// A store from before schema 11 gets both tables built from the mail it holds.
#[test]
fn the_step_to_11_backfills_the_mail_already_held() {
    let tmp = tempfile::tempdir().unwrap();
    {
        let _e = open(tmp.path());
        let c = raw(tmp.path());
        seed_account(&c);
        put(&c, "INBOX", 1, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
        put(&c, "INBOX", 2, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m2@x>", 20);
        put(&c, "Sent", 3, "Me", "me@h.io", &to("cy@example.test"), "{}", "<m3@x>", 30);
        // Back to a schema 10 file: no derived tables, no triggers.
        let triggers: Vec<String> =
            c.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        for t in triggers {
            c.execute_batch(&format!("DROP TRIGGER {t};")).unwrap();
        }
        c.execute_batch("ALTER TABLE accounts DROP COLUMN login; ALTER TABLE folders DROP COLUMN modseq; ALTER TABLE folders DROP COLUMN flags_due; DROP INDEX messages_gm_msgid; ALTER TABLE messages DROP COLUMN gm_msgid; DROP TABLE IF EXISTS contacts; DROP TABLE IF EXISTS message_addr; PRAGMA user_version = 10;").unwrap();
    }
    let e = open(tmp.path());
    let c = raw(tmp.path());
    assert_eq!(received(&c, "ada@example.test"), Some((2, "Ada".into(), 20)));
    let sent: Option<i64> = c
        .query_row("SELECT count FROM contacts WHERE account_id = 'a1' AND folder = 'Sent' AND role = 'to' AND address = 'cy@example.test'", [], |r| r.get(0))
        .ok();
    assert_eq!(sent, Some(1));
    assert_eq!(rows(&c, "message_addr"), 6, "from and to of each of the three");
    // And the readers see it.
    let top = e.rpc("mobile.contacts.top", json!({})).unwrap();
    let latest: Vec<&str> = top["latest"].as_array().unwrap().iter().map(|c| c["address"].as_str().unwrap()).collect();
    assert_eq!(latest, ["cy@example.test", "ada@example.test"], "{top}");
}

/// Mail another engine of the same dir stored (a background run's) is found at once: the readers
/// read the tables, not a copy kept in memory.
#[test]
fn readers_see_mail_another_connection_stored() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    put(&c, "INBOX", 1, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
    let search = |q: &str| e.rpc("mobile.people.contacts.search", json!({ "query": q })).unwrap();
    let messages = || e.rpc("mobile.people.messages", json!({ "address": "ada@example.test" })).unwrap()["items"].as_array().unwrap().len();
    assert_eq!(search("ada")[0]["address"], "ada@example.test");
    assert_eq!(messages(), 1);
    put(&c, "INBOX", 2, "Adam", "adam@example.test", &to("me@h.io"), "{}", "<m2@x>", 20);
    put(&c, "INBOX", 3, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m3@x>", 30);
    assert_eq!(search("adam")[0]["address"], "adam@example.test", "new mail is offered");
    assert_eq!(messages(), 2, "and counted in the people workspace");
    assert_eq!(e.rpc("mobile.people.stats", json!({ "addresses": ["ada@example.test"] })).unwrap()["ada@example.test"]["received"], 2);
    c.execute("DELETE FROM messages WHERE uid = 3", []).unwrap();
    assert_eq!(messages(), 1, "a removed message leaves");
    // The people connection reads the mail without holding it: the engine still writes.
    e.set_setting("probe", "1").unwrap();
}

/// The stored `message_addr` rows are the ones core's own indexer writes for each message
/// (addresses normalised, roles, counted folders, message keys), so the people workspace counts
/// as desktop does.
#[test]
fn message_addr_rows_match_cores_indexer() {
    let tmp = tempfile::tempdir().unwrap();
    let _e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    let cases: Vec<(&str, i64, &str, &str, String, String, &str)> = vec![
        (
            "INBOX",
            1,
            " Ada ",
            "  <Ada@Example.TEST> ",
            json!([{ "name": " Me ", "address": "ME@h.io" }, { "name": "x", "address": "not an address" }, { "name": "", "address": "a b@x.io" }]).to_string(),
            json!({ "cc": [{ "name": "Cy", "address": "cy@x.io" }], "automated": true }).to_string(),
            " <m1@x> ",
        ),
        ("INBOX.Trash", 2, "", "bo@x.io", "[]".into(), "{}".into(), ""),
        ("[Gmail]/Spam", 3, "Spam", "s@x.io", "garbage".into(), "garbage".into(), "<m3@x>"),
        ("Archive/Deleted Items", 4, "D", "d@x.io", to("e@x.io"), json!({ "cc": "nope" }).to_string(), "m4@x"),
        ("Sent", 5, "Me", "me@h.io", json!([{ "name": "Anna", "address": "anna@x.io" }, { "name": "Anna", "address": "ANNA@x.io" }]).to_string(), "{}".into(), "<m5@x>"),
        ("Work/Junk E-mail", 6, "J", "j@x.io", "[]".into(), "{}".into(), "<>"),
        // Unicode as core reads it: lowercased past ASCII, any whitespace (NBSP) trimmed or refused.
        (
            "INBOX",
            7,
            "\u{a0}Jörg\u{a0}",
            "JÖRG@Ex.de",
            json!([{ "name": "", "address": "a\u{a0}b@x.io" }, { "name": "\u{a0}Nb\u{a0}", "address": "\u{a0}NB@x.io\u{a0}" }]).to_string(),
            "{}".into(),
            "<m7@x>",
        ),
    ];
    for (folder, uid, name, from, to_json, thread_json, mid) in &cases {
        put(&c, folder, *uid, name, from, to_json, thread_json, mid, 100 + uid);
    }
    type Row = (String, String, i64, String, String, String, i64, i64, String);
    let read = |conn: &Connection, table: &str| -> BTreeSet<Row> {
        conn.prepare(&format!("SELECT account_id, mailbox_path, uid, address, role, name, sort_ms, counted, msg_key FROM {table}"))
            .and_then(|mut st| {
                st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))?
                    .collect::<Result<BTreeSet<Row>, _>>()
            })
            .unwrap_or_default()
    };
    let core = Connection::open_in_memory().unwrap();
    core.execute_batch(
        "CREATE TABLE message_addr (account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, uid INTEGER NOT NULL, address TEXT NOT NULL,
           role TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', sort_ms INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1,
           msg_key TEXT NOT NULL DEFAULT '', PRIMARY KEY (account_id, mailbox_path, uid, role, address)) WITHOUT ROWID;",
    )
    .unwrap();
    for (folder, uid, name, from, to_json, thread_json, mid) in &cases {
        let thread: Value = serde_json::from_str(thread_json).unwrap_or(Value::Null);
        let header = json!({
            "from": { "name": name, "address": from },
            "to": serde_json::from_str::<Value>(to_json).unwrap_or(Value::Null),
            "cc": thread["cc"],
            "messageId": mid,
        });
        mailvault_core::people::message_addr::index_row(&core, "a1", folder, *uid as u32, 100 + uid, &header).unwrap();
    }
    let want = read(&core, "message_addr");
    assert!(want.len() > 8, "{want:?}");
    assert_eq!(read(&c, "message_addr"), want);
}

/// A contact's count off from its rows (a file written by another build) never fails a delete:
/// with no row left the contact goes.
#[test]
fn a_drifted_count_never_fails_a_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let _e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    put(&c, "INBOX", 1, "Ada", "ada@example.test", &to("me@h.io"), "{}", "<m1@x>", 10);
    c.execute("UPDATE contacts SET count = count + 5", []).unwrap();
    let r = c.execute("DELETE FROM messages WHERE uid = 1", []);
    assert!(r.is_ok(), "{r:?}");
    assert_eq!(rows(&c, "contacts"), 0);
}

/// `n` messages over `folders` folders (INBOX when one), from `senders` senders, all to the user,
/// no names anywhere: the shape that makes a newest-name lookup walk every row of an address.
fn seed_many(c: &Connection, n: i64, folders: i64, senders: i64) {
    c.execute(
        "WITH RECURSIVE i(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM i WHERE n + 1 < ?1)
         INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged,
           has_attachments, message_id, to_json)
         SELECT 'a1', CASE WHEN ?2 = 1 THEN 'INBOX' ELSE 'F' || (n % ?2) END, n + 1, 's', '', 's' || (n % ?3) || '@x.test',
                1000 + n, '', 1, 0, 0, '<' || n || '@x>', '[{\"name\":\"\",\"address\":\"me@h.io\"}]'
           FROM i",
        (n, folders, senders),
    )
    .unwrap();
}

/// Deleting mail keeps each row's cost to a few index seeks, however many rows the address has:
/// a 199-row delete tap of the newest of 20k messages to the user, then the whole folder.
#[test]
fn deletes_stay_fast_beside_many_rows_of_one_address() {
    let tmp = tempfile::tempdir().unwrap();
    let _e = open(tmp.path());
    let c = raw(tmp.path());
    seed_account(&c);
    let n = 20_000;
    seed_many(&c, n, 1, 50);
    // SQLite's own steps, not the clock: a busy machine stretches milliseconds, never these.
    let mut delete = c.prepare("DELETE FROM messages WHERE account_id = 'a1' AND folder = 'INBOX' AND uid > ?1").unwrap();
    assert_eq!(delete.execute([n - 199]).unwrap(), 199);
    let tap = delete.get_status(rusqlite::StatementStatus::VmStep) / 199;
    let me: (i64, i64) = c
        .query_row("SELECT count, last_seen FROM contacts WHERE account_id = 'a1' AND folder = 'INBOX' AND role = 'to' AND address = 'me@h.io'", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(me, (n - 199, 1000 + n - 200));
    let t = Instant::now();
    c.execute("DELETE FROM messages WHERE account_id = 'a1' AND folder = 'INBOX'", []).unwrap();
    let removal = t.elapsed();
    eprintln!("delete tap (199 of {n}): {tap} steps a row; folder removal ({}): {removal:?}", n - 199);
    assert_eq!(rows(&c, "contacts"), 0);
    assert_eq!(rows(&c, "message_addr"), 0);
    assert!(tap < 5_000, "a deleted row took {tap} steps");
    assert!(removal < Duration::from_secs(5), "folder removal took {removal:?}");
}

/// The step to schema 11 indexes 100k messages (one address in each of 400 folders, senders
/// spread over them) in seconds, in the launch transaction.
#[test]
fn the_step_to_11_indexes_100k_messages_in_seconds() {
    let tmp = tempfile::tempdir().unwrap();
    let n = 100_000;
    {
        let _e = open(tmp.path());
        let c = raw(tmp.path());
        seed_account(&c);
        let triggers: Vec<String> =
            c.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        for t in triggers {
            c.execute_batch(&format!("DROP TRIGGER {t};")).unwrap();
        }
        c.execute_batch("ALTER TABLE accounts DROP COLUMN login; ALTER TABLE folders DROP COLUMN modseq; ALTER TABLE folders DROP COLUMN flags_due; DROP INDEX messages_gm_msgid; ALTER TABLE messages DROP COLUMN gm_msgid; DROP TABLE IF EXISTS contacts; DROP TABLE IF EXISTS message_addr; PRAGMA user_version = 10;").unwrap();
        seed_many(&c, n, 400, 997);
    }
    let t = Instant::now();
    let _e = open(tmp.path());
    let took = t.elapsed();
    eprintln!("step to 11 over {n} messages: {took:?}");
    let c = raw(tmp.path());
    assert_eq!(rows(&c, "message_addr"), 2 * n);
    let me: i64 = c.query_row("SELECT sum(count) FROM contacts WHERE role = 'to' AND address = 'me@h.io'", [], |r| r.get(0)).unwrap();
    assert_eq!(me, n);
    assert!(took < Duration::from_secs(10), "the step took {took:?}");
}
