//! The custody store's file. Same open discipline as the search index
//! (`crate::search_index::db`): busy_timeout 0, EXCLUSIVE before WAL (no -shm,
//! so a vault on a network volume works), synchronous NORMAL. Differences, on
//! purpose: no `quick_check` (nothing here would act on its answer, and a
//! corrupt page surfaces as `Corrupt` on the first read), and no delete on
//! any error, ever.

use rusqlite::{Connection, ErrorCode};
use std::path::{Path, PathBuf};

pub const DB_DIR: &str = "custody";
pub const DB_FILE: &str = "custody.db";
pub const SCHEMA_VERSION: i64 = 5;

const SCHEMA_V1: &str = "
CREATE TABLE vault_entries (
  account_id   TEXT NOT NULL,
  mailbox_path TEXT NOT NULL,
  uid          INTEGER NOT NULL,
  entry_json   TEXT NOT NULL,
  PRIMARY KEY (account_id, mailbox_path, uid)
);
";

const SCHEMA_V2: &str = "
CREATE TABLE header_cache (
  account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, uid INTEGER NOT NULL,
  sort_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, header_json TEXT NOT NULL,
  PRIMARY KEY (account_id, mailbox_path, uid)
);
CREATE INDEX header_cache_order ON header_cache(account_id, mailbox_path, sort_ms DESC, uid DESC);
CREATE TABLE header_cache_meta (
  account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, meta_json TEXT NOT NULL,
  PRIMARY KEY (account_id, mailbox_path)
);
CREATE TABLE mailbox_cache (
  account_id TEXT PRIMARY KEY, cache_json TEXT NOT NULL
);
";

const SCHEMA_V3: &str = "
CREATE TABLE contacts (
  account_id   TEXT NOT NULL,
  address      TEXT NOT NULL,
  name         TEXT NOT NULL,
  count        INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  folders_json TEXT NOT NULL,
  PRIMARY KEY (account_id, address)
);
";

