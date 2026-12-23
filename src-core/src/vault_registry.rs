//! What the vault holds, answered from a database instead of the disk
//! (architecture.md "Reads come from the database").
//!
//! `<app_dir>/vault_registry.db` records, per `(account_id, vault_dir, uid)`,
//! the file name, its size and mtime, its flag letters, and the parsed light
//! row. It is derived and droppable: any open error, a schema bump or a
//! different vault root deletes it and starts empty, and it is never in
//! custody.
//!
//! A row is a listed `message_store::Entry`: a Maildir file (its flags in its
//! name) or a JMAP record (`<uid>.json`, a name with no flags). Flags are read
//! off `message_store::flags_name(filename, flags)`, so the `flags` column
//! answers for a record and a Maildir name answers for itself.
//!
//! - A mailbox is listed at most once per daemon session ("verified", held in
//!   memory, never persisted) and again only after `invalidate` or a stored
//!   name that no longer opens. A verified miss is authoritative.
//! - Writers update the rows themselves right after their fs op (`upsert`,
//!   `rename`, `remove`); structural changes `invalidate`.
//! - Verify never parses. A new or changed file gets `light_row = NULL`, and
//!   `light_rows` parses it on first read, once.
//! - Keyed by `vault_dir_name(mailbox)`, not the raw mailbox, because that is
//!   the directory on disk: `A/B` and `A_B` are one folder and one row set.
//!
//! Race fences, since no lock is held across a listing: every row write
//! stamps a fresh `seq`, and applying a listing leaves any row stamped after
//! the listing began alone. `remove` leaves a tombstone (`filename = NULL`) so
//! there is a `seq` to fence even for a uid the registry never held. Every
//! invalidate bumps that mailbox's generation (`invalidate_all` a global
//! one); a listing that raced one is applied but does not mark the mailbox
//! verified.
//!
//! Lock order: per-mailbox lock, then the vault gate (repair only), then
//! custody, then the registry connection. The connection is never held across
//! a listing or a parse.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use tracing::warn;

use crate::disk_listing::{read_mailbox, DiskFile};
use crate::vault_dir::vault_dir_name;
use crate::vault_eml::{light_row_json, parse_flags_from_filename};

pub const DB_FILE: &str = "vault_registry.db";
/// "2": rows may name a JMAP record (`<uid>.json`) and carry `flags`.
const SCHEMA_VERSION: &str = "2";

/// No migrations: a different version drops the file.
const SCHEMA: &str = "
CREATE TABLE files (
  account_id TEXT NOT NULL,
  vault_dir  TEXT NOT NULL,
  uid        INTEGER NOT NULL,
  filename   TEXT,
  size       INTEGER NOT NULL,
  mtime_ns   INTEGER NOT NULL,
  seq        INTEGER NOT NULL,
  light_row  TEXT,
  flags      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (account_id, vault_dir, uid)
) WITHOUT ROWID;
";

/// Meta key: the one-time drop of parses whose snippet is HTML source ran.
const HTML_SNIPPETS_REPARSED: &str = "html_snippets_reparsed";

/// Meta key: the one-time drop of parses whose snippet is empty (an HTML-only
/// body, read before `preview_snippet` fell back to the HTML part) ran.
const EMPTY_SNIPPETS_REPARSED: &str = "empty_snippets_reparsed";

/// Stored in `light_row` for a file that does not parse as mail, so it is
/// parsed once like any other and then skipped by `light_rows`.
const UNPARSEABLE: &str = "";

/// Rows per hold of the connection when a listing is applied.
const APPLY_CHUNK: usize = 2000;

/// What changed, for the daemon's search-index nudge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Mailbox { account: String, vault_dir: String },
    All,
}

type Key = (String, String);

/// One listing of a mailbox's `cur`, with the `seq` and generations read before
/// `read_dir` started.
pub(crate) struct Listing {
    files: HashMap<u32, DiskFile>,
    unstatted: HashSet<u32>,
    s0: i64,
    e0: (u64, u64, u64),
}
/// Read-only native writer fence for an off-lock candidate inventory. A
/// missing row and a tombstone are distinct; no listing or verification runs.
#[derive(Debug,Clone,PartialEq,Eq)]
pub struct TargetFence {
    root:PathBuf,
    key:Key,
    uid:u32,
    row:Option<(i64,Option<String>)>,
    epoch:(u64,u64,u64),
}

/// The verified mailboxes and the generations that fence them, under one
/// mutex so an invalidate can never land between a verify's check and its
/// insert. Per mailbox, so a flag change elsewhere never fails this verify.
#[derive(Default)]
struct Verified {
    set: HashSet<Key>,
    all: u64,
    gens: HashMap<Key, u64>,
    /// Bumped by `forget_account`, never cleared: a listing of the account
    /// begun before it writes nothing after it and never verifies.
    forgotten: HashMap<String, u64>,
}

impl Verified {
    fn epoch(&self, key: &Key) -> (u64, u64, u64) {
        (self.all, self.gens.get(key).copied().unwrap_or(0), self.forgotten.get(&key.0).copied().unwrap_or(0))
    }
}

pub struct VaultRegistry {
    conn: Mutex<Option<Connection>>,
    verified: Mutex<Verified>,
    mailbox_locks: Mutex<HashMap<Key, Arc<Mutex<()>>>>,
    seq: AtomicI64,
    on_change: OnceLock<Box<dyn Fn(Scope) + Send + Sync>>,
    listings: AtomicUsize,
    parses: AtomicUsize,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn key(account: &str, mailbox: &str) -> Key {
    (account.to_string(), vault_dir_name(mailbox))
}

/// The mailbox directory of a row's `vault_dir`, used as is.
fn mailbox_dir(root: &Path, account: &str, vault_dir: &str) -> PathBuf {
    crate::message_store::mailbox_dir_at(&root.join("Maildir"), account, vault_dir)
}

/// Whether a row's flags name (`message_store::flags_name`) carries `A`.
fn is_archived(flags_name: &str) -> bool {
    parse_flags_from_filename(flags_name).iter().any(|f| f == "archived")
}

fn open_at(path: &Path, root: &str) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    let mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(rusqlite::Error::InvalidQuery);
    }
    conn.execute_batch("PRAGMA synchronous=NORMAL;")?;
    init(&conn, root)?;
    Ok(conn)
}

/// A fresh database gets the schema; an existing one must carry this version
/// and this root, or it is an error (and the caller drops the file).
fn init(conn: &Connection, root: &str) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
    let get = |k: &str| conn.query_row("SELECT value FROM meta WHERE key = ?1", [k], |r| r.get::<_, String>(0)).optional();
    match get("schema_version")? {
        None => conn.execute_batch(&format!(
            "BEGIN; {SCHEMA} INSERT INTO meta(key, value) VALUES ('schema_version', '{SCHEMA_VERSION}'); COMMIT;"
        ))?,
        Some(v) if v == SCHEMA_VERSION => {}
        Some(_) => return Err(rusqlite::Error::InvalidQuery),
    }
    match get("root")? {
        None => {
            conn.execute("INSERT INTO meta(key, value) VALUES ('root', ?1)", [root])?;
        }
        Some(r) if r == root => {}
        Some(_) => return Err(rusqlite::Error::InvalidQuery),
    }
    // Once: parses stored before a text part holding HTML source was read as
    // text carry `<html> <head> …` as their snippet. Dropped, so each is parsed
    // again on its next read (like `reparse_all`, for these rows only).
    if get(HTML_SNIPPETS_REPARSED)?.is_none() {
        conn.execute_batch(&format!(
            "BEGIN; UPDATE files SET light_row = NULL WHERE light_row LIKE '%\"snippet\":\"<%'; \
             INSERT INTO meta(key, value) VALUES ('{HTML_SNIPPETS_REPARSED}', '1'); COMMIT;"
        ))?;
    }
    if get(EMPTY_SNIPPETS_REPARSED)?.is_none() {
        conn.execute_batch(&format!(
            "BEGIN; UPDATE files SET light_row = NULL WHERE light_row LIKE '%\"snippet\":\"\"%'; \
             INSERT INTO meta(key, value) VALUES ('{EMPTY_SNIPPETS_REPARSED}', '1'); COMMIT;"
        ))?;
    }
    conn.query_row("SELECT account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row, flags FROM files LIMIT 0", [], |_| Ok(()))
        .optional()?;
    Ok(())
}

