//! Row identity: every email row the daemon hands the app names its message.
//!
//! A uid names a message only inside one folder of one account, and a delete
//! has to prove the message it removes. So each row carries, under fixed
//! camelCase keys: `accountId`, `mailbox`, `uid`, `messageId` (always present,
//! `null` when the mail has none) and exactly one of
//!
//! - `nativeIdentity`: the folder generation the row was read under (server
//!   rows), or `null` with `identityPending: true` when the folder has none
//!   yet (never synced, such as Gmail's All Mail, or a vault copy whose
//!   generation is unknown): the delete path then proves the folder live;
//! - `localIdentity`: `{source, staged}` for a message with no server copy
//!   (`source: "local-only"`, or a send still staged here).
//!
//! The legacy `_accountId`/`_mailbox` mirrors stay populated.
//!
//! The identity keys are stamped at READ time and never stored: a folder's
//! generation changes with its UIDVALIDITY, so `strip_volatile` takes them off
//! every row before a write.

use crate::imap::NativeHeaderIdentity;
use serde_json::{json, Map, Value};

/// Keys a write must never persist (they go stale with the folder).
pub const VOLATILE_KEYS: [&str; 5] = ["nativeIdentity", "localIdentity", "identityPending", "_nativeIdentity", "_nativeExpectedIdentity"];

/// Remove the read-time identity keys from a row about to be stored.
pub fn strip_volatile(row: &mut Value) {
    if let Some(object) = row.as_object_mut() {
        for key in VOLATILE_KEYS {
            object.remove(key);
        }
    }
}

/// A message with no server copy: composed here and still staged, or kept
/// only on this machine.
pub fn is_local_row(row: &Map<String, Value>) -> bool {
    row.get("source").and_then(Value::as_str) == Some("local-only")
        || row.get("_localStaged").and_then(Value::as_bool) == Some(true)
        || row.get("_localOnlyFolder").and_then(Value::as_bool) == Some(true)
}

fn own_account(row: &Map<String, Value>) -> Option<&str> {
    ["accountId", "_accountId"].iter().find_map(|key| row.get(*key).and_then(Value::as_str).filter(|s| !s.is_empty()))
}

/// The row's Message-ID as stored, whichever spelling it was written under.
pub fn message_id_of(row: &Map<String, Value>) -> Option<&str> {
    ["messageId", "message_id"].iter().find_map(|key| row.get(*key).and_then(Value::as_str))
}

/// Stamp `row` as a message of `account`'s `mailbox`. `native` is the folder
/// generation it was read under (`None` when unknown). A row that already
/// names another account is left untouched and refused: a row is never moved
/// to an account it did not come from.
pub fn stamp(row: &mut Value, account: &str, mailbox: &str, native: Option<&NativeHeaderIdentity>) -> Result<(), String> {
    let object = row.as_object_mut().ok_or("row_identity: row is not an object")?;
    if let Some(own) = own_account(object).filter(|own| *own != account) {
        let error = format!("row_identity: row of account {own} offered as {account}");
        tracing::warn!("{error}");
        return Err(error);
    }
    let message_id = message_id_of(object).map(str::to_owned);
    object.insert("accountId".into(), account.into());
    object.insert("_accountId".into(), account.into());
    object.insert("mailbox".into(), mailbox.into());
    object.insert("_mailbox".into(), mailbox.into());
    object.insert("messageId".into(), message_id.map_or(Value::Null, Value::String));
    if is_local_row(object) {
        let source = object.get("source").and_then(Value::as_str).map(str::to_owned);
        let staged = object.get("_localStaged").and_then(Value::as_bool) == Some(true);
        object.remove("nativeIdentity");
        object.remove("identityPending");
        object.insert("localIdentity".into(), json!({ "source": source, "staged": staged }));
        return Ok(());
    }
    object.remove("localIdentity");
    match native.filter(|n| n.account_id == account && n.mailbox == mailbox && !n.origin_hash.is_empty() && n.uid_validity != Some(0)) {
        Some(identity) => {
            object.insert("nativeIdentity".into(), serde_json::to_value(identity).map_err(|e| e.to_string())?);
            object.remove("identityPending");
        }
        None => {
            object.insert("nativeIdentity".into(), Value::Null);
            object.insert("identityPending".into(), Value::Bool(true));
        }
    }
    Ok(())
}