/// People: user and imported contacts (NON-derived, never wiped), their links,
/// the undo journal, and `message_addr` (DERIVED from `header_cache`, kept in
/// step by the `custody::cache` write functions and backfilled by the daemon).
const SCHEMA_V4: &str = "
CREATE TABLE IF NOT EXISTS person (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    vip INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    blocked INTEGER NOT NULL DEFAULT 0,
    search_text TEXT NOT NULL DEFAULT '',
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    deleted_ms INTEGER
);
CREATE TABLE IF NOT EXISTS source_record (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL,
    remote_id TEXT NOT NULL DEFAULT '',
    etag TEXT NOT NULL DEFAULT '',
    raw TEXT NOT NULL DEFAULT '',
    tombstone INTEGER NOT NULL DEFAULT 0,
    fetched_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS person_link (
    record_id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS person_link_person ON person_link(person_id);
CREATE TABLE IF NOT EXISTS record_address (
    record_id TEXT NOT NULL,
    address TEXT NOT NULL,
    PRIMARY KEY (record_id, address)
);
CREATE INDEX IF NOT EXISTS record_address_addr ON record_address(address);
CREATE TABLE IF NOT EXISTS person_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    op TEXT NOT NULL,
    summary TEXT NOT NULL,
    inverse TEXT NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0,
    grp TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS review_dismissed (
    address TEXT PRIMARY KEY,
    ts_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_addr (
    account_id TEXT NOT NULL,
    mailbox_path TEXT NOT NULL,
    uid INTEGER NOT NULL,
    address TEXT NOT NULL,
    role TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    sort_ms INTEGER NOT NULL,
    counted INTEGER NOT NULL DEFAULT 1,
    msg_key TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, mailbox_path, uid, role, address)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS message_addr_addr ON message_addr(address, sort_ms DESC);
";

/// Row identity (v5): no row is rewritten here. The step only records where
/// the daemon's `row_identity_job` starts walking `header_cache` and
/// `vault_entries` to add `accountId`, `mailbox`, `uid` and `messageId` to
/// each stored row, one short unit at a time, after the socket is up.
pub const ROW_IDENTITY_CURSOR_HEADER_CACHE: &str = "row_identity_cursor.header_cache";
pub const ROW_IDENTITY_CURSOR_VAULT_ENTRIES: &str = "row_identity_cursor.vault_entries";

/// Looks a cached header up by its own Message-ID, and by the message it
/// answers (`cache::conversations`). Indexes only, made outside
/// `schema_version` on purpose: an older app reads and writes the file with
/// them, and a new version number would lock it out of its own store.
fn thread_indexes() -> String {
    use super::cache::{MESSAGE_ID_SQL, REPLY_TO_SQL};
    format!(
        "CREATE INDEX IF NOT EXISTS header_cache_message_id ON header_cache(account_id, {MESSAGE_ID_SQL});
         CREATE INDEX IF NOT EXISTS header_cache_reply_to ON header_cache(account_id, {REPLY_TO_SQL});"
    )
}

#[derive(Debug, PartialEq, Eq)]
pub enum OpenError {
    /// Not a database this build can read. The file is left as it is: its
    /// rows are custody the user cannot get back.
    Corrupt(String),
    /// Written by a newer app. Left as it is for that app.
    Newer(i64),
    /// Locked by another process, permission, read-only volume, ...
    Io(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::Corrupt(e) => write!(f, "custody store unreadable: {e}"),
            OpenError::Newer(v) => write!(f, "custody store schema {v} is newer than this app ({SCHEMA_VERSION})"),
            OpenError::Io(e) => write!(f, "{e}"),
        }
    }
}

pub fn db_path(vault_root: &Path) -> PathBuf {
    vault_root.join(DB_DIR).join(DB_FILE)
}

fn sql(e: rusqlite::Error) -> OpenError {
    match e.sqlite_error_code() {
        Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt) => OpenError::Corrupt(e.to_string()),
        _ => OpenError::Io(e.to_string()),
    }
}

/// Open, creating the file and its schema when there is none. Never deletes,
/// truncates or rewrites a file it cannot read.
pub fn open(vault_root: &Path) -> Result<Connection, OpenError> {
    let dir = vault_root.join(DB_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| OpenError::Io(format!("create {}: {e}", dir.display())))?;
    let conn = Connection::open(dir.join(DB_FILE)).map_err(sql)?;
    // One Mutex-guarded connection per process: SQLITE_BUSY can only be another
    // process, and waiting rusqlite's default 5 s buys nothing.
    conn.busy_timeout(std::time::Duration::ZERO).map_err(sql)?;
    conn.execute_batch("PRAGMA locking_mode=EXCLUSIVE;").map_err(sql)?;
    let mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0)).map_err(sql)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(OpenError::Io(format!("journal_mode stayed {mode}")));
    }
    conn.execute_batch("PRAGMA synchronous=NORMAL;").map_err(sql)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Schema changes go through `meta.schema_version` with ordered steps here;
/// each new step gets a test from the previous version's DDL.
fn migrate(conn: &Connection) -> Result<(), OpenError> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);").map_err(sql)?;
    let version = meta_get(conn, "schema_version").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
    if version > SCHEMA_VERSION {
        return Err(OpenError::Newer(version));
    }
    if version < 1 {
        conn.execute_batch(&format!(
            "BEGIN; {SCHEMA_V1} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '1'); COMMIT;"
        ))
        .map_err(sql)?;
    }
    if version < 2 {
        conn.execute_batch(&format!(
            "BEGIN; {SCHEMA_V2} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '2'); COMMIT;"
        )).map_err(sql)?;
    }
    if version < 3 {
        conn.execute_batch(&format!(
            "BEGIN; {SCHEMA_V3} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3'); COMMIT;"
        )).map_err(sql)?;
    }
    if version < 4 {
        conn.execute_batch(&format!(
            "BEGIN; {SCHEMA_V4} INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '4'); COMMIT;"
        ))
        .map_err(sql)?;
    }
    if version < 5 {
        conn.execute_batch(&format!(
            "BEGIN; INSERT OR IGNORE INTO meta(key, value) VALUES ('{ROW_IDENTITY_CURSOR_HEADER_CACHE}', '0'); \
             INSERT OR IGNORE INTO meta(key, value) VALUES ('{ROW_IDENTITY_CURSOR_VAULT_ENTRIES}', '0'); \
             INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '5'); COMMIT;"
        ))
        .map_err(sql)?;
    }
    conn.execute_batch(&thread_indexes()).map_err(sql)?;
    Ok(())
}