impl VaultRegistry {
    /// Opens `<app_dir>/vault_registry.db` for the vault at `root`. Never
    /// fails: a file that cannot be used is deleted and recreated, and if that
    /// fails too the registry runs in memory for this session.
    pub fn open(app_dir: &Path, root: &Path) -> VaultRegistry {
        let path = app_dir.join(DB_FILE);
        let root = root.to_string_lossy();
        let conn = open_at(&path, &root)
            .or_else(|e| {
                warn!("vault_registry: {} unusable ({e}); recreating", path.display());
                for suffix in ["", "-wal", "-shm"] {
                    let _ = std::fs::remove_file(app_dir.join(format!("{DB_FILE}{suffix}")));
                }
                open_at(&path, &root)
            })
            .or_else(|e| {
                warn!("vault_registry: recreate failed ({e}); keeping it in memory");
                let conn = Connection::open_in_memory()?;
                init(&conn, &root)?;
                Ok::<_, rusqlite::Error>(conn)
            })
            .map_err(|e| warn!("vault_registry: no registry this session: {e}"))
            .ok();
        // A new session continues the stored seqs: restarting at 0 would make
        // every surviving row look newer than the first listing, never applied.
        let seq = conn
            .as_ref()
            .and_then(|c| c.query_row("SELECT COALESCE(MAX(seq), 0) FROM files", [], |r| r.get(0)).ok())
            .unwrap_or(0);
        VaultRegistry {
            conn: Mutex::new(conn),
            verified: Mutex::new(Verified::default()),
            mailbox_locks: Mutex::new(HashMap::new()),
            seq: AtomicI64::new(seq),
            on_change: OnceLock::new(),
            listings: AtomicUsize::new(0),
            parses: AtomicUsize::new(0),
        }
    }

    /// Called after every write and invalidate, with no registry lock held
    /// but possibly under the caller's: a writer or a generation repair runs
    /// inside `serialized`, so the per-mailbox lock can be held. The callback
    /// must therefore never read the registry synchronously (a verify would
    /// wait on that lock); the daemon's index nudge and sweep are channel
    /// sends. Set once; a second call is ignored.
    pub fn set_on_change(&self, f: Box<dyn Fn(Scope) + Send + Sync>) {
        let _ = self.on_change.set(f);
    }

    /// How many `cur` listings this registry has made (test seam).
    pub fn listing_count(&self) -> usize {
        self.listings.load(Ordering::SeqCst)
    }

    /// How many files `light_rows` has parsed (test seam).
    pub fn parse_count(&self) -> usize {
        self.parses.load(Ordering::SeqCst)
    }

    /// Runs `f` under the mailbox's lock, the one verification takes, so a
    /// generation repair never interleaves with a listing. Never call a
    /// registry read from inside `f`: the lock is not reentrant.
    pub fn serialized<T>(&self, account: &str, mailbox: &str, f: impl FnOnce() -> T) -> T {
        let lock = self.mailbox_lock(&key(account, mailbox));
        let _held = guard(&lock);
        f()
    }

    /// Verifies the mailbox (a listing under its lock) unless it is already:
    /// a writer calls it before taking the lock, so its no-clobber checks
    /// under it are row reads (`known`) instead of a directory scan each.
    /// `false` when it cannot be verified; the writer's checks then scan.
    pub fn verify(&self, root: &Path, account: &str, mailbox: &str) -> bool {
        let (account, dir) = key(account, mailbox);
        self.ensure_verified(root, &account, &dir).is_some()
    }

    /// `(saved, archived)` uids, ascending. `None` when the mailbox cannot be
    /// verified: unknown, never empty. Reads names only, never `light_row`:
    /// on a parsed folder that column is megabytes.
    pub fn uid_sets(&self, root: &Path, account: &str, mailbox: &str) -> Option<(Vec<u32>, Vec<u32>)> {
        let files = self.files(root, account, mailbox)?;
        let archived = files.iter().filter(|f| is_archived(&f.1)).map(|f| f.0).collect();
        Some((files.into_iter().map(|f| f.0).collect(), archived))
    }

