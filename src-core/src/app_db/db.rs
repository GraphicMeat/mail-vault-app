//! The app-data store's file: `<app_data_dir>/app.db`.
//!
//! Everything the app keeps *about itself* rather than about the mail — where
//! the vault is, the security-scoped bookmarks that reach it, wire-byte
//! counters, classification state, and the journals of work confirmed but not
//! yet done. Before this it was eleven JSON files in the same directory.
//!
//! Open discipline deliberately differs from `custody::db` and
//! `search_index::db`: **no `locking_mode=EXCLUSIVE` and a non-zero
//! `busy_timeout`**, because two processes hold this one at once. The app
//! creates the macOS security-scoped bookmark and has to read it back at
//! launch to hand the daemon access to the vault — so the app cannot wait for
//! the daemon to exist, and the daemon cannot own the file exclusively. WAL's
//! `-shm` is fine here: unlike the vault, the app data dir is always local.
//!
//! Never deleted or rewritten on a read error. `pending_ops` and
//! `pending_backup_purge` are work the user already confirmed; losing them
//! silently is worse than reporting an unreadable store.

use rusqlite::{Connection, ErrorCode, Transaction, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

pub const DB_FILE: &str = "app.db";
pub const SCHEMA_VERSION: i64 = 12;

const SCHEMA_V1: &str = "
CREATE TABLE external_locations (
  slot         TEXT PRIMARY KEY,
  display_path TEXT NOT NULL,
  platform     TEXT NOT NULL,
  saved_at     INTEGER NOT NULL,
  legacy       INTEGER NOT NULL DEFAULT 0,
  -- NULL when only the metadata could be saved (bookmark creation failed, or
  -- a legacy raw path awaiting re-authorization): the old code told those
  -- apart by `<slot>-bookmark` being absent while `<slot>-meta.json` was not.
  bookmark     BLOB
);
CREATE TABLE transfer_stats (
  account_id TEXT NOT NULL, day TEXT NOT NULL, source TEXT NOT NULL,
  down INTEGER NOT NULL, up INTEGER NOT NULL,
  PRIMARY KEY (account_id, day, source)
);
CREATE TABLE classifications (
  account_id TEXT NOT NULL, email_key TEXT NOT NULL, entry_json TEXT NOT NULL,
  PRIMARY KEY (account_id, email_key)
);
CREATE TABLE classification_models (
  account_id TEXT PRIMARY KEY, model_json TEXT NOT NULL
);
CREATE TABLE classification_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL,
  item_json  TEXT NOT NULL
);
CREATE INDEX classification_queue_key ON classification_queue(dedupe_key);
CREATE TABLE pending_ops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  op         TEXT NOT NULL, account_id TEXT NOT NULL, mailbox TEXT NOT NULL,
  uids_json  TEXT NOT NULL, arg_json TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE pending_backup_purge (
  scope TEXT NOT NULL, uid INTEGER NOT NULL,
  PRIMARY KEY (scope, uid)
);
";