/// `stamp` every row of a batch; a refused row is left as it was (and logged).
pub fn stamp_all(rows: &mut [Value], account: &str, mailbox: &str, native: Option<&NativeHeaderIdentity>) {
    for row in rows {
        let _ = stamp(row, account, mailbox, native);
    }
}

/// The folder generation a header envelope (or a header-cache meta) records,
/// read leniently: anything that is not a valid generation of exactly this
/// folder is none, so a damaged meta marks rows pending instead of failing a
/// list read that works today.
pub fn envelope_identity(envelope: &Value, account: &str, mailbox: &str) -> Option<NativeHeaderIdentity> {
    let identity: NativeHeaderIdentity = serde_json::from_value(envelope.get("nativeIdentity").filter(|v| !v.is_null())?.clone()).ok()?;
    (identity.account_id == account && identity.mailbox == mailbox && !identity.origin_hash.is_empty() && identity.uid_validity != Some(0))
        .then_some(identity)
}

/// Stamp every row of a header envelope (`{..meta, emails: [..]}`) with the
/// generation the envelope itself records. The envelope's other keys are
/// left as they are.
pub fn stamp_envelope(envelope: &mut Value, account: &str, mailbox: &str) {
    let identity = envelope_identity(envelope, account, mailbox);
    if let Some(rows) = envelope.get_mut("emails").and_then(Value::as_array_mut) {
        stamp_all(rows, account, mailbox, identity.as_ref());
    }
}

/// `stamp_envelope` over an envelope's JSON text; text that is not an
/// envelope comes back as it was.
pub fn stamp_envelope_text(text: String, account: &str, mailbox: &str) -> String {
    let Ok(mut envelope) = serde_json::from_str::<Value>(&text) else { return text };
    if !envelope.get("emails").is_some_and(Value::is_array) { return text; }
    stamp_envelope(&mut envelope, account, mailbox);
    serde_json::to_string(&envelope).unwrap_or(text)
}

/// The four stored identity fields a write puts on a row (the volatile ones
/// go): `accountId`, `mailbox`, `uid` (kept as given) and `messageId` (from
/// either spelling, `null` when none).
pub fn stored_fields(row: &mut Value, account: &str, mailbox: &str) {
    strip_volatile(row);
    let Some(object) = row.as_object_mut() else { return };
    object.insert("accountId".into(), account.into());
    object.insert("mailbox".into(), mailbox.into());
    // One Message-ID key per stored row: readers that accept both spellings
    // (`#[serde(alias = "message_id")]`) see two keys as a duplicate field and
    // drop the row. A row with the snake-case key keeps only that one (its own
    // value, else the camelCase one); read-time stamping adds `messageId`.
    if object.contains_key("message_id") {
        let camel = object.remove("messageId");
        if !object.get("message_id").is_some_and(Value::is_string) {
            if let Some(id) = camel.filter(Value::is_string) { object.insert("message_id".into(), id); }
        }
    } else {
        let message_id = message_id_of(object).map(str::to_owned);
        object.insert("messageId".into(), message_id.map_or(Value::Null, Value::String));
    }
}

/// Does `row` carry everything a delete needs to name its message?
pub fn is_complete(row: &Value) -> bool {
    let Some(object) = row.as_object() else { return false };
    let text = |key: &str| object.get(key).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let uid = object.get("uid").and_then(Value::as_u64).is_some_and(|u| u > 0 && u <= u64::from(u32::MAX));
    let message_id = object.get("messageId").is_some_and(|v| v.is_null() || v.is_string());
    let native = object.get("nativeIdentity").is_some_and(|v| v.is_object())
        || (object.get("nativeIdentity").is_some_and(Value::is_null) && object.get("identityPending").and_then(Value::as_bool) == Some(true));
    let local = object.get("localIdentity").is_some_and(Value::is_object);
    text("accountId") && text("mailbox") && uid && message_id && (native ^ local)
}