pub use crate::sqlite_meta::{meta_get, meta_set};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_creates_schema_with_exclusive_wal_and_no_shm() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = open(tmp.path()).unwrap();
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let locking: String = conn.query_row("PRAGMA locking_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(locking.to_lowercase(), "exclusive");
        for table in ["meta", "vault_entries", "header_cache", "header_cache_meta", "mailbox_cache", "contacts", "person", "source_record", "person_link", "record_address", "person_journal", "review_dismissed", "message_addr"] {
            let n: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = ?1", [table], |r| r.get(0)).unwrap();
            assert_eq!(n, 1, "{table}");
        }
        assert_eq!(meta_get(&conn, "schema_version").as_deref(), Some(SCHEMA_VERSION.to_string().as_str()));
        assert_eq!(db_path(tmp.path()), tmp.path().join("custody/custody.db"));
        assert!(db_path(tmp.path()).exists());
        assert!(!tmp.path().join("custody/custody.db-shm").exists(), "exclusive mode must not create a shared-memory file");
    }

    #[test]
    fn reopen_keeps_rows() {
        let tmp = tempfile::tempdir().unwrap();
        {
            let conn = open(tmp.path()).unwrap();
            conn.execute("INSERT INTO vault_entries VALUES ('a', 'INBOX', 7, '{\"uid\":7}')", []).unwrap();
        }
        let conn = open(tmp.path()).unwrap();
        let json: String = conn.query_row("SELECT entry_json FROM vault_entries WHERE uid = 7", [], |r| r.get(0)).unwrap();
        assert_eq!(json, "{\"uid\":7}");
    }

    #[test]
    fn dropping_the_connection_leaves_no_wal_file_behind() {
        // A vault move copies the file after `close()`: the rows must be in the
        // main file by then, not in a -wal the copy could pair wrongly.
        let tmp = tempfile::tempdir().unwrap();
        {
            let conn = open(tmp.path()).unwrap();
            conn.execute("INSERT INTO vault_entries VALUES ('a', 'INBOX', 7, '{\"uid\":7}')", []).unwrap();
        }
        assert!(!tmp.path().join("custody/custody.db-wal").exists());
        let raw = rusqlite::Connection::open(db_path(tmp.path())).unwrap();
        let n: i64 = raw.query_row("SELECT count(*) FROM vault_entries", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn garbage_file_is_reported_corrupt_and_left_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(DB_DIR)).unwrap();
        let garbage = b"this is not a database, and nothing here may delete it";
        std::fs::write(db_path(tmp.path()), garbage).unwrap();
        match open(tmp.path()) {
            Err(OpenError::Corrupt(_)) => {}
            other => panic!("expected Corrupt, got {:?}", other.map(|_| ())),
        }
        assert_eq!(std::fs::read(db_path(tmp.path())).unwrap(), garbage, "the file was rewritten or replaced");
        // And again: a second open reports the same and still touches nothing.
        assert!(matches!(open(tmp.path()), Err(OpenError::Corrupt(_))));
        assert_eq!(std::fs::read(db_path(tmp.path())).unwrap(), garbage);
    }

    #[test]
    fn newer_schema_is_refused_and_never_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        {
            let conn = open(tmp.path()).unwrap();
            meta_set(&conn, "schema_version", "99").unwrap();
            conn.execute("INSERT INTO vault_entries VALUES ('a', 'INBOX', 7, '{\"uid\":7,\"future\":true}')", []).unwrap();
        }
        assert_eq!(open(tmp.path()).map(|_| ()), Err(OpenError::Newer(99)));
        let raw = rusqlite::Connection::open(db_path(tmp.path())).unwrap();
        let json: String = raw.query_row("SELECT entry_json FROM vault_entries WHERE uid = 7", [], |r| r.get(0)).unwrap();
        assert_eq!(json, "{\"uid\":7,\"future\":true}");
    }

    #[test]
    fn busy_file_fails_fast_and_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let holder = open(tmp.path()).unwrap();
        meta_set(&holder, "probe", "held").unwrap();
        let t = std::time::Instant::now();
        match open(tmp.path()) {
            Err(OpenError::Io(_)) => {}
            other => panic!("expected Io while another connection holds the lock, got {:?}", other.map(|_| ())),
        }
        assert!(t.elapsed() < std::time::Duration::from_secs(1), "a held lock must fail fast, took {:?}", t.elapsed());
        assert_eq!(meta_get(&holder, "probe").as_deref(), Some("held"));
    }

    #[test]
    fn v4_adds_the_people_tables_and_message_addr() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = open(tmp.path()).unwrap();
        for t in ["person", "source_record", "person_link", "record_address", "person_journal", "review_dismissed", "message_addr"] {
            let n: i64 = conn
                .query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?1", [t], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 1, "table {t} missing");
        }
        assert_eq!(meta_get(&conn, "schema_version").as_deref(), Some(SCHEMA_VERSION.to_string().as_str()));
    }

    #[test]
    fn a_v3_vault_upgrades_to_v4_and_keeps_its_contacts() {
        let tmp = tempfile::tempdir().unwrap();
        {
            let conn = open(tmp.path()).unwrap();
            for t in ["person", "source_record", "person_link", "record_address", "person_journal", "review_dismissed", "message_addr"] {
                conn.execute_batch(&format!("DROP TABLE {t};")).unwrap();
            }
            conn.execute(
                "INSERT INTO contacts(account_id,address,name,count,last_seen,folders_json) VALUES ('a','x@y.z','X',3,1,'[]')",
                [],
            )
            .unwrap();
            meta_set(&conn, "schema_version", "3").unwrap();
        }
        let conn = open(tmp.path()).unwrap();
        let kept: i64 = conn.query_row("SELECT count FROM contacts WHERE address='x@y.z'", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 3);
        let n: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name='message_addr'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    /// Built from the v4 DDL: the step adds the row-identity cursors and
    /// rewrites no row (the daemon's job does that, a unit at a time).
    #[test]
    fn a_v4_vault_upgrades_to_v5_with_row_identity_cursors_and_untouched_rows() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(DB_DIR)).unwrap();
        {
            let raw = rusqlite::Connection::open(db_path(tmp.path())).unwrap();
            raw.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); {SCHEMA_V1} {SCHEMA_V2} {SCHEMA_V3} {SCHEMA_V4}
                 INSERT INTO meta VALUES ('schema_version', '4');
                 INSERT INTO header_cache VALUES ('a', 'INBOX', 7, 1, 1, '{{\"uid\":7,\"message_id\":\"<m@m>\"}}');
                 INSERT INTO vault_entries VALUES ('a', 'INBOX', 7, '{{\"uid\":7}}');"
            ))
            .unwrap();
        }
        let conn = open(tmp.path()).unwrap();
        assert_eq!(meta_get(&conn, "schema_version").as_deref(), Some("5"));
        assert_eq!(meta_get(&conn, ROW_IDENTITY_CURSOR_HEADER_CACHE).as_deref(), Some("0"));
        assert_eq!(meta_get(&conn, ROW_IDENTITY_CURSOR_VAULT_ENTRIES).as_deref(), Some("0"));
        let header: String = conn.query_row("SELECT header_json FROM header_cache", [], |r| r.get(0)).unwrap();
        assert_eq!(header, "{\"uid\":7,\"message_id\":\"<m@m>\"}", "the step rewrites no row");
        let entry: String = conn.query_row("SELECT entry_json FROM vault_entries", [], |r| r.get(0)).unwrap();
        assert_eq!(entry, "{\"uid\":7}");
    }
}