/// The metadata layer: tags, custom fields and saved views. It lives here and
/// not in `search_index`, because that index is rebuildable by design and a
/// rebuild would take user-authored data with it. Nothing here touches an
/// `.eml`, a server or a flag.
///
/// `msg_key` is `app_db::identity::msg_key` — the Message-ID where there is
/// one, so an assignment survives a move, a flag rename and a Graph resync.
const SCHEMA_V2: &str = "
CREATE TABLE tags (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT '',
  position   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX tags_name ON tags (name COLLATE NOCASE);
CREATE TABLE tag_assignments (
  tag_id     TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  msg_key    TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (tag_id, account_id, msg_key)
);
CREATE INDEX tag_assignments_msg ON tag_assignments (account_id, msg_key);
CREATE TABLE fields (
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  position     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX fields_scope_name ON fields (scope, name COLLATE NOCASE);
CREATE TABLE field_values (
  field_id   TEXT NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  msg_key    TEXT NOT NULL,
  value_json TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (field_id, account_id, msg_key)
);
CREATE INDEX field_values_msg ON field_values (account_id, msg_key);
CREATE TABLE views (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  icon     TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  builtin  TEXT,
  def_json TEXT NOT NULL
);
";

/// Scheduled Send's durable queue. A frozen `.eml` sits in the account's
/// vault `Scheduled` mailbox at `(mailbox, uid)`; this row is what the
/// daemon's `scheduled_send_worker` fires it off of. `msg_key` does not apply
/// here (`app_db::scheduled`'s module doc explains why) — a frozen draft has
/// no Message-ID until sent and lives in a mailbox only this app ever writes.
const SCHEMA_V3: &str = "
CREATE TABLE scheduled_sends (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL,
  mailbox     TEXT NOT NULL,
  uid         INTEGER NOT NULL,
  envelope    TEXT NOT NULL,
  local_time  TEXT NOT NULL,
  tz          TEXT NOT NULL,
  fire_at     INTEGER NOT NULL,
  status      TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX scheduled_sends_due ON scheduled_sends(status, fire_at);
";

/// Auto Tags (Phase 4). `constraints` is a deterministic prefilter (JSON —
/// see `app_db::auto_tags::Constraints`) evaluated in Rust before any model
/// ever sees the message. `allow_remote` is the privacy opt-in: a rule
/// without it can never be evaluated through `llm::Provider::Endpoint`.
/// `provider` is the JSON-encoded `llm::Provider` (daemon-only type — this
/// store treats it as an opaque blob) the STANDING worker evaluates the rule
/// through; absent/null defaults to on-device (`LocalGguf`), matching the
/// privacy default. `enabled_at` is when the rule most recently turned on:
/// the worker only ever considers mail that arrived at or after it, so
/// flipping a rule on never retroactively floods the model with years of
/// history — that is what the explicit, bounded `.backfill` is for.
///
/// `auto_tag_backfills` records what a backfill batch assigned — including
/// the tag it assigned, frozen at batch time — so it can be undone even if
/// the rule's own `tag_id` is edited later: `msg_key` is
/// `app_db::identity::msg_key`, same as `tag_assignments`.
///
/// `auto_tag_decisions` is the worker's dedupe: the idea behind
/// `classification_queue`'s own "never re-ask about a message with a result
/// already on record" (`classification.rs`'s `enqueue_inner` skips anything
/// `load_classifications` already has), scoped per rule here because several
/// rules can independently be mid-decision on the same message at once. A
/// row is written for EVERY outcome, match or not — that is what makes it a
/// decision rather than a cache.
const SCHEMA_V4: &str = "
CREATE TABLE auto_tag_rules (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  instruction    TEXT NOT NULL,
  constraints    TEXT NOT NULL,
  tag_id         TEXT NOT NULL,
  inbox_action   TEXT NOT NULL,
  min_confidence REAL NOT NULL,
  allow_remote   INTEGER NOT NULL DEFAULT 0,
  provider       TEXT NOT NULL DEFAULT 'null',
  enabled        INTEGER NOT NULL DEFAULT 0,
  enabled_at     INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE TABLE auto_tag_backfills (
  batch_id   TEXT NOT NULL,
  rule_id    TEXT NOT NULL,
  tag_id     TEXT NOT NULL,
  account_id TEXT NOT NULL,
  msg_key    TEXT NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (batch_id, account_id, msg_key)
);
CREATE INDEX auto_tag_backfills_batch ON auto_tag_backfills(batch_id);
CREATE TABLE auto_tag_decisions (
  rule_id    TEXT NOT NULL,
  account_id TEXT NOT NULL,
  msg_key    TEXT NOT NULL,
  matched    INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (rule_id, account_id, msg_key)
);
";

/// Snooze's queue: messages the app moved to the server's Snoozed folder and
/// `snooze_worker` moves back at `wake_at`. Keyed on `message_id` rather than
/// `msg_key` because it is only ever used to find the message on the server
/// again (`app_db::snooze`'s module doc); `uid_in_snoozed` is a hint.
const SCHEMA_V5: &str = "
CREATE TABLE snoozes (
  id              TEXT PRIMARY KEY,
  account_id      TEXT NOT NULL,
  from_mailbox    TEXT NOT NULL,
  snoozed_mailbox TEXT NOT NULL,
  uid_in_snoozed  INTEGER,
  message_id      TEXT NOT NULL,
  wake_at         INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  state           TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  retry_at        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX snoozes_due ON snoozes(state, wake_at);
";

/// Unsubscribe history (one row per attempt, whatever it came to) and the
/// BIMI logo cache: `svg` NULL is a cached "no logo" for the domain.
const SCHEMA_V6: &str = "
CREATE TABLE unsubscribes (
  id              INTEGER PRIMARY KEY,
  address         TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  unsubscribed_at INTEGER NOT NULL,
  method          TEXT NOT NULL,
  status          TEXT NOT NULL
);
CREATE INDEX unsubscribes_account ON unsubscribes(account_id, unsubscribed_at);
CREATE TABLE bimi_cache (
  domain     TEXT PRIMARY KEY,
  svg        BLOB,
  expires_at INTEGER NOT NULL
);
";

/// The deleted-mail bin (`app_db::deleted`): one row per message captured
/// just before the app deleted it, its whole `.eml` beside app.db in
/// `deleted/<id>.eml` unless `has_eml` is 0 (moved to Trash with no local
/// copy: the Trash copy is the only one). No UNIQUE on (account, mailbox, uid): a replayed
/// delete finds its row through `message_id IS ?`, which a NULL id matches.
const SCHEMA_V7: &str = "
CREATE TABLE deleted_messages (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL,
  mailbox     TEXT NOT NULL,
  uid         INTEGER NOT NULL,
  message_id  TEXT,
  flags       TEXT NOT NULL,
  row_json    TEXT NOT NULL,
  trash       TEXT,
  trash_uid   INTEGER,
  deleted_at  INTEGER NOT NULL,
  has_eml     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX deleted_messages_at ON deleted_messages(deleted_at);
CREATE INDEX deleted_messages_uid ON deleted_messages(account_id, mailbox, uid);
";

/// Network Activity, kept for the period the user chose (`net_log`). `id` is
/// arrival order, the only order the page lists in: `at_ms` is when a
/// connection STARTED, and a long IMAP session is recorded last. `country` is
/// ISO alpha-2, `'local'`, or NULL when unplaced; looked up as each row lands.
const SCHEMA_V8: &str = "
CREATE TABLE net_events (
  id          INTEGER PRIMARY KEY,
  at_ms       INTEGER NOT NULL,
  direction   TEXT NOT NULL,
  process     TEXT NOT NULL,
  protocol    TEXT NOT NULL,
  host        TEXT NOT NULL,
  ip          TEXT,
  port        INTEGER NOT NULL,
  purpose     TEXT NOT NULL,
  account     TEXT,
  bytes_up    INTEGER NOT NULL,
  bytes_down  INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  result      TEXT NOT NULL,
  commands    INTEGER,
  country     TEXT
);
CREATE INDEX net_events_at ON net_events(at_ms);
";

/// Follow-up reminders: app.db's schema v9 is `follow_up::TABLE_SQL`, the
/// table the phone's `mobile.db` creates too (one DDL for both stores).
const SCHEMA_V9: &str = super::follow_up::TABLE_SQL;

// NULL retains legacy UID-only authorization. Versioned JSON binds new work
// to the original native artifact without rewriting any existing obligation.
const SCHEMA_V11: &str = "CREATE TABLE local_drafts(draft_id TEXT PRIMARY KEY,state_json TEXT NOT NULL);
CREATE TABLE local_draft_locations(account_id TEXT NOT NULL,mailbox TEXT NOT NULL,uid INTEGER NOT NULL,draft_id TEXT NOT NULL,PRIMARY KEY(account_id,mailbox,uid));";

const SCHEMA_V10: &str = "ALTER TABLE pending_backup_purge ADD COLUMN proof_json TEXT;";

// The daemon's delete queue retries a journalled delete itself and keeps what
// it learned: how many send rounds the entry has had and the last reason each
// uid was refused (`{"<uid>": {"message", "at"}}`). Existing rows read as
// never tried. Each column is added only when missing, so a store whose
// recorded version is older than its tables (a test that rewinds it, a
// sibling build that numbered the same step) still opens.
const SCHEMA_V12: [(&str, &str); 2] = [
    ("attempts", "ALTER TABLE pending_ops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;"),
    ("failures_json", "ALTER TABLE pending_ops ADD COLUMN failures_json TEXT NOT NULL DEFAULT '{}';"),
];

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, OpenError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).map_err(sql)?;
    let names = stmt.query_map([], |r| r.get::<_, String>(1)).map_err(sql)?;
    for name in names {
        if name.map_err(sql)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Debug, PartialEq, Eq)]
pub enum OpenError {
    /// Not a database this build can read. Left exactly as it is.
    Corrupt(String),
    /// Written by a newer app. Left as it is for that app.
    Newer(i64),
    /// Locked by another process, permission, read-only volume, ...
    Io(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::Corrupt(e) => write!(f, "app store unreadable: {e}"),
            OpenError::Newer(v) => write!(f, "app store schema {v} is newer than this app ({SCHEMA_VERSION})"),
            OpenError::Io(e) => write!(f, "{e}"),
        }
    }
}

pub fn db_path(app_dir: &Path) -> PathBuf {
    app_dir.join(DB_FILE)
}

fn sql(e: rusqlite::Error) -> OpenError {
    match e.sqlite_error_code() {
        Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt) => OpenError::Corrupt(e.to_string()),
        _ => OpenError::Io(e.to_string()),
    }
}

/// **One** connection, for one app data dir. A process has exactly one app
/// data dir, so this is a cache of size one rather than a map: a map would
/// hold a connection open for every directory ever asked for, which in a test
/// binary is one per temp dir and runs the process out of file descriptors.
/// A different directory replaces the entry; the old connection closes as
/// soon as its last holder drops it.
static HANDLE: LazyLock<Mutex<Option<(PathBuf, Arc<Mutex<Connection>>)>>> =
    LazyLock::new(|| Mutex::new(None));

/// The process-wide handle for `app_dir`, opening (and migrating, and
/// importing the legacy JSON) on first use.
pub fn handle(app_dir: &Path) -> Result<Arc<Mutex<Connection>>, OpenError> {
    let key = app_dir.to_path_buf();
    if let Some((path, conn)) = HANDLE.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        if *path == key {
            return Ok(Arc::clone(conn));
        }
    }
    let conn = open(app_dir)?;
    super::import::run(&conn, app_dir);
    Ok(install(key, Arc::new(Mutex::new(conn))))
}

/// Put `opened` in the slot and hand it back — unless another caller already
/// installed one for the same directory while this one was opening, in which
/// case `opened` is dropped and theirs is returned. Two threads can both miss
/// the slot, and the loser has to give back the winner's connection or this
/// process ends up with two and the per-process `Mutex` serializes nothing.
/// Reachable at daemon startup, where the op journal, the stats flush and the
/// classification worker all land here from different blocking threads.
fn install(key: PathBuf, opened: Arc<Mutex<Connection>>) -> Arc<Mutex<Connection>> {
    let mut slot = HANDLE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((path, conn)) = slot.as_ref() {
        if *path == key {
            return Arc::clone(conn);
        }
    }
    *slot = Some((key, Arc::clone(&opened)));
    opened
}

/// Run `f` against the app store. `Err` carries the open failure's message;
/// no caller of this store has anything better to do with a failed open than
/// report it, so the error type collapses to `String` here.
pub fn with<T>(app_dir: &Path, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
    let shared = handle(app_dir).map_err(|e| e.to_string())?;
    let guard = shared.lock().unwrap_or_else(|p| p.into_inner());
    f(&guard)
}

/// Open, creating the file and its schema when there is none. Never deletes,
/// truncates or rewrites a file it cannot read.
pub fn open(app_dir: &Path) -> Result<Connection, OpenError> {
    std::fs::create_dir_all(app_dir)
        .map_err(|e| OpenError::Io(format!("create {}: {e}", app_dir.display())))?;
    let conn = Connection::open(db_path(app_dir)).map_err(sql)?;
    // Two processes share this file, so a BUSY has to be waited out rather
    // than reported (the opposite of `custody::db`, which one process owns).
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(sql)?;
    // The switch to WAL needs the file alone, and SQLite answers it BUSY at
    // once, whatever the timeout above: wait here for the same five seconds.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let mode: String = loop {
        match conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0)) {
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                && std::time::Instant::now() < deadline =>
                std::thread::sleep(std::time::Duration::from_millis(10)),
            answer => break answer.map_err(sql)?,
        }
    };
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(OpenError::Io(format!("journal_mode stayed {mode}")));
    }
    conn.execute_batch("PRAGMA synchronous=NORMAL;").map_err(sql)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Schema changes go through `meta.schema_version` with ordered steps here;