/// The stored-row convergence: one table at a time, one unit at a time.
///
/// Each unit is ONE `UPDATE` (over at most `UNIT_ROWS` rows past
/// the table's cursor) in its own short `BEGIN IMMEDIATE` transaction, with
/// the cursor written in the same transaction, so a concurrent writer never
/// has its row overwritten with stale JSON and a restart resumes where the
/// last committed unit stopped. Readers never wait for it: rows are stamped
/// at read time whatever the table holds.
pub mod migrate {
    use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

    pub const UNIT_ROWS: i64 = 200;
    /// The cursor value once the index has been walked to its end.
    pub const DONE: &str = "done";
    /// The same for the custody tables. Not `DONE`: earlier builds could write
    /// that over a table the legacy import had yet to fill, and imported the
    /// records without their names. `cursor` reads any other text as the
    /// start, so a table with the old mark is walked once more.
    pub const DONE_AFTER_IMPORT: &str = "done.2";

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Table {
        HeaderCache,
        VaultEntries,
        IndexMessages,
    }

    impl Table {
        pub fn name(self) -> &'static str {
            match self {
                Table::HeaderCache => "header_cache",
                Table::VaultEntries => "vault_entries",
                Table::IndexMessages => "messages",
            }
        }
        pub fn cursor_key(self) -> &'static str {
            match self {
                Table::HeaderCache => crate::custody::db::ROW_IDENTITY_CURSOR_HEADER_CACHE,
                Table::VaultEntries => crate::custody::db::ROW_IDENTITY_CURSOR_VAULT_ENTRIES,
                Table::IndexMessages => crate::search_index::db::ROW_IDENTITY_CURSOR,
            }
        }
        fn done(self) -> &'static str {
            match self {
                Table::HeaderCache | Table::VaultEntries => DONE_AFTER_IMPORT,
                Table::IndexMessages => DONE,
            }
        }
        fn update(self) -> String {
            match self {
                Table::HeaderCache => custody_update("header_cache", "header_json"),
                Table::VaultEntries => custody_update("vault_entries", "entry_json"),
                // The folder is the vault dir's mailbox, known only at read time.
                Table::IndexMessages => "UPDATE messages SET row_json = json_set(row_json, '$.accountId', account_id, '$.uid', uid, \
                    CASE WHEN json_type(row_json, '$.message_id') IS NULL THEN '$.messageId' ELSE '$.uid' END, \
                    CASE WHEN json_type(row_json, '$.message_id') IS NULL THEN COALESCE(json_extract(row_json, '$.messageId'), message_id) ELSE uid END) \
                    WHERE id BETWEEN ?1 AND ?2 AND json_valid(row_json) AND json_type(row_json) = 'object' \
                    AND (json_type(row_json, '$.accountId') IS NULL OR json_type(row_json, '$.uid') IS NULL \
                    OR (json_type(row_json, '$.messageId') IS NULL AND json_type(row_json, '$.message_id') IS NULL))".into(),
            }
        }
        fn next_bound(self) -> &'static str {
            match self {
                Table::HeaderCache => "SELECT max(rowid) FROM (SELECT rowid FROM header_cache WHERE rowid > ?1 ORDER BY rowid LIMIT ?2)",
                Table::VaultEntries => "SELECT max(rowid) FROM (SELECT rowid FROM vault_entries WHERE rowid > ?1 ORDER BY rowid LIMIT ?2)",
                Table::IndexMessages => "SELECT max(id) FROM (SELECT id FROM messages WHERE id > ?1 ORDER BY id LIMIT ?2)",
            }
        }
    }

    /// Names the custody rows of a unit that miss a field, from the key they
    /// are stored under. `json_insert` only adds: a name a row has is kept. A
    /// malformed row is skipped (never aborts the unit), a converged one is
    /// not rewritten, and one whose own names say another message than its key
    /// is left as it is. A row naming its Message-ID in the snake spelling
    /// keeps that one key (the last pair then adds a `uid` that is there), so
    /// no reader gets the field twice (`stored_fields`).
    fn custody_update(table: &str, json: &str) -> String {
        format!(
            "UPDATE {table} SET {json} = json_insert({json}, '$.accountId', account_id, '$.mailbox', mailbox_path, '$.uid', uid, \
             CASE WHEN json_type({json}, '$.message_id') IS NULL THEN '$.messageId' ELSE '$.uid' END, NULL) \
             WHERE rowid BETWEEN ?1 AND ?2 AND json_valid({json}) AND json_type({json}) = 'object' \
             AND (json_type({json}, '$.accountId') IS NULL OR json_type({json}, '$.mailbox') IS NULL OR json_type({json}, '$.uid') IS NULL \
             OR (json_type({json}, '$.messageId') IS NULL AND json_type({json}, '$.message_id') IS NULL)) \
             AND COALESCE(json_extract({json}, '$.accountId'), account_id) = account_id \
             AND COALESCE(json_extract({json}, '$._accountId'), account_id) = account_id \
             AND COALESCE(json_extract({json}, '$.mailbox'), mailbox_path) = mailbox_path \
             AND COALESCE(json_extract({json}, '$._mailbox'), mailbox_path) = mailbox_path \
             AND COALESCE(json_extract({json}, '$.uid'), uid) = uid"
        )
    }

    /// Where the table's walk stands: `None` when it is done (or the store
    /// never had the cursor, which a store without the step cannot have).
    pub fn cursor(conn: &Connection, table: Table) -> Result<Option<i64>, String> {
        let value = crate::sqlite_meta::meta_get_checked(conn, table.cursor_key())?;
        Ok(match value.as_deref() {
            None => None,
            Some(text) if text == table.done() => None,
            Some(text) => Some(text.parse::<i64>().unwrap_or(0)),
        })
    }

    /// One unit. `Ok(Some(n))`: `n` rows rewritten, more may follow;
    /// `Ok(None)`: the table is done (its cursor now says so).
    pub fn unit(conn: &Connection, table: Table) -> Result<Option<usize>, String> {
        let err = |e: rusqlite::Error| e.to_string();
        let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(err)?;
        let Some(from) = cursor(&tx, table)? else { return Ok(None) };
        let upto: Option<i64> = tx.query_row(table.next_bound(), params![from, UNIT_ROWS], |r| r.get(0)).optional().map_err(err)?.flatten();
        let Some(upto) = upto else {
            crate::sqlite_meta::meta_set(&tx, table.cursor_key(), table.done())?;
            tx.commit().map_err(err)?;
            return Ok(None);
        };
        let rewritten = tx.execute(&table.update(), params![from + 1, upto]).map_err(err)?;
        crate::sqlite_meta::meta_set(&tx, table.cursor_key(), &upto.to_string())?;
        tx.commit().map_err(err)?;
        Ok(Some(rewritten))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(account: &str, mailbox: &str) -> NativeHeaderIdentity {
        NativeHeaderIdentity { account_id: account.into(), mailbox: mailbox.into(), uid_validity: Some(9), origin_hash: "o".into(), jmap_mailbox_id: None }
    }

    #[test]
    fn a_server_row_gets_its_folder_and_generation() {
        let mut row = json!({"uid": 7, "messageId": "<a@b>", "subject": "s"});
        stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        assert_eq!(row["accountId"], "acc");
        assert_eq!(row["_accountId"], "acc");
        assert_eq!(row["mailbox"], "INBOX");
        assert_eq!(row["_mailbox"], "INBOX");
        assert_eq!(row["uid"], 7);
        assert_eq!(row["messageId"], "<a@b>");
        assert_eq!(row["nativeIdentity"]["uidValidity"], 9);
        assert_eq!(row["nativeIdentity"]["originHash"], "o");
        assert!(row.get("identityPending").is_none());
        assert!(row.get("localIdentity").is_none());
        assert!(is_complete(&row));
    }

    #[test]
    fn a_local_row_gets_a_local_identity_and_no_native_one() {
        for mut row in [json!({"uid": 3, "source": "local-only"}), json!({"uid": 3, "_localStaged": true, "nativeIdentity": {"x": 1}}), json!({"uid": 3, "source": "local", "_localOnlyFolder": true})] {
            stamp(&mut row, "acc", "Sent", Some(&identity("acc", "Sent"))).unwrap();
            assert!(row.get("nativeIdentity").is_none(), "{row}");
            assert!(row["localIdentity"].is_object(), "{row}");
            assert!(is_complete(&row), "{row}");
        }
        let mut staged = json!({"uid": 3, "_localStaged": true});
        stamp(&mut staged, "acc", "Sent", None).unwrap();
        assert_eq!(staged["localIdentity"], json!({"source": null, "staged": true}));
    }

    #[test]
    fn a_snake_case_message_id_is_published_camel_case() {
        let mut row = json!({"uid": 4, "message_id": "<s@n>"});
        stamp(&mut row, "acc", "INBOX", None).unwrap();
        assert_eq!(row["messageId"], "<s@n>");
    }

    #[test]
    fn a_missing_message_id_is_a_present_null_and_never_erases_one() {
        let mut row = json!({"uid": 5});
        stamp(&mut row, "acc", "INBOX", None).unwrap();
        assert!(row.as_object().unwrap().contains_key("messageId"));
        assert!(row["messageId"].is_null());
        let mut kept = json!({"uid": 5, "messageId": "<k@k>", "message_id": null});
        stamp(&mut kept, "acc", "INBOX", None).unwrap();
        assert_eq!(kept["messageId"], "<k@k>");
    }

    #[test]
    fn a_folder_with_no_generation_marks_the_row_pending() {
        let mut row = json!({"uid": 6, "messageId": "<p@p>"});
        stamp(&mut row, "acc", "[Gmail]/All Mail", None).unwrap();
        assert!(row["nativeIdentity"].is_null());
        assert_eq!(row["identityPending"], true);
        assert!(is_complete(&row));
        // A generation of another folder is no generation of this one.
        let mut other = json!({"uid": 6});
        stamp(&mut other, "acc", "INBOX", Some(&identity("acc", "Sent"))).unwrap();
        assert_eq!(other["identityPending"], true);
    }

    #[test]
    fn a_row_of_another_account_is_refused_and_left_untouched() {
        let original = json!({"uid": 8, "_accountId": "other", "_mailbox": "INBOX"});
        let mut row = original.clone();
        assert!(stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).is_err());
        assert_eq!(row, original);
        let mut canonical = json!({"uid": 8, "accountId": "other"});
        assert!(stamp(&mut canonical, "acc", "INBOX", None).is_err());
        let mut same = json!({"uid": 8, "_accountId": "acc"});
        assert!(stamp(&mut same, "acc", "INBOX", None).is_ok());
    }

    #[test]
    fn is_complete_rejects_rows_missing_any_field() {
        let mut full = json!({"uid": 9, "messageId": null});
        stamp(&mut full, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        assert!(is_complete(&full));
        for key in ["accountId", "mailbox", "uid", "messageId", "nativeIdentity"] {
            let mut row = full.clone();
            row.as_object_mut().unwrap().remove(key);
            assert!(!is_complete(&row), "without {key}");
        }
        let mut both = full.clone();
        both["localIdentity"] = json!({"source": null, "staged": false});
        assert!(!is_complete(&both), "native and local at once");
        assert!(!is_complete(&json!({"uid": 1, "accountId": "a", "mailbox": "INBOX", "messageId": null, "nativeIdentity": null})), "null native without pending");
    }

    #[test]
    fn an_envelope_stamps_its_rows_with_its_own_generation_and_a_bad_one_marks_them_pending() {
        let proof = serde_json::to_value(identity("acc", "INBOX")).unwrap();
        let mut envelope = json!({"nativeIdentity": proof, "totalCached": 2, "emails": [{"uid": 1, "messageId": "<a@a>"}, {"uid": 2}]});
        stamp_envelope(&mut envelope, "acc", "INBOX");
        assert_eq!(envelope["totalCached"], 2);
        for row in envelope["emails"].as_array().unwrap() {
            assert!(is_complete(row), "{row}");
            assert_eq!(row["nativeIdentity"], proof);
        }
        for bad in [json!({"accountId": "other", "mailbox": "INBOX", "uidValidity": 9, "originHash": "o"}), json!({"accountId": "acc", "mailbox": "INBOX", "uidValidity": 0, "originHash": "o"}), json!("garbage"), Value::Null] {
            let text = json!({"nativeIdentity": bad, "emails": [{"uid": 1}]}).to_string();
            let stamped: Value = serde_json::from_str(&stamp_envelope_text(text, "acc", "INBOX")).unwrap();
            let row = &stamped["emails"][0];
            assert!(is_complete(row), "{row}");
            assert_eq!(row["identityPending"], true, "{row}");
        }
        assert_eq!(stamp_envelope_text("not json".into(), "acc", "INBOX"), "not json");
    }

    /// An app row written back (a bin row recovered, a header saved) carries
    /// `messageId`; stored beside `message_id`, serde-alias readers (Insights)
    /// see a duplicate field and drop the row. One key stays: the snake one.
    #[test]
    fn stored_fields_keep_one_message_id_key_when_both_arrive() {
        let mut both = json!({"uid": 4, "messageId": "<a@a>", "message_id": "<a@a>"});
        stored_fields(&mut both, "acc", "INBOX");
        assert_eq!(both, json!({"uid": 4, "message_id": "<a@a>", "accountId": "acc", "mailbox": "INBOX"}));
        let mut null_snake = json!({"uid": 5, "messageId": "<b@b>", "message_id": null});
        stored_fields(&mut null_snake, "acc", "INBOX");
        assert_eq!(null_snake, json!({"uid": 5, "message_id": "<b@b>", "accountId": "acc", "mailbox": "INBOX"}));
    }

    #[test]
    fn stored_fields_write_the_four_and_drop_the_volatile_keys() {
        let mut row = json!({"uid": 4, "message_id": "<s@s>", "nativeIdentity": {}, "_nativeIdentity": {}, "identityPending": true});
        stored_fields(&mut row, "acc", "INBOX");
        assert_eq!(row, json!({"uid": 4, "message_id": "<s@s>", "accountId": "acc", "mailbox": "INBOX"}));
    }

    #[test]
    fn strip_volatile_removes_every_read_time_key() {
        let mut row = json!({"uid": 1, "messageId": "<m@m>"});
        stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        row["_nativeIdentity"] = json!({});
        row["_nativeExpectedIdentity"] = json!({});
        row["identityPending"] = json!(true);
        row["localIdentity"] = json!({});
        strip_volatile(&mut row);
        for key in VOLATILE_KEYS {
            assert!(row.get(key).is_none(), "{key}");
        }
        assert_eq!(row["accountId"], "acc");
        assert_eq!(row["messageId"], "<m@m>");
    }

    mod migration {
        use super::super::migrate::{self, Table};
        use crate::custody::db as custody_db;
        use serde_json::Value;

        fn header(c: &rusqlite::Connection, uid: u32) -> Value {
            let text: String = c.query_row("SELECT header_json FROM header_cache WHERE uid = ?1", [uid], |r| r.get(0)).unwrap();
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        }

        fn seeded(n: u32) -> (tempfile::TempDir, rusqlite::Connection) {
            let tmp = tempfile::tempdir().unwrap();
            let c = custody_db::open(tmp.path()).unwrap();
            for uid in 1..=n {
                let json = if uid % 2 == 0 { format!("{{\"uid\":{uid},\"message_id\":\"<m{uid}@x>\"}}") } else { format!("{{\"uid\":{uid}}}") };
                c.execute("INSERT INTO header_cache VALUES ('acc', 'INBOX', ?1, 0, 0, ?2)", rusqlite::params![uid, json]).unwrap();
                c.execute("INSERT INTO vault_entries VALUES ('acc', 'Archive', ?1, ?2)", rusqlite::params![uid, json]).unwrap();
            }
            (tmp, c)
        }

        #[test]
        fn the_walk_names_every_stored_row_and_ends_done() {
            let (_t, c) = seeded(450);
            c.execute("INSERT INTO header_cache VALUES ('acc', 'INBOX', 9999, 0, 0, 'not json')", []).unwrap();
            let mut units = 0;
            while migrate::unit(&c, Table::HeaderCache).unwrap().is_some() { units += 1; }
            assert_eq!(units, 3, "451 rows in units of 200");
            assert_eq!(migrate::cursor(&c, Table::HeaderCache).unwrap(), None);
            for uid in 1..=450u32 {
                let row = header(&c, uid);
                assert_eq!(row["accountId"], "acc");
                assert_eq!(row["mailbox"], "INBOX");
                assert_eq!(row["uid"], uid);
                // Every row names its Message-ID once: a snake-case key stays the
                // only one, a row without one gains `messageId: null`.
                if uid % 2 == 0 {
                    assert_eq!(row["message_id"], format!("<m{uid}@x>"));
                    assert!(!row.as_object().unwrap().contains_key("messageId"));
                } else {
                    assert!(row.as_object().unwrap().contains_key("messageId"));
                    assert!(row["messageId"].is_null());
                }
            }
            assert_eq!(header(&c, 9999), Value::String("not json".into()), "a malformed row is skipped, never aborts");
            while migrate::unit(&c, Table::VaultEntries).unwrap().is_some() {}
            let entry: String = c.query_row("SELECT entry_json FROM vault_entries WHERE uid = 2", [], |r| r.get(0)).unwrap();
            let entry: Value = serde_json::from_str(&entry).unwrap();
            assert_eq!((entry["mailbox"].as_str(), entry["message_id"].as_str()), (Some("Archive"), Some("<m2@x>")));
            assert!(!entry.as_object().unwrap().contains_key("messageId"), "one Message-ID key per stored row");
        }

        #[test]
        fn a_walk_resumes_from_its_committed_cursor_and_a_second_pass_changes_nothing() {
            let (tmp, c) = seeded(300);
            assert_eq!(migrate::unit(&c, Table::HeaderCache).unwrap(), Some(200));
            drop(c);
            let c = custody_db::open(tmp.path()).unwrap();
            assert_eq!(migrate::cursor(&c, Table::HeaderCache).unwrap(), Some(200));
            assert_eq!(migrate::unit(&c, Table::HeaderCache).unwrap(), Some(100));
            assert_eq!(migrate::unit(&c, Table::HeaderCache).unwrap(), None);
            let before: Vec<String> = c.prepare("SELECT header_json FROM header_cache ORDER BY uid").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            crate::sqlite_meta::meta_set(&c, Table::HeaderCache.cursor_key(), "0").unwrap();
            let mut rewritten = 0;
            while let Some(n) = migrate::unit(&c, Table::HeaderCache).unwrap() { rewritten += n; }
            assert_eq!(rewritten, 0, "idempotent");
            let after: Vec<String> = c.prepare("SELECT header_json FROM header_cache ORDER BY uid").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            assert_eq!(before, after);
        }

        #[test]
        fn no_unit_holds_the_store_between_units() {
            // Each unit commits: a write (the sync's) lands between two units
            // and is never overwritten by the next.
            let (_t, c) = seeded(400);
            migrate::unit(&c, Table::HeaderCache).unwrap();
            assert!(c.is_autocommit(), "no transaction left open after a unit");
            c.execute("UPDATE header_cache SET header_json = '{\"uid\":300,\"subject\":\"fresh\"}' WHERE uid = 300", []).unwrap();
            while migrate::unit(&c, Table::HeaderCache).unwrap().is_some() {}
            let row = header(&c, 300);
            assert_eq!(row["subject"], "fresh", "the concurrent write survives");
            assert_eq!(row["accountId"], "acc");
        }

        fn texts(c: &rusqlite::Connection) -> Vec<String> {
            c.prepare("SELECT header_json FROM header_cache ORDER BY uid").unwrap().query_map([], |r| r.get(0)).unwrap()
                .chain(c.prepare("SELECT entry_json FROM vault_entries ORDER BY uid").unwrap().query_map([], |r| r.get(0)).unwrap())
                .map(Result::unwrap).collect()
        }

        /// Both custody tables walked as a start does: the rows rewritten, and the units it took.
        fn walk(c: &rusqlite::Connection) -> (usize, usize) {
            let (mut rows, mut units) = (0, 0);
            for table in [Table::HeaderCache, Table::VaultEntries] {
                while let Some(n) = migrate::unit(c, table).unwrap() { rows += n; units += 1; }
            }
            (rows, units)
        }

        /// The mark the builds before this one left on a table walked to its end.
        fn mark_done_as_before(c: &rusqlite::Connection) {
            for table in [Table::HeaderCache, Table::VaultEntries] {
                crate::sqlite_meta::meta_set(c, table.cursor_key(), "done").unwrap();
            }
        }

        /// An earlier build could mark the still empty tables done, then import
        /// the legacy records without their names: nothing named them again.
        #[test]
        fn records_imported_after_an_earlier_build_marked_the_tables_done_are_named() {
            let (tmp, c) = seeded(250);
            mark_done_as_before(&c);
            drop(c);
            let c = custody_db::open(tmp.path()).unwrap();
            assert_eq!(walk(&c), (500, 4), "every record, in units of 200");
            for text in texts(&c) {
                let row: Value = serde_json::from_str(&text).unwrap();
                assert_eq!(row["accountId"], "acc", "{row}");
                assert!(row["mailbox"] == "INBOX" || row["mailbox"] == "Archive", "{row}");
            }
            // Once: the next start does nothing.
            let changes = c.total_changes();
            assert_eq!(walk(&c), (0, 0));
            assert_eq!(c.total_changes(), changes);
        }

        #[test]
        fn a_healthy_vault_is_looked_over_once_and_no_record_is_written() {
            let (_t, c) = seeded(250);
            walk(&c);
            mark_done_as_before(&c);
            let before = texts(&c);
            assert_eq!(walk(&c), (0, 4));
            assert_eq!(texts(&c), before);
            let changes = c.total_changes();
            assert_eq!(walk(&c), (0, 0), "and never again");
            assert_eq!(c.total_changes(), changes, "not even its mark");
        }

        #[test]
        fn a_name_a_record_has_is_kept_and_a_record_naming_another_message_is_left_alone() {
            let (_t, c) = seeded(0);
            let kept = [
                (1, r#"{"uid":1,"accountId":"other"}"#),
                (2, r#"{"uid":2,"_accountId":"other"}"#),
                (3, r#"{"uid":3,"mailbox":"Sent"}"#),
                (4, r#"{"uid":4,"_mailbox":"Sent"}"#),
                (5, r#"{"uid":55}"#),
            ];
            for (uid, json) in kept {
                c.execute("INSERT INTO header_cache VALUES ('acc', 'INBOX', ?1, 0, 0, ?2)", rusqlite::params![uid, json]).unwrap();
                c.execute("INSERT INTO vault_entries VALUES ('acc', 'INBOX', ?1, ?2)", rusqlite::params![uid, json]).unwrap();
            }
            c.execute("INSERT INTO header_cache VALUES ('acc', 'INBOX', 6, 0, 0, ?1)", [r#"{"uid":6,"accountId":"acc","messageId":"<k@k>"}"#]).unwrap();
            assert_eq!(walk(&c).0, 1);
            let texts = texts(&c);
            assert_eq!(texts[..5], kept.map(|(_, json)| json.to_string()));
            assert_eq!(texts[6..], kept.map(|(_, json)| json.to_string()));
            assert_eq!(header(&c, 6), serde_json::json!({"uid": 6, "accountId": "acc", "mailbox": "INBOX", "messageId": "<k@k>"}));
        }

        /// The import never wrote the search index: its walk is not repeated.
        #[test]
        fn an_index_marked_done_stays_done() {
            let tmp = tempfile::tempdir().unwrap();
            let c = crate::search_index::db::open(tmp.path()).unwrap();
            crate::sqlite_meta::meta_set(&c, Table::IndexMessages.cursor_key(), "done").unwrap();
            assert_eq!(migrate::cursor(&c, Table::IndexMessages).unwrap(), None);
        }

        #[test]
        fn the_index_walk_takes_the_message_id_column() {
            let tmp = tempfile::tempdir().unwrap();
            let c = crate::search_index::db::open(tmp.path()).unwrap();
            c.execute("INSERT INTO messages (id, account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc, row_json) VALUES (1, 'acc', 'INBOX', 7, 'f', 0, 0, '<c@c>', 0, '{\"subject\":\"s\"}')", []).unwrap();
            assert_eq!(migrate::unit(&c, Table::IndexMessages).unwrap(), Some(1));
            assert_eq!(migrate::unit(&c, Table::IndexMessages).unwrap(), None);
            let json: String = c.query_row("SELECT row_json FROM messages WHERE id = 1", [], |r| r.get(0)).unwrap();
            let row: Value = serde_json::from_str(&json).unwrap();
            assert_eq!((row["accountId"].as_str(), row["uid"].as_u64(), row["messageId"].as_str(), row["subject"].as_str()), (Some("acc"), Some(7), Some("<c@c>"), Some("s")));
        }
    }
}