    /// `(uid, flags name, size)` of every file the mailbox holds, by uid: the
    /// name its flags read off (`message_store::flags_name`, a Maildir file's
    /// own name). `None` when the mailbox cannot be verified.
    pub fn files(&self, root: &Path, account: &str, mailbox: &str) -> Option<Vec<(u32, String, u64)>> {
        let (account, dir) = key(account, mailbox);
        self.ensure_verified(root, &account, &dir)?;
        let conn_guard = guard(&self.conn);
        let conn = conn_guard.as_ref()?;
        conn.prepare_cached(
            "SELECT uid, filename, size, flags FROM files WHERE account_id = ?1 AND vault_dir = ?2 AND filename IS NOT NULL ORDER BY uid",
        )
        .and_then(|mut st| {
            st.query_map(params![account, dir], |r| {
                let name = crate::message_store::flags_name(&r.get::<_, String>(1)?, &r.get::<_, String>(3)?);
                Ok((r.get(0)?, name, u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0)))
            })?
            .collect()
        })
        .map_err(|e| warn!("vault_registry: read {account}/{dir}: {e}"))
        .ok()
    }

    /// The light rows (headers, attachment list, `snippet`, no body) for
    /// `uids` in request order, or the whole mailbox by uid. `uid`, `flags` and
    /// `isArchived` come from the current file name (a record's from the row's
    /// `flags`, `message_store::listed_flags`). Uids not held, files
    /// that are not mail, and files that will not read (EIO, EACCES: logged,
    /// and retried on the next call) are left out; `uid_sets` still counts
    /// them as held. `None` when the mailbox cannot be verified. One bad file
    /// must not turn a whole folder's rows into "unknown" on every read.
    pub fn light_rows(&self, root: &Path, account: &str, mailbox: &str, uids: Option<&[u32]>) -> Option<Vec<Value>> {
        let (account, dir) = key(account, mailbox);
        let mut retried = false;
        loop {
            self.ensure_verified(root, &account, &dir)?;
            let rows = self.live_rows(&account, &dir, uids)?;
            let mbox = mailbox_dir(root, &account, &dir);
            let mut out = Vec::with_capacity(rows.len());
            let mut parsed = Vec::new();
            let mut unreadable = false;
            for (uid, filename, seq, light_row, letters) in rows {
                let json = match light_row {
                    Some(json) => json,
                    None => {
                        // No connection lock is held here: parsing is the slow
                        // part. `read_listed` gives the readable bytes (a
                        // decrypted copy when there is one).
                        let raw = match crate::message_store::read_listed(&mbox, uid, &filename) {
                            Ok(raw) => raw,
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                                // A vanished name: the disk changed under us.
                                unreadable = true;
                                continue;
                            }
                            Err(e) => {
                                // The message is there but will not read (EIO,
                                // EACCES): the file's failure, not the folder's.
                                // Nothing is stored, so the next call tries again.
                                warn!("vault_registry: read {account}/{dir}/{filename}: {e}");
                                continue;
                            }
                        };
                        self.parses.fetch_add(1, Ordering::SeqCst);
                        let json = light_row_json(&raw, uid).unwrap_or_else(|| UNPARSEABLE.to_string());
                        parsed.push((uid, seq, json.clone()));
                        json
                    }
                };
                let Ok(mut row) = serde_json::from_str::<Value>(&json) else { continue };
                let Some(obj) = row.as_object_mut() else { continue };
                let flags = crate::message_store::listed_flags(&filename, &letters);
                obj.insert("uid".into(), uid.into());
                obj.insert("isArchived".into(), flags.iter().any(|f| f == "archived").into());
                obj.insert("flags".into(), serde_json::json!(flags));
                out.push(row);
            }
            self.store_parsed(&account, &dir, &parsed);
            if unreadable && !retried {
                // A stored name that no longer opens: the disk changed under
                // us. Relist once and answer from that.
                retried = true;
                self.invalidate_dir(&account, &dir);
                continue;
            }
            return Some(out);
        }
    }

    /// The file holding `uid`: `Some(Some(path))`, `Some(None)` when the
    /// verified mailbox does not hold it, `None` when the mailbox cannot be
    /// verified or read (unknown, never absent). See `with_resolved` for reads
    /// that recover.
    pub fn resolve(&self, root: &Path, account: &str, mailbox: &str, uid: u32) -> Option<Option<PathBuf>> {
        let (account, dir) = key(account, mailbox);
        self.ensure_verified(root, &account, &dir)?;
        let row = self.live_rows(&account, &dir, Some(&[uid]))?.pop();
        Some(row.map(|r| crate::message_store::listed_path(&mailbox_dir(root, &account, &dir), &r.1)))
    }

    /// What the registry already knows about `uid`, without listing: `None`
    /// while the mailbox is not verified (or the read failed), `Some(None)`
    /// for a verified miss, `Some(Some(filename))` for a live row. Takes no
    /// mailbox lock, so a writer holding the vault gate may call it (the lock
    /// order puts the mailbox lock before the gate).
    pub fn known(&self, account: &str, mailbox: &str, uid: u32) -> Option<Option<String>> {
        let (account, dir) = key(account, mailbox);
        if !self.is_verified(&account, &dir) {
            return None;
        }
        Some(self.live_rows(&account, &dir, Some(&[uid]))?.pop().map(|r| r.1))
    }
    /// The flags of the live rows among `uids`, as the files have them now.
    /// Empty while the mailbox is not verified. No listing, no mailbox lock.
    pub fn known_flags(&self, account: &str, mailbox: &str, uids: &[u32]) -> HashMap<u32, Vec<String>> {
        let (account, dir) = key(account, mailbox);
        if !self.is_verified(&account, &dir) {
            return HashMap::new();
        }
        let rows = self.live_rows(&account, &dir, Some(uids)).unwrap_or_default();
        rows.into_iter().map(|(uid, name, _, _, letters)| (uid, crate::message_store::flags_in_name(&crate::message_store::flags_name(&name, &letters)))).collect()
    }

    /// Caller holds the existing mailbox -> vault gate unit. SQL/read errors
    /// and a different root are unknown. This is not candidate completeness;
    /// capture before an off-lock full names inventory, then compare in the
    /// target unit before reading/unlinking its exact candidate paths.
    pub fn target_fence(&self,root:&Path,account:&str,mailbox:&str,uid:u32)->Option<TargetFence> {
        let key=key(account,mailbox);
        let epoch=guard(&self.verified).epoch(&key);
        let row={
            let held=guard(&self.conn);let conn=held.as_ref()?;
            let bound:String=conn.query_row("SELECT value FROM meta WHERE key='root'",[],|r|r.get(0)).ok()?;
            if bound!=root.to_str()? {return None;}
            conn.query_row("SELECT seq,filename FROM files WHERE account_id=?1 AND vault_dir=?2 AND uid=?3",params![key.0,key.1,uid],|r|Ok((r.get(0)?,r.get(1)?))).optional().ok()?
        };
        if guard(&self.verified).epoch(&key)!=epoch {return None;}
        Some(TargetFence{root:root.into(),key,uid,row,epoch})
    }

    /// Resolve `uid` and run `f` on its path. An `f` error of kind `NotFound`
    /// means the stored name no longer opens: the mailbox is invalidated,
    /// relisted once, and `f` retried once on the fresh answer. Any other
    /// error is `f`'s own and returned as is. A uid the mailbox does not hold
    /// is `NotFound`; a mailbox that cannot be verified is another error.
    pub fn with_resolved<T>(
        &self,
        root: &Path,
        account: &str,
        mailbox: &str,
        uid: u32,
        mut f: impl FnMut(&Path) -> std::io::Result<T>,
    ) -> std::io::Result<T> {
        use std::io::{Error, ErrorKind};
        let (account_k, dir) = key(account, mailbox);
        let mut retried = false;
        loop {
            let path = match self.resolve(root, account, mailbox, uid) {
                Some(Some(path)) => path,
                // A verified miss is absent: no relisting for it.
                Some(None) => return Err(ErrorKind::NotFound.into()),
                None => return Err(Error::other("vault folder could not be listed or read")),
            };
            match f(&path) {
                Err(e) if e.kind() == ErrorKind::NotFound && !retried => {
                    retried = true;
                    self.invalidate_dir(&account_k, &dir);
                }
                other => return other,
            }
        }
    }

    /// A writer put `path` (a file in the mailbox's `cur`, or its record in
    /// `jmap`) in place for `uid`. Stats it (`message_store::entry_at`: a
    /// record's size and flags are the record's) and records it with no light
    /// row. A failed stat invalidates.
    ///
    /// The stat and the seq are taken under the connection lock. Taken before
    /// it, an upsert that queued behind a delete of the same uid would write
    /// its live row after the delete's tombstone, and `uid_sets` (which never
    /// opens a file) would call the deleted message saved all session. Under
    /// the lock it finds the file gone and invalidates instead. Callers still
    /// serialize same-mailbox writers (`serialized`) for the mirror case: a
    /// delete that unlinks first and writes its tombstone after a re-store.
    pub fn upsert(&self, account: &str, mailbox: &str, uid: u32, path: &Path) {
        let (account, dir) = key(account, mailbox);
        if path.file_name().is_none() {
            return self.invalidate_dir(&account, &dir);
        }
        self.write(&account, &dir, |conn, seq| {
            let Some(entry) = crate::message_store::entry_at(path, uid) else { return Ok(false) };
            let size = i64::try_from(entry.size).unwrap_or(i64::MAX);
            let letters = crate::message_store::flag_letters(&entry.flags);
            conn.execute(
                "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row, flags) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)
                 ON CONFLICT (account_id, vault_dir, uid) DO UPDATE SET filename = excluded.filename, size = excluded.size,
                   mtime_ns = excluded.mtime_ns, seq = excluded.seq, light_row = NULL, flags = excluded.flags",
                params![account, dir, uid, entry.name, size, entry.mtime_ns as i64, seq, letters],
            )
            .map(|_| true)
        });
    }

    /// A writer rewrote `uid`'s record `path` in place under new flags
    /// (`message_store::set_record_flags`): same message, so the light row is
    /// kept, and the name, size, mtime and flags follow the record. A uid with
    /// no live row, or a record that will not read, invalidates.
    pub fn reflag(&self, account: &str, mailbox: &str, uid: u32, path: &Path) {
        let (account, dir) = key(account, mailbox);
        self.write(&account, &dir, |conn, seq| {
            let Some(entry) = crate::message_store::entry_at(path, uid) else { return Ok(false) };
            let size = i64::try_from(entry.size).unwrap_or(i64::MAX);
            let letters = crate::message_store::flag_letters(&entry.flags);
            conn.execute(
                "UPDATE files SET filename = ?4, size = ?5, mtime_ns = ?6, flags = ?7, seq = ?8
                 WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND filename IS NOT NULL",
                params![account, dir, uid, entry.name, size, entry.mtime_ns as i64, letters, seq],
            )
            .map(|n| n == 1)
        });
    }

    /// A writer renamed `uid`'s file to `new_filename` in place (a flag
    /// change): same content, so the light row is kept. A uid with no live row
    /// invalidates, since the registry did not know the file.
    pub fn rename(&self, account: &str, mailbox: &str, uid: u32, new_filename: &str) {
        let (account, dir) = key(account, mailbox);
        self.write(&account, &dir, |conn, seq| {
            conn.execute(
                "UPDATE files SET filename = ?4, seq = ?5 WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND filename IS NOT NULL",
                params![account, dir, uid, new_filename, seq],
            )
            .map(|n| n == 1)
        });
    }

    /// A writer deleted the files for `uids`. Leaves tombstones, so a listing
    /// taken before the delete cannot bring them back.
    pub fn remove(&self, account: &str, mailbox: &str, uids: &[u32]) {
        if uids.is_empty() {
            return;
        }
        let (account, dir) = key(account, mailbox);
        self.write(&account, &dir, |conn, seq| {
            let tx = conn.transaction()?;
            {
                let mut st = tx.prepare_cached(
                    "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row) VALUES (?1, ?2, ?3, NULL, 0, 0, ?4, NULL)
                     ON CONFLICT (account_id, vault_dir, uid) DO UPDATE SET filename = NULL, light_row = NULL, seq = excluded.seq",
                )?;
                for uid in uids {
                    st.execute(params![account, dir, uid, seq])?;
                }
            }
            tx.commit().map(|_| true)
        });
    }

    /// The mailbox's directory changed in ways no single write describes: the
    /// next read lists it again. Rows stay, so unchanged files keep their parse.
    pub fn invalidate(&self, account: &str, mailbox: &str) {
        let (account, dir) = key(account, mailbox);
        self.invalidate_dir(&account, &dir);
    }

    /// Retirement removes exact-account registry rows after its tree is gone.
    /// A missing registry connection is unknown, never confirmed empty.
    pub fn forget_account(&self, account: &str) -> Result<(), String> {
        {
            let conn_guard = guard(&self.conn);
            let conn = conn_guard.as_ref().ok_or("vault registry unavailable")?;
            // Under the connection, before the delete: an apply's next chunk
            // (which checks it under the same hold) cannot write a row back.
            *guard(&self.verified).forgotten.entry(account.to_string()).or_default() += 1;
            conn.execute("DELETE FROM files WHERE account_id = ?1", [account])
                .map_err(|e| e.to_string())?;
            let remains: i64 = conn.query_row(
                "SELECT COUNT(*) FROM files WHERE account_id = ?1", [account], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            if remains != 0 { return Err("vault registry rows remain".into()); }
        }
        guard(&self.verified).set.retain(|(id, _)| id != account);
        Ok(())
    }

    /// Every mailbox is listed again on its next read (vault reopen, startup migration).
    pub fn invalidate_all(&self) {
        {
            let mut verified = guard(&self.verified);
            verified.all += 1;
            verified.set.clear();
        }
        self.changed(Scope::All);
    }

    /// Drops every stored parse, so each file is parsed again on its next
    /// read: rows an older `light_row_json` wrote lack the fields it has since
    /// gained (sender auth and list headers, which the list's BIMI logo and
    /// Unsubscribe read). The file rows, seqs and verification stay, so
    /// nothing is listed again. The search index rebuild runs it.
    pub fn reparse_all(&self) {
        let conn_guard = guard(&self.conn);
        let Some(conn) = conn_guard.as_ref() else { return };
        if let Err(e) = conn.execute("UPDATE files SET light_row = NULL WHERE light_row IS NOT NULL", []) {
            warn!("vault_registry: drop stored parses: {e}");
        }
    }

    // ── internals ────────────────────────────────────────────────────────────

    fn next_seq(&self) -> i64 {
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn changed(&self, scope: Scope) {
        if let Some(f) = self.on_change.get() {
            f(scope);
        }
    }

    fn mailbox_lock(&self, key: &Key) -> Arc<Mutex<()>> {
        Arc::clone(guard(&self.mailbox_locks).entry(key.clone()).or_default())
    }

    fn is_verified(&self, account: &str, dir: &str) -> bool {
        guard(&self.verified).set.contains(&(account.to_string(), dir.to_string()))
    }

    fn invalidate_dir(&self, account: &str, dir: &str) {
        {
            let key = (account.to_string(), dir.to_string());
            let mut verified = guard(&self.verified);
            *verified.gens.entry(key.clone()).or_default() += 1;
            verified.set.remove(&key);
        }
        self.changed(Scope::Mailbox { account: account.to_string(), vault_dir: dir.to_string() });
    }

    /// One row write. `op` gets the connection and a seq taken under its
    /// lock, so rows land in seq order. It returns whether it touched what it
    /// meant to; a miss or an error invalidates, so a failed write never
    /// leaves a stale verified answer behind.
    fn write(&self, account: &str, dir: &str, op: impl FnOnce(&mut Connection, i64) -> rusqlite::Result<bool>) {
        let result = match guard(&self.conn).as_mut() {
            Some(conn) => op(conn, self.next_seq()),
            None => Ok(false),
        };
        match result {
            Ok(true) => self.changed(Scope::Mailbox { account: account.to_string(), vault_dir: dir.to_string() }),
            Ok(false) => self.invalidate_dir(account, dir),
            Err(e) => {
                warn!("vault_registry: write {account}/{dir}: {e}");
                self.invalidate_dir(account, dir);
            }
        }
    }

    /// `(uid, filename, seq, light_row, flags)` of live rows, for `uids` in
    /// request order or the whole mailbox by uid.
    #[allow(clippy::type_complexity)]
    fn live_rows(&self, account: &str, dir: &str, uids: Option<&[u32]>) -> Option<Vec<(u32, String, i64, Option<String>, String)>> {
        let conn_guard = guard(&self.conn);
        let conn = conn_guard.as_ref()?;
        let map = |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?));
        let rows = match uids {
            None => conn
                .prepare_cached(
                    "SELECT uid, filename, seq, light_row, flags FROM files WHERE account_id = ?1 AND vault_dir = ?2 AND filename IS NOT NULL ORDER BY uid",
                )
                .and_then(|mut st| st.query_map(params![account, dir], map)?.collect()),
            Some(uids) => conn
                .prepare_cached(
                    "SELECT uid, filename, seq, light_row, flags FROM files WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND filename IS NOT NULL",
                )
                .and_then(|mut st| {
                    let mut out = Vec::with_capacity(uids.len());
                    for uid in uids {
                        if let Some(row) = st.query_row(params![account, dir, uid], map).optional()? {
                            out.push(row);
                        }
                    }
                    Ok(out)
                }),
        };
        rows.map_err(|e| warn!("vault_registry: read {account}/{dir}: {e}")).ok()
    }

    /// Keeps parses whose row has not been rewritten since it was read.
    fn store_parsed(&self, account: &str, dir: &str, parsed: &[(u32, i64, String)]) {
        if parsed.is_empty() {
            return;
        }
        let mut conn_guard = guard(&self.conn);
        let Some(conn) = conn_guard.as_mut() else { return };
        let result = (|| -> rusqlite::Result<()> {
            let tx = conn.transaction()?;
            {
                let mut st = tx.prepare_cached(
                    "UPDATE files SET light_row = ?5 WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND seq = ?4 AND light_row IS NULL",
                )?;
                for (uid, seq, json) in parsed {
                    st.execute(params![account, dir, uid, seq, json])?;
                }
            }
            tx.commit()
        })();
        if let Err(e) = result {
            // Only a cache fill: the next read parses again.
            warn!("vault_registry: store light rows {account}/{dir}: {e}");
        }
    }

    /// Lists the mailbox once per session. `None` when it cannot be listed, or
    /// when a racing invalidate or a mid-rename uid left the listing short.
    fn ensure_verified(&self, root: &Path, account: &str, dir: &str) -> Option<()> {
        if self.is_verified(account, dir) {
            return Some(());
        }
        let key = (account.to_string(), dir.to_string());
        let lock = self.mailbox_lock(&key);
        let _held = guard(&lock);
        for _ in 0..2 {
            if self.is_verified(account, dir) {
                return Some(());
            }
            let listing = self.list_mailbox(root, account, dir)?;
            if self.apply_listing(account, dir, listing) {
                return Some(());
            }
        }
        None
    }

    /// Lists the mailbox through the store (`message_store::scan_dir`). No
    /// message directory under a present vault root is an empty folder; any
    /// other error, or a missing root (an unmounted drive), is `None`: unknown.
    pub(crate) fn list_mailbox(&self, root: &Path, account: &str, dir: &str) -> Option<Listing> {
        let s0 = self.seq.load(Ordering::SeqCst);
        let e0 = guard(&self.verified).epoch(&(account.to_string(), dir.to_string()));
        self.listings.fetch_add(1, Ordering::SeqCst);
        let (files, unstatted) = match read_mailbox(&crate::message_store::mailbox_dir_at(&root.join("Maildir"), account, dir)) {
            Ok(listing) => listing,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && root.is_dir() => Default::default(),
            Err(e) => {
                warn!("vault_registry: list {account}/{dir}: {e}");
                return None;
            }
        };
        Some(Listing { files, unstatted, s0, e0 })
    }

    /// Reconciles the rows with `listing` and returns whether the mailbox is
    /// now verified. Rows written after the listing began (`seq > s0`) are
    /// left alone. Same size and mtime under a new name or new flags is a
    /// rename and keeps the light row (a record keeps its name, size and a
    /// coarse mtime through a flag change); any other change clears it.
    pub(crate) fn apply_listing(&self, account: &str, dir: &str, listing: Listing) -> bool {
        // Between two holds: as long as the last, at most 2 ms. The mutex is
        // not fair, and a fast disk should not pay a fixed sleep per chunk.
        self.apply_listing_in(account, dir, listing, APPLY_CHUNK, |held| std::thread::sleep(held.min(Duration::from_millis(2))))
    }

    /// `apply_listing`, `chunk` rows per hold of the connection: a big folder
    /// held it, and every vault read with it, for the whole listing. The rows
    /// are read first, a page per hold; each write then checks again under its
    /// own hold that the row was not written since the listing began, so a
    /// write between two chunks is fenced as before. The mailbox is verified
    /// only after the last chunk.
    pub(crate) fn apply_listing_in(&self, account: &str, dir: &str, listing: Listing, chunk: usize, mut between: impl FnMut(Duration)) -> bool {
        let Listing { files, unstatted, s0, e0 } = listing;
        let chunk = chunk.max(1);
        let result = (|| -> rusqlite::Result<Option<bool>> {
            let mut rows: HashMap<u32, (Option<String>, i64, i64, i64, String)> = HashMap::new();
            let mut after = -1i64;
            loop {
                let start = Instant::now();
                let page: Vec<(u32, (Option<String>, i64, i64, i64, String))> = {
                    let conn_guard = guard(&self.conn);
                    let Some(conn) = conn_guard.as_ref() else { return Ok(None) };
                    let mut st = conn.prepare_cached(
                        "SELECT uid, filename, size, mtime_ns, seq, flags FROM files WHERE account_id = ?1 AND vault_dir = ?2 AND uid > ?3 ORDER BY uid LIMIT ?4",
                    )?;
                    let page = st.query_map(params![account, dir, after, chunk as i64], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))))?;
                    page.collect::<rusqlite::Result<_>>()?
                };
                let full = page.len() == chunk;
                after = page.last().map_or(after, |(uid, _)| i64::from(*uid));
                rows.extend(page);
                if !full {
                    break;
                }
                between(start.elapsed());
            }
            // Writes first, removals last, each in uid order.
            let mut steps: Vec<(u32, Option<&DiskFile>, bool)> = files
                .iter()
                .filter_map(|(uid, file)| match rows.get(uid) {
                    Some((_, _, _, row_seq, _)) if *row_seq > s0 => None,
                    // A record keeps its name and size through a flag change
                    // and its mtime is coarse on a network volume, so the
                    // flags are compared too.
                    Some((Some(name), size, mtime, _, row_flags)) if *size == file.size && *mtime == file.mtime_ns => {
                        (*name != file.filename || *row_flags != file.flags).then_some((*uid, Some(file), true))
                    }
                    _ => Some((*uid, Some(file), false)),
                })
                .collect();
            steps.sort_unstable_by_key(|(uid, ..)| *uid);
            let mut gone: Vec<u32> = rows
                .iter()
                .filter(|(uid, (_, _, _, row_seq, _))| *row_seq <= s0 && !files.contains_key(uid) && !unstatted.contains(uid))
                .map(|(uid, _)| *uid)
                .collect();
            gone.sort_unstable();
            steps.extend(gone.into_iter().map(|uid| (uid, None, false)));
            for (at, part) in steps.chunks(chunk).enumerate() {
                let start = Instant::now();
                {
                    let mut conn_guard = guard(&self.conn);
                    let Some(conn) = conn_guard.as_mut() else { return Ok(None) };
                    // The account was forgotten since the listing began: its rows stay gone.
                    if guard(&self.verified).epoch(&(account.to_string(), dir.to_string())).2 != e0.2 {
                        return Ok(None);
                    }
                    let seq = self.next_seq();
                    let tx = conn.transaction()?;
                    {
                        // `seq <= s0` again under this hold: a row written since the listing began stays.
                        let mut upsert = tx.prepare_cached(
                            "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row, flags) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)
                             ON CONFLICT (account_id, vault_dir, uid) DO UPDATE SET filename = excluded.filename, size = excluded.size,
                               mtime_ns = excluded.mtime_ns, seq = excluded.seq, light_row = NULL, flags = excluded.flags WHERE files.seq <= ?9",
                        )?;
                        let mut rename = tx.prepare_cached(
                            "UPDATE files SET filename = ?4, seq = ?5, flags = ?6 WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND seq <= ?7",
                        )?;
                        let mut delete = tx.prepare_cached("DELETE FROM files WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 AND seq <= ?4")?;
                        for (uid, file, renamed) in part {
                            match (file, renamed) {
                                (Some(file), true) => rename.execute(params![account, dir, uid, file.filename, seq, file.flags, s0])?,
                                (Some(file), false) => {
                                    upsert.execute(params![account, dir, uid, file.filename, file.size, file.mtime_ns, seq, file.flags, s0])?
                                }
                                (None, _) => delete.execute(params![account, dir, uid, s0])?,
                            };
                        }
                    }
                    tx.commit()?;
                }
                if at + 1 < steps.len().div_ceil(chunk) {
                    between(start.elapsed());
                }
            }
            // A uid whose stat failed mid-listing is still there under another
            // name. With no live row for it, a verified answer would call it absent.
            Ok(Some(unstatted.iter().all(|uid| matches!(rows.get(uid), Some((Some(_), ..))))))
        })();
        let complete = match result {
            Ok(Some(complete)) => complete,
            Ok(None) => return false,
            Err(e) => {
                warn!("vault_registry: apply {account}/{dir}: {e}");
                return false;
            }
        };
        let key = (account.to_string(), dir.to_string());
        let mut verified = guard(&self.verified);
        if complete && verified.epoch(&key) == e0 {
            verified.set.insert(key);
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const ACCT: &str = "acct";
    const MB: &str = "INBOX";

    struct Fixture {
        _tmp: tempfile::TempDir,
        app: PathBuf,
        root: PathBuf,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        let root = tmp.path().join("vault");
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&root).unwrap();
        Fixture { _tmp: tmp, app, root }
    }

    fn cur(f: &Fixture, mailbox: &str) -> PathBuf {
        crate::vault_files::cur_path(&f.root, ACCT, mailbox)
    }

    fn put(f: &Fixture, mailbox: &str, name: &str) -> PathBuf {
        let dir = cur(f, mailbox);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        let uid = name.split(crate::maildir::INFO_SEP).next().unwrap();
        fs::write(&path, format!("From: a@x.test\r\nSubject: m{uid}\r\n\r\nbody of {uid}\r\n")).unwrap();
        path
    }

    fn row_count(reg: &VaultRegistry, uid: u32) -> i64 {
        let g = guard(&reg.conn);
        g.as_ref().unwrap().query_row("SELECT COUNT(*) FROM files WHERE uid = ?1", [uid], |r| r.get(0)).unwrap()
    }

    fn saved(reg: &VaultRegistry, f: &Fixture, mailbox: &str) -> Vec<u32> {
        reg.uid_sets(&f.root, ACCT, mailbox).unwrap().0
    }

    /// A parse stored before HTML source in a text part was read as text
    /// carries `<html> <head> …` as its snippet: it is dropped once, so the
    /// file is parsed again on its next read. Other parses stay.
    #[test]
    fn a_stored_parse_with_an_html_source_snippet_is_dropped_once() {
        let f = fixture();
        {
            let reg = VaultRegistry::open(&f.app, &f.root);
            let g = guard(&reg.conn);
            let conn = g.as_ref().unwrap();
            for (uid, row) in [(1, r#"{"uid":1,"snippet":"<html> <head> <style"}"#), (2, r#"{"uid":2,"snippet":"Hello"}"#)] {
                conn.execute(
                    "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row) VALUES ('acct', 'INBOX', ?1, 'f', 0, 0, 1, ?2)",
                    rusqlite::params![uid, row],
                )
                .unwrap();
            }
            conn.execute("DELETE FROM meta WHERE key = 'html_snippets_reparsed'", []).unwrap();
        }
        let reg = VaultRegistry::open(&f.app, &f.root);
        let rows = |reg: &VaultRegistry| -> Vec<Option<String>> {
            let g = guard(&reg.conn);
            let mut stmt = g.as_ref().unwrap().prepare("SELECT light_row FROM files ORDER BY uid").unwrap();
            let rows = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            rows
        };
        assert_eq!(rows(&reg), vec![None, Some(r#"{"uid":2,"snippet":"Hello"}"#.to_string())]);
        {
            let g = guard(&reg.conn);
            g.as_ref().unwrap().execute("UPDATE files SET light_row = ?1 WHERE uid = 1", [r#"{"uid":1,"snippet":"<b>kept</b>"}"#]).unwrap();
        }
        drop(reg);
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(rows(&reg)[0].as_deref(), Some(r#"{"uid":1,"snippet":"<b>kept</b>"}"#), "runs once, not on every open");
    }

    /// A parse stored before an HTML-only body was previewed has an empty
    /// snippet: dropped once, so it is parsed again. Other parses stay.
    #[test]
    fn a_stored_parse_with_an_empty_snippet_is_dropped_once() {
        let f = fixture();
        {
            let reg = VaultRegistry::open(&f.app, &f.root);
            let g = guard(&reg.conn);
            let conn = g.as_ref().unwrap();
            for (uid, row) in [(1, r#"{"snippet":"","uid":1}"#), (2, r#"{"snippet":"Hello","uid":2}"#)] {
                conn.execute(
                    "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row) VALUES ('acct', 'INBOX', ?1, 'f', 0, 0, 1, ?2)",
                    rusqlite::params![uid, row],
                )
                .unwrap();
            }
            conn.execute("DELETE FROM meta WHERE key = 'empty_snippets_reparsed'", []).unwrap();
        }
        let reg = VaultRegistry::open(&f.app, &f.root);
        let g = guard(&reg.conn);
        let mut stmt = g.as_ref().unwrap().prepare("SELECT light_row FROM files ORDER BY uid").unwrap();
        let rows: Vec<Option<String>> = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(rows, vec![None, Some(r#"{"snippet":"Hello","uid":2}"#.to_string())]);
    }

    #[test]
    fn an_upsert_after_verify_is_read_back_without_a_listing() {
        let f = fixture();
        put(&f, MB, &format!("1{}S.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(saved(&reg, &f, MB), vec![1]);
        let path = put(&f, MB, &format!("2{}.eml", crate::maildir::INFO_PREFIX));
        reg.upsert(ACCT, MB, 2, &path);
        assert_eq!(saved(&reg, &f, MB), vec![1, 2]);
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn a_flag_rename_moves_the_uid_to_archived_and_keeps_the_parse() {
        let f = fixture();
        let old = put(&f, MB, &format!("4{}S.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let rows = reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        assert_eq!(rows[0]["isArchived"], false);
        assert_eq!(reg.parse_count(), 1);

        fs::rename(&old, cur(&f, MB).join(&format!("4{}AS.eml", crate::maildir::INFO_PREFIX))).unwrap();
        reg.rename(ACCT, MB, 4, &format!("4{}AS.eml", crate::maildir::INFO_PREFIX));

        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![4]));
        let rows = reg.light_rows(&f.root, ACCT, MB, Some(&[4])).unwrap();
        assert_eq!(rows[0]["isArchived"], true);
        assert_eq!(rows[0]["subject"], "m4");
        assert!(rows[0]["flags"].as_array().unwrap().iter().any(|f| f == "archived"));
        assert_eq!(reg.parse_count(), 1, "a rename never reparses");
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn an_external_delete_is_found_by_the_failed_open_and_one_relisting() {
        let f = fixture();
        let path = put(&f, MB, &format!("3{}S.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert!(reg.resolve(&f.root, ACCT, MB, 3).unwrap().is_some());
        assert_eq!(reg.listing_count(), 1);

        fs::remove_file(&path).unwrap();
        let mut calls = 0;
        let err = reg.with_resolved(&f.root, ACCT, MB, 3, |p| { calls += 1; fs::read(p) }).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(calls, 1, "the relisting finds it absent, so no second open");
        assert_eq!(reg.listing_count(), 2);
        assert_eq!(reg.resolve(&f.root, ACCT, MB, 3), Some(None));
        assert_eq!(row_count(&reg, 3), 0, "the row is gone");
        assert_eq!(reg.listing_count(), 2);
    }

    #[test]
    fn with_resolved_retries_once_on_a_file_renamed_behind_its_back() {
        let f = fixture();
        let path = put(&f, MB, &format!("5{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert!(reg.resolve(&f.root, ACCT, MB, 5).unwrap().is_some());
        fs::rename(&path, cur(&f, MB).join(&format!("5{}S.eml", crate::maildir::INFO_PREFIX))).unwrap();
        let bytes = reg.with_resolved(&f.root, ACCT, MB, 5, |p| fs::read(p)).unwrap();
        assert!(!bytes.is_empty());
        assert_eq!(reg.listing_count(), 2);
        // An error that is not NotFound is the closure's own: no relisting.
        let err = reg.with_resolved(&f.root, ACCT, MB, 5, |_| -> std::io::Result<()> { Err(std::io::ErrorKind::InvalidData.into()) });
        assert_eq!(err.unwrap_err().kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(reg.listing_count(), 2);
    }

    /// Unknown is not absent: a mailbox that cannot be verified, or a row read
    /// that fails, is an error of another kind than `NotFound`, so a caller
    /// never reads "could not tell" as "gone".
    #[test]
    fn with_resolved_reports_unknown_apart_from_absent() {
        let f = fixture();
        put(&f, MB, &format!("5{}.eml", crate::maildir::INFO_PREFIX));
        let file_cur = cur(&f, "Broken");
        fs::create_dir_all(file_cur.parent().unwrap()).unwrap();
        fs::write(&file_cur, b"not a dir").unwrap();
        let reg = VaultRegistry::open(&f.app, &f.root);

        let err = reg.with_resolved(&f.root, ACCT, "Broken", 5, |p| fs::read(p)).unwrap_err();
        assert_ne!(err.kind(), std::io::ErrorKind::NotFound, "an unlistable folder is unknown");
        assert_eq!(reg.resolve(&f.root, ACCT, "Broken", 5), None);

        let err = reg.with_resolved(&f.root, ACCT, MB, 6, |p| fs::read(p)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound, "a verified miss is absent");

        *guard(&reg.conn) = None; // the row read itself fails
        assert_eq!(reg.resolve(&f.root, ACCT, MB, 5), None);
        let err = reg.with_resolved(&f.root, ACCT, MB, 5, |p| fs::read(p)).unwrap_err();
        assert_ne!(err.kind(), std::io::ErrorKind::NotFound, "a failed read is unknown");
    }

    /// A message that is there but will not read is not left out of the
    /// answer: the whole answer is unknown.
    #[cfg(unix)]
    #[test]
    fn a_held_file_that_will_not_read_is_left_out_and_tried_again() {
        use std::os::unix::fs::PermissionsExt;
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let locked = put(&f, MB, &format!("2{}.eml", crate::maildir::INFO_PREFIX));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let rows = reg.light_rows(&f.root, ACCT, MB, None);
        let as_root = fs::read(&locked).is_ok();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
        if as_root {
            return; // permissions aren't enforced, nothing to prove
        }
        let rows = rows.expect("one unreadable file does not make the folder unknown");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["uid"], 1);
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap().0, vec![1, 2], "still held");
        assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap().len(), 2, "readable again, answered again");
    }

    /// A delete that got the connection first (its tombstone written while
    /// the upsert waits on the lock) must never be overwritten by the queued
    /// upsert's live row. Deterministic: the test writes the tombstone itself
    /// through the held connection, so the upsert always runs second. Red
    /// when the stat and seq are taken before the lock (the upsert saw the
    /// file and writes it back), green when they are taken under it.
    #[test]
    fn an_upsert_queued_behind_a_delete_never_resurrects_the_file() {
        let f = fixture();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let path = put(&f, MB, &format!("7{}.eml", crate::maildir::INFO_PREFIX));
        let held = guard(&reg.conn);
        std::thread::scope(|s| {
            let (reg, path) = (&reg, &path);
            s.spawn(move || reg.upsert(ACCT, MB, 7, path));
            // Long enough for an upsert that stats before the lock to have stat'ed.
            std::thread::sleep(std::time::Duration::from_millis(50));
            fs::remove_file(path).unwrap();
            held.as_ref()
                .unwrap()
                .execute(
                    "INSERT INTO files (account_id, vault_dir, uid, filename, size, mtime_ns, seq, light_row) VALUES (?1, ?2, 7, NULL, 0, 0, ?3, NULL)
                     ON CONFLICT (account_id, vault_dir, uid) DO UPDATE SET filename = NULL, light_row = NULL, seq = excluded.seq",
                    params![ACCT, MB, reg.next_seq()],
                )
                .unwrap();
            drop(held);
        });
        let live: Option<Option<String>> = guard(&reg.conn)
            .as_ref()
            .unwrap()
            .query_row("SELECT filename FROM files WHERE uid = 7", [], |r| r.get(0))
            .optional()
            .unwrap();
        assert_eq!(live.flatten(), None, "uid 7 is live with no file on disk");
    }

    #[test]
    fn an_unreadable_cur_is_unknown_and_a_missing_one_is_empty() {
        let f = fixture();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let file_cur = cur(&f, "Broken");
        fs::create_dir_all(file_cur.parent().unwrap()).unwrap();
        fs::write(&file_cur, b"not a dir").unwrap();
        assert_eq!(reg.uid_sets(&f.root, ACCT, "Broken"), None);
        assert_eq!(reg.uid_sets(&f.root, ACCT, "Missing"), Some((vec![], vec![])));
        // A missing vault root (an unmounted drive) is not an empty folder.
        assert_eq!(reg.uid_sets(&f.root.join("gone"), ACCT, "Other"), None);
    }

    /// `uid_sets` answers from names alone: parsing the folder changes
    /// nothing, and a `light_row` that would not even read (a BLOB, which
    /// never converts to `String`) is never touched.
    #[test]
    fn uid_sets_never_reads_the_light_rows() {
        let f = fixture();
        put(&f, MB, &format!("1{}S.eml", crate::maildir::INFO_PREFIX));
        put(&f, MB, &format!("2{}AS.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let want = Some((vec![1, 2], vec![2]));
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB), want);
        assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap().len(), 2);
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB), want, "same answer once the rows are parsed");
        guard(&reg.conn).as_ref().unwrap().execute("UPDATE files SET light_row = X'00'", []).unwrap();
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB), want, "light_row was read");
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn a_mailbox_is_listed_once_per_session() {
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(saved(&reg, &f, MB), vec![1]);
        assert_eq!(saved(&reg, &f, MB), vec![1]);
        assert_eq!(reg.resolve(&f.root, ACCT, MB, 9), Some(None), "a verified miss is absent, no scan");
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn a_new_session_reconciles_with_the_disk_and_parses_only_the_new_file() {
        let f = fixture();
        let one = put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let two = put(&f, MB, &format!("2{}.eml", crate::maildir::INFO_PREFIX));
        put(&f, MB, &format!("3{}.eml", crate::maildir::INFO_PREFIX));
        {
            let reg = VaultRegistry::open(&f.app, &f.root);
            assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap().len(), 3);
            assert_eq!(reg.parse_count(), 3);
        }
        fs::remove_file(&one).unwrap();
        put(&f, MB, &format!("4{}.eml", crate::maildir::INFO_PREFIX));
        // fs::rename keeps the mtime: the registry must see a rename, not a new file.
        fs::rename(&two, cur(&f, MB).join(&format!("2{}S.eml", crate::maildir::INFO_PREFIX))).unwrap();

        let reg = VaultRegistry::open(&f.app, &f.root);
        let rows = reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        let uids: Vec<u64> = rows.iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![2, 3, 4]);
        assert!(rows[0]["flags"].as_array().unwrap().iter().any(|f| f == "\\Seen"));
        assert_eq!(rows[2]["subject"], "m4");
        assert_eq!(reg.parse_count(), 1, "only the added file parses");
    }

    #[test]
    fn a_write_between_listing_and_apply_survives() {
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        let nine = put(&f, MB, &format!("9{}.eml", crate::maildir::INFO_PREFIX));
        reg.upsert(ACCT, MB, 9, &nine);
        assert!(reg.apply_listing(&account, &dir, listing));
        assert_eq!(saved(&reg, &f, MB), vec![1, 9]);
    }

    /// A 100k folder's listing was applied in one transaction under the
    /// registry lock every vault read waits on. A chunk per hold: the mailbox
    /// is verified only after the last, and a write between chunks is still
    /// fenced by its seq.
    #[test]
    fn a_listing_is_applied_a_chunk_per_hold_and_a_write_between_chunks_survives() {
        let name = |uid: u32| format!("{uid}{}.eml", crate::maildir::INFO_PREFIX);
        let f = fixture();
        let files: Vec<PathBuf> = (1..=5).map(|uid| put(&f, MB, &name(uid))).collect();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        let mut gaps = 0;
        let applied = reg.apply_listing_in(&account, &dir, listing, 2, |_| {
            gaps += 1;
            assert!(reg.conn.try_lock().is_ok(), "the lock is held across chunks");
            assert!(!reg.is_verified(&account, &dir), "a half-applied listing is never verified");
            if gaps == 1 {
                fs::remove_file(&files[4]).unwrap();
                reg.remove(ACCT, MB, &[5]);
            }
        });
        assert!(applied);
        assert_eq!(gaps, 2, "five files by chunks of two");
        assert_eq!(saved(&reg, &f, MB), vec![1, 2, 3, 4], "a remove between chunks stays removed");

        // Removals: a file put back between chunks is kept.
        fs::remove_file(&files[2]).unwrap();
        fs::remove_file(&files[3]).unwrap();
        reg.invalidate(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        let mut put_back = false;
        assert!(reg.apply_listing_in(&account, &dir, listing, 1, |_| {
            if !put_back && row_count(&reg, 3) == 0 {
                put_back = true;
                let four = put(&f, MB, &name(4));
                reg.upsert(ACCT, MB, 4, &four);
            }
        }));
        assert!(put_back);
        assert_eq!(saved(&reg, &f, MB), vec![1, 2, 4]);
    }

    /// An account retired while one of its folders' listings is being
    /// applied: no row of it comes back, and the folder is not verified (a
    /// verified empty answer for a forgotten account would read as "no mail").
    #[test]
    fn a_listing_applied_across_forget_account_writes_nothing_back() {
        let name = |uid: u32| format!("{uid}{}.eml", crate::maildir::INFO_PREFIX);
        let f = fixture();
        for uid in 1..=4 {
            put(&f, MB, &name(uid));
        }
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let rows = |reg: &VaultRegistry| -> i64 {
            guard(&reg.conn).as_ref().unwrap().query_row("SELECT COUNT(*) FROM files WHERE account_id = ?1", [ACCT], |r| r.get(0)).unwrap()
        };
        // Mid-apply.
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        let mut forgot = false;
        let applied = reg.apply_listing_in(&account, &dir, listing, 1, |_| {
            if !std::mem::replace(&mut forgot, true) {
                reg.forget_account(ACCT).unwrap();
            }
        });
        assert!(forgot);
        assert!(!applied, "a forgotten account's folder is not verified");
        assert_eq!(rows(&reg), 0, "no row written back after the forget");
        // Between the listing and its apply.
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        reg.forget_account(ACCT).unwrap();
        assert!(!reg.apply_listing(&account, &dir, listing));
        assert!(!reg.is_verified(&account, &dir));
        assert_eq!(rows(&reg), 0);
    }

    #[test]
    fn a_remove_between_listing_and_apply_stays_removed() {
        let f = fixture();
        let three = put(&f, MB, &format!("3{}.eml", crate::maildir::INFO_PREFIX));
        put(&f, MB, &format!("4{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        fs::remove_file(&three).unwrap();
        reg.remove(ACCT, MB, &[3]);
        assert!(reg.apply_listing(&account, &dir, listing));
        assert_eq!(saved(&reg, &f, MB), vec![4]);
        assert_eq!(reg.resolve(&f.root, ACCT, MB, 3), Some(None));
        // The tombstone goes once a later listing shows the file absent.
        reg.invalidate(ACCT, MB);
        assert_eq!(saved(&reg, &f, MB), vec![4]);
        assert_eq!(row_count(&reg, 3), 0);
    }

    #[test]
    fn an_invalidate_between_listing_and_apply_leaves_the_mailbox_unverified() {
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        reg.invalidate(ACCT, MB);
        assert!(!reg.apply_listing(&account, &dir, listing));
        assert_eq!(reg.listing_count(), 1);
        assert_eq!(saved(&reg, &f, MB), vec![1]);
        assert_eq!(reg.listing_count(), 2, "the next read listed again");
    }

    #[test]
    fn an_invalidate_of_another_mailbox_does_not_fence_this_one() {
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        let (account, dir) = key(ACCT, MB);
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        reg.invalidate(ACCT, "Other");
        reg.rename(ACCT, "Other", 7, &format!("7{}S.eml", crate::maildir::INFO_PREFIX)); // a miss: invalidates Other
        assert!(reg.apply_listing(&account, &dir, listing));
        let listing = reg.list_mailbox(&f.root, &account, &dir).unwrap();
        reg.invalidate_all();
        assert!(!reg.apply_listing(&account, &dir, listing), "invalidate_all fences every mailbox");
    }

    #[test]
    fn a_garbage_db_is_recreated_on_disk_and_a_new_root_wipes_it() {
        let f = fixture();
        fs::write(f.app.join(DB_FILE), b"this is not sqlite at all, not even close").unwrap();
        let path = put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        {
            let reg = VaultRegistry::open(&f.app, &f.root);
            reg.upsert(ACCT, MB, 1, &path);
        }
        let header = fs::read(f.app.join(DB_FILE)).unwrap();
        assert!(header.starts_with(b"SQLite format 3\0"), "recreated as a real file, not in memory");
        {
            let reg = VaultRegistry::open(&f.app, &f.root);
            assert_eq!(row_count(&reg, 1), 1, "the row persisted across sessions");
        }
        let other_root = f.root.parent().unwrap().join("vault2");
        fs::create_dir_all(&other_root).unwrap();
        let reg = VaultRegistry::open(&f.app, &other_root);
        assert_eq!(row_count(&reg, 1), 0, "another vault root starts empty");
    }

    #[test]
    fn mailboxes_sharing_a_directory_share_rows() {
        let f = fixture();
        put(&f, "A/B", &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(saved(&reg, &f, "A/B"), vec![1]);
        let path = put(&f, "A_B", &format!("2{}.eml", crate::maildir::INFO_PREFIX));
        reg.upsert(ACCT, "A_B", 2, &path);
        assert_eq!(saved(&reg, &f, "A/B"), vec![1, 2]);
        assert_eq!(saved(&reg, &f, "A_B"), vec![1, 2]);
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn writes_report_their_scope() {
        let f = fixture();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        reg.set_on_change(Box::new(move |s| guard(&sink).push(s)));
        let path = put(&f, "A/B", &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        reg.upsert(ACCT, "A/B", 1, &path);
        reg.invalidate_all();
        let mb = Scope::Mailbox { account: ACCT.into(), vault_dir: "A_B".into() };
        assert_eq!(*guard(&seen), vec![mb, Scope::All]);
    }

    #[test]
    fn an_unparseable_file_is_parsed_once_and_left_out() {
        let f = fixture();
        put(&f, MB, &format!("1{}.eml", crate::maildir::INFO_PREFIX));
        let dir = cur(&f, MB);
        // mailparse refuses a header block that opens with a space.
        fs::write(dir.join(&format!("2{}.eml", crate::maildir::INFO_PREFIX)), b" not mail\r\n\r\n").unwrap();
        let reg = VaultRegistry::open(&f.app, &f.root);
        let first = reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        let second = reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(second.len(), 1);
        assert_eq!(reg.parse_count(), 2, "the bad file is not parsed again");
        assert_eq!(saved(&reg, &f, MB), vec![1, 2], "still a saved uid");
    }

    #[test]
    fn reparse_all_gives_an_older_parse_the_fields_it_lacked() {
        const AUTH: &str = "mx.test; dkim=pass; dmarc=pass header.from=brand.test";
        let f = fixture();
        let dir = cur(&f, MB);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("1{}AS.eml", crate::maildir::INFO_PREFIX)),
            format!("From: Brand <news@brand.test>\r\nAuthentication-Results: {AUTH}\r\nSubject: hi\r\n\r\nbody\r\n"),
        )
        .unwrap();
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap()[0]["authenticationResults"], AUTH);

        // What a build before the field was added stored: the same row without it.
        {
            let g = guard(&reg.conn);
            let conn = g.as_ref().unwrap();
            let stored: String = conn.query_row("SELECT light_row FROM files WHERE uid = 1", [], |r| r.get(0)).unwrap();
            let mut old: Value = serde_json::from_str(&stored).unwrap();
            old.as_object_mut().unwrap().remove("authenticationResults");
            conn.execute("UPDATE files SET light_row = ?1 WHERE uid = 1", [old.to_string()]).unwrap();
        }
        assert!(
            reg.light_rows(&f.root, ACCT, MB, None).unwrap()[0].get("authenticationResults").is_none(),
            "a stored parse is served as stored"
        );

        reg.reparse_all();
        assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap()[0]["authenticationResults"], AUTH);
        assert_eq!(reg.parse_count(), 2);
        assert_eq!(reg.listing_count(), 1, "the file set is not listed again");
        reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        assert_eq!(reg.parse_count(), 2, "the new parse is stored");
    }

    /// Task 7: a row may name a JMAP record. Its flags come from the row's
    /// `flags`, its path is the record, its bytes are its blob's, and a flag
    /// change in place keeps its parse.
    #[test]
    fn a_record_row_carries_its_flags_and_resolves_to_its_record() {
        use crate::message_store::{self, Format};
        let f = fixture();
        message_store::set_vault_format(&f.root, Format::Jmap).unwrap();
        let raw = b"From: a@x.test\r\nSubject: m4\r\n\r\nbody of 4\r\n";
        let entry = message_store::write(&f.root, ACCT, MB, 4, raw, &["archived".to_string(), "seen".to_string()]).unwrap();
        let record = message_store::mailbox_dir(&f.root, ACCT, MB).join("jmap").join("4.json");
        let reg = VaultRegistry::open(&f.app, &f.root);

        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![4]));
        assert_eq!(reg.files(&f.root, ACCT, MB).unwrap(), vec![(4, format!("4{}AS.eml", crate::maildir::INFO_PREFIX), entry.size)]);
        assert_eq!(reg.resolve(&f.root, ACCT, MB, 4), Some(Some(record.clone())));
        assert_eq!(reg.known(ACCT, MB, 4), Some(Some("4.json".to_string())));
        let rows = reg.light_rows(&f.root, ACCT, MB, None).unwrap();
        assert_eq!(rows[0]["subject"], "m4", "parsed from the blob");
        assert_eq!(rows[0]["isArchived"], true);
        assert_eq!(rows[0]["flags"], serde_json::json!(["archived", "seen", "\\Seen"]));

        let (_, changed) = message_store::set_record_flags(&record, 4, &["seen".to_string()]).unwrap();
        assert!(changed);
        reg.reflag(ACCT, MB, 4, &record);
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![]));
        assert_eq!(reg.light_rows(&f.root, ACCT, MB, None).unwrap()[0]["isArchived"], false);
        assert_eq!((reg.listing_count(), reg.parse_count()), (1, 1), "no relisting, no reparse");

        // A reflag of a uid with no live row invalidates instead.
        reg.reflag(ACCT, MB, 9, &record);
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![]));
        assert_eq!(reg.listing_count(), 2);

        // Upserted as a record: its size is the message's, not the JSON's.
        let five = message_store::write(&f.root, ACCT, MB, 5, raw, &[]).unwrap();
        let five_path = record.with_file_name("5.json");
        reg.upsert(ACCT, MB, 5, &five_path);
        assert_eq!(reg.files(&f.root, ACCT, MB).unwrap()[1], (5, format!("5{}.eml", crate::maildir::INFO_PREFIX), raw.len() as u64));
        assert_eq!(five.size, raw.len() as u64);
        assert_ne!(fs::metadata(&five_path).unwrap().len(), raw.len() as u64);
    }

    /// A record's name and size never change and its mtime is coarse on a
    /// network volume, so a flag change from outside can show only in the
    /// flags: `apply_listing` must follow them.
    #[test]
    fn a_record_row_follows_a_flag_change_that_size_and_mtime_cannot_show() {
        use crate::message_store::{self, Format};
        let f = fixture();
        message_store::set_vault_format(&f.root, Format::Jmap).unwrap();
        let raw = b"From: a@x.test\r\nSubject: m4\r\n\r\nbody of 4\r\n";
        message_store::write(&f.root, ACCT, MB, 4, raw, &["seen".to_string()]).unwrap();
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![]));
        let row_flags = |reg: &VaultRegistry| -> String {
            guard(&reg.conn).as_ref().unwrap().query_row("SELECT flags FROM files WHERE uid = 4", [], |r| r.get(0)).unwrap()
        };
        assert_eq!(row_flags(&reg), "S");

        let mut listing = reg.list_mailbox(&f.root, ACCT, MB).unwrap();
        listing.files.get_mut(&4).unwrap().flags = "AS".to_string();
        assert!(reg.apply_listing(ACCT, MB, listing));
        assert_eq!(row_flags(&reg), "AS", "same name, size and mtime, new flags");
        assert_eq!(reg.uid_sets(&f.root, ACCT, MB).unwrap(), (vec![4], vec![4]));
    }

    /// The schema bump: a version-1 database is dropped and rebuilt as "2",
    /// with the `flags` column.
    #[test]
    fn a_version_1_registry_is_dropped_and_rebuilt() {
        let f = fixture();
        {
            let conn = Connection::open(f.app.join(DB_FILE)).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '1');",
            )
            .unwrap();
            conn.execute("INSERT INTO meta(key, value) VALUES ('root', ?1)", [f.root.to_string_lossy()]).unwrap();
        }
        put(&f, MB, &format!("1{}S.eml", crate::maildir::INFO_PREFIX));
        let reg = VaultRegistry::open(&f.app, &f.root);
        assert_eq!(saved(&reg, &f, MB), vec![1]);
        let g = guard(&reg.conn);
        let conn = g.as_ref().unwrap();
        let version: String = conn.query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0)).unwrap();
        assert_eq!(version, "2");
        let flags: String = conn.query_row("SELECT flags FROM files WHERE uid = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(flags, "S");
    }
}