/// each new step gets a test from the previous version's DDL.
///
/// Two processes open this store, so the first open of a fresh file can be a
/// race: the steps run under `BEGIN IMMEDIATE` and the version is re-read
/// inside that lock, so the loser waits out its `busy_timeout`, sees the
/// schema already there and does nothing (rather than failing with "table
/// external_locations already exists").
fn migrate(conn: &Connection) -> Result<(), OpenError> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
        .map_err(sql)?;
    if schema_version(conn)? >= SCHEMA_VERSION {
        return Ok(());
    }
    conn.execute_batch("BEGIN IMMEDIATE;").map_err(sql)?;
    let stepped = (|| {
        let version = schema_version(conn)?;
        if version < 1 {
            conn.execute_batch(&format!(
                "{SCHEMA_V1} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '1');"
            ))
            .map_err(sql)?;
        }
        if version < 2 {
            conn.execute_batch(&format!(
                "{SCHEMA_V2} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '2');"
            ))
            .map_err(sql)?;
        }
        if version < 3 {
            conn.execute_batch(&format!(
                "{SCHEMA_V3} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3');"
            ))
            .map_err(sql)?;
        }
        if version < 4 {
            conn.execute_batch(&format!(
                "{SCHEMA_V4} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '4');"
            ))
            .map_err(sql)?;
        }
        if version < 5 {
            conn.execute_batch(&format!(
                "{SCHEMA_V5} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '5');"
            ))
            .map_err(sql)?;
        }
        if version < 6 {
            conn.execute_batch(&format!(
                "{SCHEMA_V6} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '6');"
            ))
            .map_err(sql)?;
        }
        if version < 7 {
            conn.execute_batch(&format!(
                "{SCHEMA_V7} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '7');"
            ))
            .map_err(sql)?;
        }
        if version < 8 {
            conn.execute_batch(&format!(
                "{SCHEMA_V8} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '8');"
            ))
            .map_err(sql)?;
        }
        if version < 9 {
            conn.execute_batch(&format!(
                "{SCHEMA_V9} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '9');"
            ))
            .map_err(sql)?;
        }
        if version < 10 {
            conn.execute_batch(&format!(
                "{SCHEMA_V10} INSERT OR REPLACE INTO meta(key,value) VALUES ('schema_version','10');"
            )).map_err(sql)?;
        }
        if version < 11 { conn.execute_batch(&format!("{SCHEMA_V11} INSERT OR REPLACE INTO meta(key,value) VALUES ('schema_version','11');")).map_err(sql)?; }
        if version < 12 {
            for (column, ddl) in SCHEMA_V12 {
                if !has_column(conn, "pending_ops", column)? {
                    conn.execute_batch(ddl).map_err(sql)?;
                }
            }
            conn.execute_batch("INSERT OR REPLACE INTO meta(key,value) VALUES ('schema_version','12');").map_err(sql)?;
        }
        Ok(())
    })();
    match stepped {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(sql),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

/// The stored schema version, refusing one this build cannot read.
fn schema_version(conn: &Connection) -> Result<i64, OpenError> {
    let version = meta_get(conn, "schema_version").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
    if version > SCHEMA_VERSION {
        return Err(OpenError::Newer(version));
    }
    Ok(version)
}

/// Run `f` inside a write transaction, or inline when the caller already
/// opened one. SQLite has no nested `BEGIN`, and the legacy import wraps every
/// store in one transaction while each store's own writer wants one too.
///
/// `BEGIN IMMEDIATE`: the app and the daemon both write this file, and a
/// deferred transaction that reads before it writes gets "database is locked"
/// at once when the other holds the write lock (SQLite never runs the busy
/// handler to upgrade a read into a write). Taking the lock up front waits it
/// out under `busy_timeout` instead.
pub fn in_txn<T>(conn: &Connection, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    txn(conn, TransactionBehavior::Immediate, f)
}

/// `in_txn` for a read that has to see one consistent state: it never takes
/// the write lock, so it never waits behind the other process's writer.
pub fn in_read_txn<T>(conn: &Connection, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    txn(conn, TransactionBehavior::Deferred, f)
}

fn txn<T>(conn: &Connection, behavior: TransactionBehavior, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    if !conn.is_autocommit() {
        return f();
    }
    let tx = Transaction::new_unchecked(conn, behavior).map_err(|e| e.to_string())?;
    let out = f()?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(out)
}

pub use crate::sqlite_meta::{meta_get, meta_set};

pub fn meta_clear(conn: &Connection, key: &str) -> Result<(), String> {
    conn.execute("DELETE FROM meta WHERE key = ?1", [key]).map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `HANDLE` is one process-wide slot (by design — see its own doc
    /// comment), and `cargo test` runs a binary's tests on many threads at
    /// once. A test that asserts on the slot's exact identity/eviction
    /// behavior (which of two connections is "the cached one" right now)
    /// races every other such test unless they take turns; every plain
    /// `open()` call elsewhere in this module bypasses the slot entirely and
    /// needs no lock. Real threads are not needed to exercise the race
    /// itself (see `the_loser_of_a_race_hands_back_the_winners_connection`'s
    /// own doc comment) — only to keep two *different* tests from
    /// interleaving their `handle()`/`install()` calls.
    static HANDLE_SLOT_TESTS: Mutex<()> = Mutex::new(());

    fn scratch(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("mv-appdb-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// The app and the daemon both write app.db. A transaction that reads and
    /// then writes must wait out the other one's write lock: a deferred one
    /// is answered "database is locked" on the spot, because SQLite never
    /// calls the busy handler to upgrade a read into a write.
    #[test]
    fn a_read_then_write_transaction_waits_out_another_writer() {
        let dir = scratch("txn-busy");
        let holder = open(&dir).unwrap();
        let conn = open(&dir).unwrap();
        let (locked, wait_locked) = std::sync::mpsc::channel();
        let other = std::thread::spawn(move || {
            holder.execute_batch("BEGIN IMMEDIATE; INSERT OR REPLACE INTO meta(key, value) VALUES ('other', '1');").unwrap();
            locked.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(300));
            holder.execute_batch("COMMIT;").unwrap();
        });
        wait_locked.recv().unwrap();

        let wrote = in_txn(&conn, || {
            let seen = meta_get(&conn, "mine");
            meta_set(&conn, "mine", &format!("{seen:?}"))
        });

        other.join().unwrap();
        assert_eq!(wrote, Ok(()));
        assert_eq!(meta_get(&conn, "other").as_deref(), Some("1"));
    }

    #[test]
    fn protected_purge_v9_migration_preserves_legacy_and_reopens() {
        let dir = scratch("protected-v9");
        {
            let c = Connection::open(db_path(&dir)).unwrap();
            c.execute_batch(&format!("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
                {SCHEMA_V1} {SCHEMA_V2} {SCHEMA_V3} {SCHEMA_V4} {SCHEMA_V5}
                {SCHEMA_V6} {SCHEMA_V7} {SCHEMA_V8} {SCHEMA_V9}
                INSERT INTO meta VALUES ('schema_version','9');
                INSERT INTO pending_backup_purge VALUES ('a|INBOX',7);")).unwrap();
        }
        {
            let c = open(&dir).unwrap();
            let columns: Vec<String> = c.prepare("PRAGMA table_info(pending_backup_purge)").unwrap()
                .query_map([], |r| r.get(1)).unwrap().map(Result::unwrap).collect();
            assert!(columns.iter().any(|name| name == "proof_json"), "existing queue must gain nullable proof storage");
            let row: (i64,Option<String>) = c.query_row("SELECT uid,proof_json FROM pending_backup_purge", [], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert_eq!(row,(7,None));
            c.execute("INSERT INTO pending_backup_purge VALUES ('a|INBOX',8,'opaque future')", []).unwrap();
        }
        let reopened = open(&dir).unwrap();
        let raw: String = reopened.query_row("SELECT proof_json FROM pending_backup_purge WHERE uid=8", [], |r| r.get(0)).unwrap();
        assert_eq!(raw,"opaque future");
    }

    /// v12 gives `pending_ops` the delete queue's retry record. A journal row
    /// written before it (work the user already confirmed) survives the step
    /// and reads as never tried.
    #[test]
    fn a_v11_store_gains_the_retry_record_and_keeps_its_journal() {
        let dir = scratch("v11");
        {
            let c = Connection::open(db_path(&dir)).unwrap();
            c.execute_batch(&format!("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
                {SCHEMA_V1} {SCHEMA_V2} {SCHEMA_V3} {SCHEMA_V4} {SCHEMA_V5}
                {SCHEMA_V6} {SCHEMA_V7} {SCHEMA_V8} {SCHEMA_V9} {SCHEMA_V10} {SCHEMA_V11}
                INSERT INTO meta VALUES ('schema_version','11');
                INSERT INTO pending_ops(op, account_id, mailbox, uids_json, arg_json, at) VALUES ('delete','a','INBOX','[4,9]','{{}}',5);")).unwrap();
        }
        {
            let c = open(&dir).unwrap();
            assert_eq!(meta_get(&c, "schema_version"), Some(SCHEMA_VERSION.to_string()));
            let row: (String, String, i64, String) = c
                .query_row("SELECT op, uids_json, attempts, failures_json FROM pending_ops", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap();
            assert_eq!(row, ("delete".to_string(), "[4,9]".to_string(), 0, "{}".to_string()));
        }
        // A second open runs no step again.
        let again = open(&dir).unwrap();
        let n: i64 = again.query_row("SELECT COUNT(*) FROM pending_ops", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        // A store that says 11 but already has the columns opens too.
        again.execute_batch("UPDATE meta SET value='11' WHERE key='schema_version';").unwrap();
        drop(again);
        let rewound = open(&dir).unwrap();
        assert_eq!(meta_get(&rewound, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_creates_the_schema_and_is_idempotent() {
        let dir = scratch("create");
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        drop(conn);
        let again = open(&dir).unwrap();
        assert_eq!(meta_get(&again, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Everything the metadata layer (tags, custom fields, saved views) owns
    /// lives here rather than in the rebuildable search index, so a v1 store
    /// has to gain the tables without losing a row it already held.
    #[test]
    fn a_v1_store_gains_the_metadata_tables_and_keeps_its_rows() {
        let dir = scratch("v1");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '1');
                 INSERT INTO classifications(account_id, email_key, entry_json) VALUES ('a', 'k', '{{}}');"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM classifications", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1);
        for table in [
            "tags",
            "tag_assignments",
            "fields",
            "field_values",
            "views",
            "scheduled_sends",
            "auto_tag_rules",
            "auto_tag_backfills",
            "auto_tag_decisions",
            "snoozes",
        ] {
            let found: i64 = conn
                .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |r| r.get(0))
                .unwrap();
            assert_eq!(found, 1, "{table} is missing after the migration");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v3 adds `scheduled_sends` on top of a v2 store (tags/views/fields, in
    /// main as of `9b91202f`) without losing what v2 already held — same
    /// shape as the v1-gains-v2 test above.
    #[test]
    fn a_v2_store_gains_scheduled_sends_and_keeps_its_rows() {
        let dir = scratch("v2");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '2');
                 INSERT INTO tags(id, name, color, position, created_at) VALUES ('t1', 'Receipts', '', 0, 0);"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM tags", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v2 row must survive the v3+v4 migration");
        let found: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='scheduled_sends'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(found, 1, "scheduled_sends is missing after the migration");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v4 adds Auto Tags on top of a v3 store (`scheduled_sends`, in main as
    /// of `1cd8f0dc`) without losing what v3 already held — same shape as the
    /// v1-gains-v2 and v2-gains-v3 tests above.
    #[test]
    fn a_v3_store_gains_auto_tags_and_keeps_its_rows() {
        let dir = scratch("v3");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '3');
                 INSERT INTO scheduled_sends(id, account_id, mailbox, uid, envelope, local_time, tz, fire_at, status, created_at, updated_at)
                 VALUES ('s1', 'acct', 'Scheduled', 1, '{{}}', '2026-09-22T09:00', 'UTC', 0, 'queued', 0, 0);"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM scheduled_sends", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v3 row must survive the v4 migration");
        for table in ["auto_tag_rules", "auto_tag_backfills", "auto_tag_decisions"] {
            let found: i64 = conn
                .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |r| r.get(0))
                .unwrap();
            assert_eq!(found, 1, "{table} is missing after the migration");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v5 adds Snooze's queue on top of a v4 store (Auto Tags) without losing
    /// what v4 already held — same shape as the tests above.
    #[test]
    fn a_v4_store_gains_snoozes_and_keeps_its_rows() {
        let dir = scratch("v4");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 {SCHEMA_V4}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '4');
                 INSERT INTO auto_tag_rules(id, name, instruction, constraints, tag_id, inbox_action, min_confidence, created_at, updated_at)
                 VALUES ('r1', 'Receipts', 'receipts', '{{}}', 't1', 'none', 0.5, 0, 0);"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM auto_tag_rules", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v4 row must survive the v5 migration");
        let found: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='snoozes'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(found, 1, "snoozes is missing after the migration");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v6 adds unsubscribe history and the BIMI cache on top of a v5 store
    /// (Snooze) without losing what v5 already held, and a second open of
    /// the migrated file changes nothing.
    #[test]
    fn a_v5_store_gains_unsubscribes_and_bimi_cache_and_keeps_its_rows() {
        let dir = scratch("v5");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 {SCHEMA_V4}
                 {SCHEMA_V5}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '5');
                 INSERT INTO snoozes(id, account_id, from_mailbox, snoozed_mailbox, message_id, wake_at, created_at, state)
                 VALUES ('z1', 'acct', 'INBOX', 'Snoozed', '<m@x>', 0, 0, 'snoozed');"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM snoozes", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v5 row must survive the v6 migration");
        conn.execute("INSERT INTO unsubscribes(address, account_id, unsubscribed_at, method, status) VALUES ('a@x', 'acct', 1, 'one-click', 'ok')", []).unwrap();
        drop(conn);
        let again = open(&dir).unwrap();
        assert_eq!(meta_get(&again, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        for table in ["unsubscribes", "bimi_cache"] {
            let found: i64 = again
                .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |r| r.get(0))
                .unwrap();
            assert_eq!(found, 1, "{table} is missing after the migration");
        }
        let rows: i64 = again.query_row("SELECT COUNT(*) FROM unsubscribes", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "reopening a v6 store must not rerun the step");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v8 adds Network Activity's kept events on top of a v7 store without
    /// losing what v7 already held.
    #[test]
    fn a_v7_store_gains_net_events_and_keeps_its_rows() {
        let dir = scratch("v7");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 {SCHEMA_V4}
                 {SCHEMA_V5}
                 {SCHEMA_V6}
                 {SCHEMA_V7}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '7');
                 INSERT INTO deleted_messages(id, account_id, mailbox, uid, flags, row_json, deleted_at) VALUES ('d1', 'a', 'INBOX', 1, '[]', '{{}}', 1);"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM deleted_messages", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v7 row must survive the v8 migration");
        let found: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='net_events'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(found, 1, "net_events is missing after the migration");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v9 adds follow-up reminders on top of a v8 store without losing what
    /// v8 held, and a second open changes nothing.
    #[test]
    fn a_v8_store_gains_follow_ups_and_keeps_its_rows() {
        let dir = scratch("v8");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 {SCHEMA_V4}
                 {SCHEMA_V5}
                 {SCHEMA_V6}
                 {SCHEMA_V7}
                 {SCHEMA_V8}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '8');
                 INSERT INTO net_events(at_ms, direction, process, protocol, host, port, purpose, bytes_up, bytes_down, duration_ms, result)
                   VALUES (1, 'out', 'daemon', 'imap', 'h', 993, 'sync', 0, 0, 0, 'ok');"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM net_events", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v8 row must survive the v9 migration");
        conn.execute(
            "INSERT INTO follow_ups(id, account_id, message_id, sent_at, remind_at, created_at, state) VALUES ('f1', 'a', '<m@x>', 1, 2, 3, 'waiting')",
            [],
        )
        .unwrap();
        drop(conn);
        let again = open(&dir).unwrap();
        let rows: i64 = again.query_row("SELECT COUNT(*) FROM follow_ups", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "reopening a v9 store must not rerun the step");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v7 adds the deleted-mail bin on top of a v6 store without losing what
    /// v6 held, and a second open changes nothing.
    #[test]
    fn a_v6_store_gains_the_deleted_bin_and_keeps_its_rows() {
        let dir = scratch("v6");
        {
            let conn = Connection::open(db_path(&dir)).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 {SCHEMA_V1}
                 {SCHEMA_V2}
                 {SCHEMA_V3}
                 {SCHEMA_V4}
                 {SCHEMA_V5}
                 {SCHEMA_V6}
                 INSERT INTO meta(key, value) VALUES ('schema_version', '6');
                 INSERT INTO bimi_cache(domain, svg, expires_at) VALUES ('x.com', NULL, 1);"
            ))
            .unwrap();
        }
        let conn = open(&dir).unwrap();
        assert_eq!(meta_get(&conn, "schema_version"), Some(SCHEMA_VERSION.to_string()));
        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM bimi_cache", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the v6 row must survive the v7 migration");
        conn.execute(
            "INSERT INTO deleted_messages(id, account_id, mailbox, uid, flags, row_json, deleted_at) VALUES ('d1', 'a', 'INBOX', 1, '[]', '{}', 1)",
            [],
        )
        .unwrap();
        drop(conn);
        let again = open(&dir).unwrap();
        let rows: i64 = again.query_row("SELECT COUNT(*) FROM deleted_messages", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "reopening a v7 store must not rerun the step");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_newer_schema_is_left_alone() {
        let dir = scratch("newer");
        {
            let conn = open(&dir).unwrap();
            meta_set(&conn, "schema_version", "99").unwrap();
        }
        assert!(matches!(open(&dir), Err(OpenError::Newer(99))));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_is_not_a_database_is_reported_never_replaced() {
        let dir = scratch("corrupt");
        std::fs::write(db_path(&dir), b"this is not a database at all, not even close").unwrap();
        assert!(matches!(open(&dir), Err(OpenError::Corrupt(_))));
        assert_eq!(
            std::fs::read(db_path(&dir)).unwrap(),
            b"this is not a database at all, not even close"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_second_directory_replaces_the_first_rather_than_holding_both_open() {
        let _guard = HANDLE_SLOT_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        // A process has one app data dir; a test binary has hundreds, and
        // keeping a connection per directory exhausts its file descriptors.
        let a = scratch("slot-a");
        let b = scratch("slot-b");
        let first = handle(&a).unwrap();
        let second = handle(&b).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(Arc::ptr_eq(&handle(&b).unwrap(), &second), "the newest dir is the cached one");
        assert!(!Arc::ptr_eq(&handle(&a).unwrap(), &first), "the old one was let go");
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[test]
    fn two_opens_of_one_dir_share_one_handle() {
        let _guard = HANDLE_SLOT_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch("handle");
        let a = handle(&dir).unwrap();
        let b = handle(&dir).unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The loser of a race between two openers has to give back the winner's
    /// connection, not keep its own. Driven through `install` rather than
    /// through real threads: `HANDLE` is one global slot, so a second test
    /// running in parallel on a different directory would evict this one
    /// mid-race and the assertion would be about the scheduler, not the code.
    #[test]
    fn the_loser_of_a_race_hands_back_the_winners_connection() {
        let _guard = HANDLE_SLOT_TESTS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = scratch("handle-race");
        let winner = Arc::new(Mutex::new(open(&dir).unwrap()));
        let loser = Arc::new(Mutex::new(open(&dir).unwrap()));
        let installed = install(dir.clone(), Arc::clone(&winner));
        assert!(Arc::ptr_eq(&installed, &winner));
        let second = install(dir.clone(), loser);
        assert!(Arc::ptr_eq(&second, &winner), "the loser kept its own connection");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_store_is_not_opened_exclusively_so_a_second_connection_can_write() {
        // The app writes the bookmark the daemon needs before the daemon is
        // up; `custody::db`'s EXCLUSIVE discipline would deadlock that.
        let dir = scratch("shared");
        let first = open(&dir).unwrap();
        let second = open(&dir).unwrap();
        meta_set(&first, "a", "1").unwrap();
        meta_set(&second, "b", "2").unwrap();
        assert_eq!(meta_get(&first, "b").as_deref(), Some("2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The app and the daemon (and two workers of the daemon) can meet at the
    /// first open. SQLite answers a switch to WAL that meets another
    /// connection with "database is locked" at once: no busy handler runs.
    #[test]
    fn first_opens_of_one_new_file_at_once_all_succeed() {
        for round in 0..100 {
            let dir = scratch("first-open");
            let together = std::sync::Barrier::new(4);
            let results: Vec<_> = std::thread::scope(|scope| {
                let openers: Vec<_> = (0..4)
                    .map(|_| scope.spawn(|| { together.wait(); open(&dir).map(|_| ()) }))
                    .collect();
                openers.into_iter().map(|opener| opener.join().unwrap()).collect()
            });
            assert!(results.iter().all(Result::is_ok), "round {round}: {results:?}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
