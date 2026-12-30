//! `<dir>/mobile.db`: the mail cache (rebuildable from the server) beside user data the server
//! cannot give back (accounts, drafts, the outbox, settings). A corrupt file is still deleted and
//! recreated, but from schema 3 on a version change is a forward step that keeps every table. A
//! file from a NEWER build is left byte-for-byte alone and `open` refuses.
//!
//! One writer connection (writes go through `BEGIN IMMEDIATE`, as `app_db::in_txn` does) and a
//! small pool of read-only connections, so a list read never queues behind a write. The sync
//! worker thread shares the same state ([`Shared`]) through an `Arc`.

use crate::events::EventSink;
use crate::secrets::SecretStore;
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

pub const DB_FILE: &str = "mobile.db";
pub const SCHEMA_VERSION: u32 = 16;
const READERS: usize = 2;
/// The longest a bulk writer waits for waiting taps to go first ([`Shared::let_writers_in`]).
const LET_IN_MAX: std::time::Duration = std::time::Duration::from_millis(20);

/// Schema 2, frozen: a new file is built as schema 2 plus every forward step, so it cannot drift
/// from a migrated one. Version 1 was the list-only prototype and held nothing the server cannot
/// give back, so a v1 file is dropped and rebuilt rather than migrated.
const SCHEMA_V2: &str = "
CREATE TABLE accounts (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  display_name TEXT NOT NULL,
  imap_host    TEXT NOT NULL,
  imap_port    INTEGER NOT NULL,
  security     TEXT NOT NULL,
  created_ms   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE UNIQUE INDEX accounts_by_email ON accounts (email COLLATE NOCASE);
CREATE TABLE folders (
  account_id  TEXT NOT NULL,
  path        TEXT NOT NULL,
  name        TEXT NOT NULL,
  special_use TEXT,
  delimiter   TEXT,
  noselect    INTEGER NOT NULL DEFAULT 0,
  uid_validity INTEGER,
  uid_next    INTEGER,
  unseen      INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  synced_ms   INTEGER,
  PRIMARY KEY (account_id, path)
) WITHOUT ROWID;
CREATE TABLE messages (
  account_id      TEXT NOT NULL,
  folder          TEXT NOT NULL,
  uid             INTEGER NOT NULL,
  subject         TEXT NOT NULL,
  from_name       TEXT NOT NULL,
  from_address    TEXT NOT NULL,
  date_ms         INTEGER NOT NULL,
  snippet         TEXT NOT NULL,
  seen            INTEGER NOT NULL,
  flagged         INTEGER NOT NULL,
  has_attachments INTEGER NOT NULL,
  message_id      TEXT NOT NULL DEFAULT '',
  to_json         TEXT NOT NULL DEFAULT '[]',
  size            INTEGER NOT NULL DEFAULT 0,
  local_seen      INTEGER,
  local_flagged   INTEGER,
  local_deleted   INTEGER,
  list_gen        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, folder, uid)
) WITHOUT ROWID;
CREATE INDEX messages_by_date ON messages (account_id, folder, date_ms DESC, uid DESC);
CREATE TABLE bodies (
  account_id     TEXT NOT NULL,
  folder         TEXT NOT NULL,
  uid            INTEGER NOT NULL,
  html           TEXT,
  text           TEXT,
  parts_json     TEXT,
  bytes          INTEGER NOT NULL DEFAULT 0,
  last_access_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, folder, uid)
) WITHOUT ROWID;
CREATE TABLE attachments (
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  uid        INTEGER NOT NULL,
  section    TEXT NOT NULL,
  filename   TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL DEFAULT 0,
  content_id TEXT,
  encoding   TEXT,
  PRIMARY KEY (account_id, folder, uid, section)
) WITHOUT ROWID;
CREATE TABLE pending_actions (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  uids_json  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  arg        TEXT,
  state      TEXT NOT NULL DEFAULT 'queued',
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_ms INTEGER NOT NULL
);
";

/// Schema 2 to 3: the account model for more than IMAP passwords, and the per-account tables of
/// Graph/JMAP ids, compose, notifications and delta sync. `kind` is `imap|graph|jmap`, `auth`
/// `password|oauth2|bearer`, `provider` `google|microsoft` or NULL. `remote_ids` gives a Graph or
/// JMAP message a local u32 uid (`uid_seq` hands them out); `sync_state.token` is a Graph delta
/// link or a JMAP state string. The secret itself is never here (`crate::secrets`).
const V2_TO_V3: &str = "
ALTER TABLE accounts ADD COLUMN kind TEXT NOT NULL DEFAULT 'imap';
ALTER TABLE accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'password';
ALTER TABLE accounts ADD COLUMN provider TEXT;
ALTER TABLE accounts ADD COLUMN smtp_host TEXT;
ALTER TABLE accounts ADD COLUMN smtp_port INTEGER;
ALTER TABLE accounts ADD COLUMN smtp_security TEXT;
ALTER TABLE accounts ADD COLUMN jmap_url TEXT;
ALTER TABLE accounts ADD COLUMN needs_auth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN thread_json TEXT NOT NULL DEFAULT '{}';
CREATE TABLE remote_ids (
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  uid        INTEGER NOT NULL,
  remote_id  TEXT NOT NULL,
  PRIMARY KEY (account_id, folder, uid),
  UNIQUE (account_id, remote_id)
) WITHOUT ROWID;
CREATE TABLE uid_seq (
  account_id TEXT PRIMARY KEY,
  next       INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE outbox (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  message_id TEXT,
  draft_json TEXT NOT NULL,
  state      TEXT NOT NULL CHECK(state IN ('queued','sending','sent','failed','uncertain')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE drafts (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  json       TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT
) WITHOUT ROWID;
CREATE TABLE notify_state (
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  last_uid   INTEGER NOT NULL,
  PRIMARY KEY (account_id, folder)
) WITHOUT ROWID;
CREATE TABLE sync_state (
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  token      TEXT,
  PRIMARY KEY (account_id, folder)
) WITHOUT ROWID;
";

/// Schema 3 to 4: what the background run needs to never notify a message twice. `notify_state`
/// gains the folder generation its watermark belongs to (a new UIDVALIDITY takes a new baseline)
/// and when the baseline was taken (mail that arrived before it is never news). `notified` holds
/// the identity (Message-ID, else the remote id) of every message a run notified, per account,
/// pruned after 30 days: a message that comes back under a new uid is not notified again.
const V3_TO_V4: &str = "
ALTER TABLE notify_state ADD COLUMN uid_validity INTEGER;
ALTER TABLE notify_state ADD COLUMN since_ms INTEGER;
CREATE TABLE notified (
  account_id TEXT NOT NULL,
  key        TEXT NOT NULL,
  ms         INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
) WITHOUT ROWID;
";

/// Schema 4 to 5: the earliest time a queued outbox row may be sent (`not_before_ms`, unix ms;
/// `0` is now), core's `OutboxStore` wait: a retry's backoff that survives a restart, and Plan 4's
/// send-later time.
const V4_TO_V5: &str = "
ALTER TABLE outbox ADD COLUMN not_before_ms INTEGER NOT NULL DEFAULT 0;
";

/// Schema 5 to 6, Plan 4's one step. `messages.out_of_window_ms`: NULL for a row the 90-day sync
/// window holds; else when a server search stored it or the user last opened it (unix ms).
/// `outbox.scheduled_ms`: set when the user scheduled the send (a send-later row, not a retry
/// wait). The step also creates `follow_ups` with core's DDL (`app_db::follow_up::TABLE_SQL`, run
/// beside this text in the same transaction: a `const` cannot be spliced into this literal).
const V5_TO_V6: &str = "
ALTER TABLE messages ADD COLUMN out_of_window_ms INTEGER;
ALTER TABLE outbox ADD COLUMN scheduled_ms INTEGER;
";

/// Schema 6 to 7: an account's color (`#rrggbb`) and list position (`sort_order`) as the desktop
/// had them, set by an import from the computer. NULL for an account added on the phone: it lists
/// after the positioned ones, oldest first.
const V6_TO_V7: &str = "
ALTER TABLE accounts ADD COLUMN color TEXT;
ALTER TABLE accounts ADD COLUMN sort_order INTEGER;
";

/// Schema 7 to 8, full offline (`offline.rs`). `folders.full_from_ms`: the start of the window
/// the folder's last completed full pass listed (NULL: none completed since this step), so a wider
/// window (the user's choice, Premium coming back) or a pass cut part way takes the folder's full
/// pass again. `body_retry`: a body a download fetched and could not keep (the server cut it
/// short, the attachments could not be listed, the uid was gone) waits until `next_ms` before it
/// is asked for again, the wait doubling with each attempt.
const V7_TO_V8: &str = "
ALTER TABLE folders ADD COLUMN full_from_ms INTEGER;
CREATE TABLE body_retry (
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  uid        INTEGER NOT NULL,
  attempts   INTEGER NOT NULL,
  next_ms    INTEGER NOT NULL,
  PRIMARY KEY (account_id, folder, uid)
) WITHOUT ROWID;
";

/// Schema 8 to 9, unsubscribe (`unsubscribe.rs`): a message's `List-Unsubscribe`,
/// `List-Unsubscribe-Post` and `Authentication-Results` as one JSON object, NULL when it has no
/// List-Unsubscribe (and for every row synced before this step).
const V8_TO_V9: &str = "
ALTER TABLE messages ADD COLUMN unsub_json TEXT;
";

/// Schema 9 to 10, the server's answered flag (`\Answered`, JMAP `$answered`; Graph has none) on
/// each row, so a saved view's "answered" condition (desktop's "Needs reply" starter) narrows on
/// the phone as on desktop. Every row starts unanswered; the next pass reads every held row's
/// flags and writes the ones that differ. IMAP's pass reads them all anyway; a JMAP folder's
/// stored state would read only what changed since, so it is dropped (the send limits are kept)
/// and that pass reads them all too.
const V9_TO_V10: &str = "
ALTER TABLE messages ADD COLUMN answered INTEGER NOT NULL DEFAULT 0;
DELETE FROM sync_state WHERE folder <> '#limits' AND account_id IN (SELECT id FROM accounts WHERE kind = 'jmap');
";

/// Schema 12 to 13, the rows an action changed that no sync has confirmed yet, by folder: the folder
/// list corrects the server's unread counts by them (`sync::folders_list`). Few rows, so a small
/// index beside a table whose rows are wide. A read mark the server already has (nothing journaled
/// names it) goes into `seen`, as a settled action's now does (`actions::record`).
const V12_TO_V13: &str = "
CREATE INDEX IF NOT EXISTS messages_overridden ON messages (account_id, folder)
  WHERE local_seen IS NOT NULL OR local_deleted IS NOT NULL;
UPDATE messages SET seen = local_seen
 WHERE local_seen IS NOT NULL AND local_seen <> seen
   AND NOT EXISTS (SELECT 1 FROM pending_actions p, json_each(p.uids_json) j
                   WHERE p.account_id = messages.account_id AND p.folder = messages.folder AND j.value = messages.uid);
";

/// Schema 13 to 14, the message's own id at Gmail (`X-GM-MSGID`): one in every label, and another
/// for a replica a sender mails again. Read by the sync (`sync::fill_message_ids`); NULL until
/// then, and on every other server.
const V13_TO_V14: &str = "
ALTER TABLE messages ADD COLUMN gm_msgid TEXT;
CREATE INDEX IF NOT EXISTS messages_gm_msgid ON messages (account_id, gm_msgid) WHERE gm_msgid IS NOT NULL;
";

/// Schema 14 to 15, which folders had flags changed elsewhere: `modseq` is the HIGHESTMODSEQ last
/// seen (IMAP), `flags_due` a folder whose rows wait for the server's flags (`sync::due_pass`).
/// Every folder synced before is due once: its flags may be behind and no count will say so.
const V14_TO_V15: &str = "
ALTER TABLE folders ADD COLUMN modseq INTEGER;
ALTER TABLE folders ADD COLUMN flags_due INTEGER NOT NULL DEFAULT 0;
UPDATE folders SET flags_due = 1 WHERE synced_ms IS NOT NULL;
";

/// Schema 15 to 16: the user name a JMAP account signs in with, when it is not the address.
const V15_TO_V16: &str = "ALTER TABLE accounts ADD COLUMN login TEXT;";

/// Every table any schema version created; a rebuild drops them all (their indexes go with them).
const ALL_TABLES: &[&str] = &[
    "archived",
    "contacts",
    "message_addr",
    "body_retry",
    "follow_ups",
    "notified",
    "sync_state",
    "notify_state",
    "settings",
    "drafts",
    "outbox",
    "uid_seq",
    "remote_ids",
    "pending_actions",
    "attachments",
    "bodies",
    "messages",
    "folders",
    "accounts",
];

/// The tables that hold one account's rows, keyed by `account_id`; removing the account empties
/// them. `accounts` (keyed by `id`) and `settings` (global) are not in it.
pub(crate) const PER_ACCOUNT_TABLES: &[&str] = &[
    "archived",
    "pending_actions",
    "contacts",
    "message_addr",
    "attachments",
    "bodies",
    "messages",
    "folders",
    "remote_ids",
    "uid_seq",
    "outbox",
    "drafts",
    "notify_state",
    "notified",
    "sync_state",
    "follow_ups",
    "body_retry",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    /// The file was written by a newer build. Nothing was modified.
    NewerSchema { found: u32, supported: u32 },
    Io(String),
    Db(String),
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EngineError::NewerSchema { found, supported } => {
                write!(f, "mobile.db schema {found} is newer than supported {supported}")
            }
            EngineError::Io(m) => write!(f, "io: {m}"),
            EngineError::Db(m) => write!(f, "db: {m}"),
        }
    }
}

impl std::error::Error for EngineError {}

type LogSink = Box<dyn Fn(&str) + Send + Sync>;

pub struct Engine {
    shared: Arc<Shared>,
    /// Rebuildable files (message bodies, attachments) live here, never in `mobile.db`.
    cache_dir: PathBuf,
    sync: crate::sync::Worker,
    /// Sends the outbox (`outbox.rs`).
    outbox: crate::outbox::Outbox,
    /// Attachment downloads into `<cache_dir>/att`.
    attachments: crate::attachments::Attachments,
    /// New mail while the app is open: the foreground account's listener (`live.rs`).
    live: crate::live::Live,
    /// Downloads the offline window while the app is in front (`offline.rs`).
    downloader: crate::offline::Downloader,
    /// `open` found a journal or queued sends: replay starts once the shell can hear its results, when the event
    /// sink is installed or the first RPC arrives, whichever is first.
    startup_replay: AtomicBool,
    /// Lists kept mail no row names (`archive::start`).
    adopter: Option<std::thread::JoinHandle<()>>,
}

/// The WAL's checkpoints, on their own background thread (`mv-engine-ckpt`): the writer has
/// `wal_autocheckpoint` off, so no commit (a tap's least of all) pays for copying the WAL into
/// the file and syncing it. Woken by every committed write, it lets writes gather for
/// [`CKPT_SETTLE`], then runs a PASSIVE checkpoint on a connection of its own, opened for that
/// one checkpoint and closed after it: PASSIVE takes no lock a writer or reader waits on (a commit
/// goes on appending to the WAL meanwhile), and copies what no open read still needs. With no
/// connection held between runs, the engine's last close still checkpoints the rest.
///
/// SQLite starts the log over only when a write begins after a checkpoint copied ALL of it and no
/// read is still inside the log, and it never shrinks the file by itself. With the downloader
/// writing and taps and list reads beside it, that moment came by luck (measured on Windows: the
/// log ran to 26,000 pages before one restart) and the file stayed at its largest, 107 MB for a
/// 72 MB download. So the writer has a `journal_size_limit` ([`WAL_SIZE_LIMIT`]), which cuts the
/// file at the first commit after a restart, and once the log passes [`CATCH_UP_FRAMES`] the
/// checkpointer catches up: bulk writers ([`Shared::bulk_gate`], before each unit of the
/// downloader and of a sync pass) wait for it (at most [`BULK_WAIT_MAX`]) while it checkpoints
/// without the settle delay until the log starts over. Taps never wait on a checkpoint. With the
/// whole log copied and no commit since, a TRUNCATE that waits on no reader empties the file; it
/// holds the writer, so a tap may wait behind it as behind any short write (nothing is left to
/// copy, so it only cuts the file).
pub(crate) struct Checkpointer {
    state: Mutex<CkptState>,
    /// Wakes the checkpoint thread.
    cv: std::sync::Condvar,
    /// Wakes bulk writers waiting for a catch-up to end.
    caught_up: std::sync::Condvar,
    /// The thread, joined when the engine drops: a checkpoint in flight keeps `mobile.db` open,
    /// which Windows would not let a caller remove or rewrite.
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

#[derive(Default)]
struct CkptState {
    /// Committed writes so far.
    writes: u64,
    stopping: bool,
    /// The log passed [`CATCH_UP_FRAMES`] and is not all in the file yet: bulk writers wait.
    catching_up: bool,
}

/// How long the checkpointer lets writes gather before it runs: at most one checkpoint (one
/// sync of the file) a second while the downloader writes, about as often as SQLite's own
/// 1000-page trigger would fire for its bodies.
const CKPT_SETTLE: std::time::Duration = std::time::Duration::from_secs(1);
/// The log size (pages, 4 KiB each: about 16 MB) past which the checkpointer catches up. A
/// downloader adds about 14 MB a second on a desktop (Windows, mock server), so the file peaks
/// near 32 MB before bulk writers wait.
const CATCH_UP_FRAMES: i64 = 4096;
/// Between two catch-up checkpoints: what taps wrote meanwhile is a few pages.
const CATCH_UP_PAUSE: std::time::Duration = std::time::Duration::from_millis(20);
/// The longest a bulk writer waits for a catch-up; then it goes on regardless.
const BULK_WAIT_MAX: std::time::Duration = std::time::Duration::from_secs(2);
/// The writer's `journal_size_limit`: what a WAL file is cut back to when the log starts over.
const WAL_SIZE_LIMIT: u64 = 4 * 1024 * 1024;
/// The writer's busy wait (another process, or a checkpoint's brief lock).
const WRITER_BUSY: std::time::Duration = std::time::Duration::from_secs(5);

impl Checkpointer {
    fn new() -> Arc<Checkpointer> {
        Arc::new(Checkpointer {
            state: Mutex::new(CkptState::default()),
            cv: std::sync::Condvar::new(),
            caught_up: std::sync::Condvar::new(),
            thread: Mutex::new(None),
        })
    }

    /// Starts the thread; with none (the spawn failed), the writer's commits checkpoint as
    /// SQLite does by default, rather than never.
    fn start(shared: &Arc<Shared>) {
        let c = Arc::clone(&shared.ckpt);
        let (me, weak, path) = (Arc::clone(&c), Arc::downgrade(shared), shared.path.clone());
        match std::thread::Builder::new().name("mv-engine-ckpt".into()).spawn(move || me.run(&path, &weak)) {
            Ok(handle) => *lock(&c.thread) = Some(handle),
            Err(e) => {
                eprintln!("[db] checkpoint thread: {e}");
                c.stop();
                if let Err(e) = lock(&shared.writer).execute_batch("PRAGMA wal_autocheckpoint = 1000;") {
                    eprintln!("[db] wal_autocheckpoint: {e}");
                }
            }
        }
    }

    /// Stops the thread and waits for it (at most the checkpoint in flight).
    fn stop_and_join(&self) {
        self.stop();
        if let Some(handle) = lock(&self.thread).take() {
            let _ = handle.join();
        }
    }

    fn wrote(&self) {
        let mut g = lock(&self.state);
        g.writes = g.writes.wrapping_add(1);
        self.cv.notify_all();
    }

    fn stop(&self) {
        lock(&self.state).stopping = true;
        self.cv.notify_all();
        self.caught_up.notify_all();
    }

    fn set_catching_up(&self, on: bool) {
        let mut g = lock(&self.state);
        g.catching_up = on;
        if !on {
            self.caught_up.notify_all();
        }
    }

    /// Waits while a catch-up runs, at most [`BULK_WAIT_MAX`].
    fn wait_caught_up(&self) {
        let until = std::time::Instant::now() + BULK_WAIT_MAX;
        let mut g = lock(&self.state);
        while g.catching_up && !g.stopping {
            let left = until.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break;
            }
            g = self.caught_up.wait_timeout(g, left).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    fn run(&self, path: &Path, shared: &std::sync::Weak<Shared>) {
        crate::sync::background_qos();
        let mut seen = 0u64;
        // The last checkpoint left work (part of the log, or a file past the limit) and no write
        // may come to wake the thread: it looks again after a settle.
        let mut retry = false;
        // When the catch-up in progress began.
        let mut since: Option<std::time::Instant> = None;
        // The log size that starts the next catch-up: one that gave up waits for the log to
        // double. Taps that never let it start over also fill it (back to back, CATCH_UP_FRAMES
        // in a second): a wait per CATCH_UP_FRAMES held the downloader 30 s of a 52 s download.
        let mut arm_at = CATCH_UP_FRAMES;
        loop {
            let catching = {
                let mut g = lock(&self.state);
                while g.writes == seen && !g.stopping && !g.catching_up {
                    if retry {
                        g = self.cv.wait_timeout(g, CKPT_SETTLE).unwrap_or_else(|p| p.into_inner()).0;
                        break;
                    }
                    g = self.cv.wait(g).unwrap_or_else(|p| p.into_inner());
                }
                if g.stopping {
                    return;
                }
                g.catching_up
            };
            // Let the burst settle: one checkpoint for many commits. A catch-up only pauses.
            {
                let g = lock(&self.state);
                let wait = if catching { CATCH_UP_PAUSE } else { CKPT_SETTLE };
                let (g, _) = self.cv.wait_timeout_while(g, wait, |s| !s.stopping).unwrap_or_else(|p| p.into_inner());
                if g.stopping {
                    return;
                }
                seen = g.writes;
            }
            let (log, done) = match checkpoint(path) {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("[db] checkpoint: {e}");
                    self.set_catching_up(false);
                    retry = false;
                    continue;
                }
            };
            // The whole log is in the file: with no commit since, empty the file now.
            let emptied = done >= log && wal_len(path) > WAL_SIZE_LIMIT && self.truncate(shared, seen);
            if emptied || log < CATCH_UP_FRAMES {
                // A short log (it started over, or never grew): bulk writers go on.
                self.set_catching_up(false);
                since = None;
                arm_at = CATCH_UP_FRAMES;
            } else if !catching {
                if log >= arm_at {
                    since = Some(std::time::Instant::now());
                    self.set_catching_up(true);
                }
            } else if since.is_some_and(|t| t.elapsed() >= BULK_WAIT_MAX) {
                // Taps or reads keep the log from starting over (each checkpoint ends with their
                // newest pages still ahead of it): bulk writers stopped waiting by now and the
                // downloader goes on; the next catch-up comes once the log has doubled.
                self.set_catching_up(false);
                since = None;
                arm_at = log * 2;
            }
            // Copied in full but not started over yet: once SQLite can, the next commit restarts
            // the log, and `journal_size_limit` cuts the file.
            retry = done < log || (!emptied && wal_len(path) > WAL_SIZE_LIMIT);
        }
    }

    /// Empties the WAL file when no commit came since the checkpoint that copied the whole log
    /// (`seen` writes): nothing is left to copy, so this holds the writer only while SQLite checks
    /// that no reader still reads the log and cuts the file, and never while a write holds it. A
    /// reader in the log makes it give up at once (no busy wait). True when the file was emptied.
    fn truncate(&self, shared: &std::sync::Weak<Shared>, seen: u64) -> bool {
        let Some(shared) = shared.upgrade() else { return false };
        let w = match shared.writer.try_lock() {
            Ok(w) => w,
            Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return false,
        };
        // Commits bump the count under the writer: with it held, the count is final.
        if lock(&self.state).writes != seen {
            return false;
        }
        let busy = w
            .busy_timeout(std::time::Duration::ZERO)
            .and_then(|()| w.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get::<_, i64>(0)));
        if let Err(e) = w.busy_timeout(WRITER_BUSY) {
            eprintln!("[db] writer busy_timeout: {e}");
        }
        match busy {
            Ok(busy) => busy == 0,
            Err(e) => {
                eprintln!("[db] truncating the WAL: {e}");
                false
            }
        }
    }
}

/// The WAL file's length (0 when there is none).
fn wal_len(path: &Path) -> u64 {
    let mut s = path.as_os_str().to_owned();
    s.push("-wal");
    std::fs::metadata(PathBuf::from(s)).map(|m| m.len()).unwrap_or(0)
}

/// One PASSIVE checkpoint of `path` on a connection opened for it: the log's size and how much of
/// it is now in the file, in pages.
fn checkpoint(path: &Path) -> rusqlite::Result<(i64, i64)> {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    c.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| Ok((r.get(1)?, r.get(2)?)))
}

/// What the RPC threads and the sync worker thread both use.
pub(crate) struct Shared {
    path: PathBuf,
    /// Declared before `writer`, so they close first: the last connection to close checkpoints
    /// the WAL into the file, and a read-only one cannot (the index worker reads through them).
    readers: Mutex<Vec<Connection>>,
    writer: Mutex<Connection>,
    /// Checkpoints the WAL off every caller's path; told after each committed write.
    ckpt: Arc<Checkpointer>,
    /// Account secrets. Never copied into `mobile.db`, a log line or an event.
    secrets: Arc<dyn SecretStore>,
    /// Where the engine's own log lines go. The shell installs its platform logger (unified log on
    /// iOS, logcat on Android); app stdout reaches neither, so stderr is only the fallback.
    log_sink: OnceLock<LogSink>,
    event_sink: OnceLock<EventSink>,
    /// Each folder's list generation, `(account_id, folder)` -> gen. Seeded from the highest
    /// `messages.list_gen` of the folder on first use and bumped by every sync pass that changed
    /// the folder (a pass that only removes rows too, which no row can record).
    list_gens: Mutex<HashMap<(String, String), i64>>,
    /// Set when the `Engine` is dropped; the sync worker stops at its next batch.
    closing: AtomicBool,
    /// Taps ([`as_tap`]) waiting for the writer: a bulk writer lets them in between its units
    /// ([`Shared::let_writers_in`]). Other bulk writers are not counted: two would pause for each
    /// other at every unit.
    taps_waiting: std::sync::atomic::AtomicUsize,
    /// Rebuildable files (`Engine::open`'s `cache_dir`).
    pub(crate) cache_dir: PathBuf,
    /// Per folder `(account_id, folder)`: how many actions have settled there, and how many
    /// consecutive sync passes completed since the last one without another settling meanwhile.
    /// Sync clears an override the server disagrees with only on the second such pass (`sync.rs`).
    settles: Mutex<HashMap<(String, String), Settles>>,
    /// OAuth sign-in flows, the loopback listener and token refreshes (`oauth.rs`).
    pub(crate) oauth: crate::oauth::OAuth,
    /// Network Activity's store (`net_activity.rs`): core's `net_log` in `<data_dir>/core/app.db`,
    /// shared by every live engine of this data dir. The unsubscribe history lives there too.
    pub(crate) net_log: Arc<mailvault_core::net_log::NetLog>,
    /// JMAP sessions, one per account (`backend::jmap`).
    pub(crate) jmap: crate::backend::jmap::Sessions,
    /// Bumped each time an account is parked (`needs_auth = 1`): a live listener reads it on
    /// every stop check and reads the database only when it moved.
    pub(crate) parks: std::sync::atomic::AtomicU64,
    /// Background runs whose mail was returned and not committed yet (`background.rs`).
    pub(crate) background: crate::background::Pending,
    /// `search.db`'s one connection and the index worker (`search.rs`).
    pub(crate) search: crate::search::Search,
    /// The cached Premium answer and the clock guard (`premium.rs`).
    pub(crate) premium: crate::premium::Premium,
    /// The follow-up reminders' worker (`followup.rs`).
    pub(crate) followup: crate::followup::Worker,
    /// The network the shell reported, offline attachments' place, the downloader's wake-up
    /// (`offline.rs`).
    pub(crate) offline: crate::offline::State,
    /// Each folder's conversations, for the threaded list (`threads.rs`).
    pub(crate) threads: crate::threads::Cache,
    /// Hide view mail: the picked views' messages the folder lists leave out (`views.rs`
    /// `set_hidden`); `None` while the hide is off.
    pub(crate) view_hide: Mutex<Option<Arc<crate::views::Hidden>>>,
    /// The log file Settings > Logs reads (`logs.rs`), shared by every live engine of this data
    /// dir so they write one file at one detail.
    pub(crate) logs: Arc<crate::logs::Logs>,
    /// Counts reads of stored secrets for the audit lines (`read_secret`).
    audit: mailvault_core::credential_audit::Tally,
    /// The accounts whose live listener has connected since the engine opened: the first connect
    /// is the launch, whose INBOX catch-up `refreshOnLaunch` off skips (`live.rs`).
    pub(crate) launched: Mutex<std::collections::HashSet<String>>,
    /// Held from reading the OpenPGP keys' secret store entry through writing it back
    /// (`pgp.rs`), so overlapping imports and removals never lose a key.
    pub(crate) pgp_keys: Mutex<()>,
    /// Data usage: when the byte counters were last kept (`usage.rs`).
    pub(crate) usage: crate::usage::State,
    /// The core `app.db` the tags live in (`tags.rs`), on a connection of its own.
    pub(crate) app_db: crate::tags::AppDb,
    /// The auto-tag worker's wake-ups, queued backfills and back-offs (`auto_tags.rs`).
    pub(crate) auto_tags: crate::auto_tags::State,
    /// The journal's replay worker (`actions.rs`); here so a worker that journals an action of its
    /// own (the outbox, after a reply went out) can wake it.
    pub(crate) replay: crate::actions::Replay,
    /// The people store's connection, reading the mail's address index (`people.rs`).
    pub(crate) people: crate::people::People,
    /// Unit tests: the most rows any one write transaction changed.
    #[cfg(test)]
    max_txn_rows: std::sync::atomic::AtomicU64,
    /// Unit tests: the body cache cap, in place of [`crate::body::CACHE_CAP`].
    #[cfg(test)]
    pub(crate) body_cap: std::sync::atomic::AtomicU64,
}

/// A folder's settled-action count and the clean sync passes since the last settle.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(crate) struct Settles {
    pub(crate) settled: u64,
    pub(crate) clean_passes: u32,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn is_corrupt(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(ErrorCode::NotADatabase) | Some(ErrorCode::DatabaseCorrupt)
    )
}

enum OpenFail {
    Corrupt,
    Fatal(EngineError),
}

impl From<rusqlite::Error> for OpenFail {
    fn from(e: rusqlite::Error) -> Self {
        if is_corrupt(&e) {
            OpenFail::Corrupt
        } else {
            OpenFail::Fatal(EngineError::Db(e.to_string()))
        }
    }
}

/// Process-wide SQLite setup, once, before the engine's first connection: the code of turning
/// memory statistics off (`Engine::open` logs a refusal), and whether the functions are in.
///
/// Memory statistics off: with them on, every allocation takes one global mutex, and the address
/// index triggers (`contacts::v10_to_v11`) allocate for each address, so sync's writes and every
/// other thread's SQLite work queue on it (measured: a 25-message write held the writer 50 to 80
/// ms beside other engines, 3 to 4 ms without). Nothing here reads the statistics. Too late once
/// SQLite has started (another connection opened first): then it is refused and nothing changes.
///
/// Then core's address rules as SQL functions (`contacts::sql_functions`) on every connection
/// opened from now on, as an auto extension: the triggers call them, whichever connection writes
/// `messages` (the writer, a second engine of the same dir, a test's own).
fn sqlite_setup() -> &'static (std::ffi::c_int, Result<(), String>) {
    static SETUP: OnceLock<(std::ffi::c_int, Result<(), String>)> = OnceLock::new();
    SETUP.get_or_init(|| {
        // SAFETY: `sqlite3_config` before `sqlite3_initialize` is how SQLite is configured; after
        // it the call only returns SQLITE_MISUSE. First: registering below initializes SQLite.
        let memstatus = unsafe { rusqlite::ffi::sqlite3_config(rusqlite::ffi::SQLITE_CONFIG_MEMSTATUS, 0 as std::ffi::c_int) };
        unsafe extern "C" fn init(
            db: *mut rusqlite::ffi::sqlite3,
            err: *mut *mut std::ffi::c_char,
            _: *const rusqlite::ffi::sqlite3_api_routines,
        ) -> std::ffi::c_int {
            // SAFETY: SQLite calls this with a connection it just opened; `sql_functions` only
            // adds functions to it.
            unsafe { rusqlite::auto_extension::init_auto_extension(db, err, crate::contacts::sql_functions) }
        }
        // SAFETY: `init` neither opens nor closes a database, nor touches the extension list.
        let functions = unsafe { rusqlite::auto_extension::register_auto_extension(init) }.map_err(|e| e.to_string());
        (memstatus, functions)
    })
}

fn read_conn(path: &Path) -> rusqlite::Result<Connection> {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    Ok(c)
}

thread_local! {
    /// Set while this thread answers an RPC ([`as_tap`]).
    static TAP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f` as a tap, the person waiting on it: its writes go before a bulk writer's next unit
/// ([`Shared::let_writers_in`]). `Engine::rpc` runs every call so.
pub(crate) fn as_tap<T>(f: impl FnOnce() -> T) -> T {
    let was = TAP.replace(true);
    let out = f();
    TAP.set(was);
    out
}

/// The database half of an open engine; `Engine::open` adds the directories and the secret store.
struct Db {
    path: PathBuf,
    writer: Connection,
    readers: Vec<Connection>,
}

/// [`try_open`], then what the last run left: whether its journal holds actions and its outbox
/// queued sends. Corruption found by either rebuilds like any other.
fn open_store(path: &Path, rebuilt: bool) -> Result<(Db, bool, bool), OpenFail> {
    let db = try_open(path, rebuilt)?;
    // A journal left by the last run replays without waiting for the first action. Asked on the
    // writer: a pooled reader that has read keeps a shared lock on the WAL index, which stops
    // the last close from checkpointing.
    let journal: bool = db.writer.query_row("SELECT EXISTS(SELECT 1 FROM pending_actions)", [], |r| r.get(0))?;
    // A send that was on the wire when the engine died may have gone out: `uncertain`.
    let queued = crate::outbox::on_open(&db.writer, crate::compose::now_ms())?;
    Ok((db, journal, queued))
}

/// `rebuilt`: the file was just removed because it was corrupt, so the store being created belongs
/// to an existing install, not a new one (see `seed_settings_advanced`).
fn try_open(path: &Path, rebuilt: bool) -> Result<Db, OpenFail> {
    let w = Connection::open(path)?;
    w.busy_timeout(WRITER_BUSY)?;
    // Version first, before any pragma that rewrites the header (journal_mode=WAL does): a newer
    // file must come out of this untouched. A garbage file fails right here with NOTADB.
    let found: u32 = w.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if found > SCHEMA_VERSION {
        return Err(OpenFail::Fatal(EngineError::NewerSchema { found, supported: SCHEMA_VERSION }));
    }
    let mode: String = w.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(OpenFail::Fatal(EngineError::Db(format!("journal_mode is {mode}, not wal"))));
    }
    w.execute_batch("PRAGMA synchronous = NORMAL;")?;
    // No checkpoint on commit: SQLite runs one inside whichever commit takes the WAL past 1000
    // pages, and with the downloader writing bodies that is often a tap's (`actions.apply`
    // measured 57 to 82 ms on Windows, the writer held throughout). [`Checkpointer`] runs them on
    // its own thread instead.
    w.execute_batch("PRAGMA wal_autocheckpoint = 0;")?;
    // A log that starts over leaves the file at its largest unless cut: the first commit after a
    // restart cuts it back to this (`Checkpointer`).
    let _: i64 = w.query_row(&format!("PRAGMA journal_size_limit = {WAL_SIZE_LIMIT}"), [], |r| r.get(0))?;
    // Before any step: schema 11's backfill reads the column.
    if found >= 3 {
        repair_early_v3(&w)?;
    }
    if found < SCHEMA_VERSION {
        // One transaction for every step, so a crash leaves the old file. A new file (version 0)
        // or the v1 prototype is rebuilt from schema 2; from 2 on each step goes forward and keeps
        // what the tables hold.
        let tx = Transaction::new_unchecked(&w, TransactionBehavior::Immediate)?;
        if found < 2 {
            for t in ALL_TABLES {
                tx.execute_batch(&format!("DROP TABLE IF EXISTS {t};"))?;
            }
            tx.execute_batch(SCHEMA_V2)?;
        }
        if found < 3 {
            tx.execute_batch(V2_TO_V3)?;
        }
        if found < 4 {
            tx.execute_batch(V3_TO_V4)?;
        }
        if found < 5 {
            tx.execute_batch(V4_TO_V5)?;
        }
        if found < 6 {
            tx.execute_batch(V5_TO_V6)?;
            tx.execute_batch(mailvault_core::app_db::follow_up::TABLE_SQL)?;
        }
        if found < 7 {
            tx.execute_batch(V6_TO_V7)?;
        }
        if found < 8 {
            tx.execute_batch(V7_TO_V8)?;
        }
        if found < 9 {
            tx.execute_batch(V8_TO_V9)?;
        }
        if found < 10 {
            tx.execute_batch(V9_TO_V10)?;
        }
        if found < 11 {
            tx.execute_batch(&crate::contacts::v10_to_v11())?;
        }
        if found < 12 {
            tx.execute_batch(crate::archive::V11_TO_V12)?;
        }
        if found < 13 {
            tx.execute_batch(V12_TO_V13)?;
        }
        if found < 14 {
            tx.execute_batch(V13_TO_V14)?;
        }
        if found < 15 {
            tx.execute_batch(V14_TO_V15)?;
        }
        if found < 16 {
            tx.execute_batch(V15_TO_V16)?;
        }
        // In the same transaction, so a crash cannot leave a new store without it (a later open
        // would take it for one from before the setting). A new file (version 0) is a new install,
        // unless it replaces a corrupt one: Settings opens in Regular only on a new install.
        crate::settings::seed_settings_advanced(&tx, found == 0 && !rebuilt)?;
        tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
        tx.commit()?;
    } else {
        // A current store from before the setting keeps the full settings it had.
        crate::settings::seed_settings_advanced(&w, false)?;
    }
    // A header can be fine while a page is not: touch the table and the index.
    let _: i64 = w.query_row("SELECT count(*) FROM messages", [], |r| r.get(0))?;
    let _: i64 = w.query_row(
        "SELECT count(*) FROM (SELECT 1 FROM messages INDEXED BY messages_by_date LIMIT 1)",
        [],
        |r| r.get(0),
    )?;
    let mut readers = Vec::with_capacity(READERS);
    for _ in 0..READERS {
        readers.push(read_conn(path)?);
    }
    Ok(Db { path: path.to_path_buf(), writer: w, readers })
}

/// A v3 file written before `messages.thread_json` joined the v3 step (unreleased builds only)
/// gains the column, before any later step reads it; nothing else changes. The next sync fills it.
fn repair_early_v3(w: &Connection) -> rusqlite::Result<()> {
    let has: bool = w.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'thread_json')", [], |r| r.get(0))?;
    if !has {
        w.execute_batch("ALTER TABLE messages ADD COLUMN thread_json TEXT NOT NULL DEFAULT '{}';")?;
    }
    Ok(())
}

pub(crate) fn remove_db_files(path: &Path) -> Result<(), EngineError> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut s = path.as_os_str().to_owned();
        s.push(suffix);
        match std::fs::remove_file(PathBuf::from(s)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(EngineError::Io(e.to_string())),
        }
    }
    Ok(())
}

impl Engine {
    /// Opens `<data_dir>/mobile.db` (creating both directories as needed). `cache_dir` holds
    /// rebuildable files; `secrets` is the platform store account secrets go to.
    pub fn open(data_dir: &Path, cache_dir: &Path, secrets: Arc<dyn SecretStore>) -> Result<Engine, EngineError> {
        let setup = sqlite_setup();
        if let Err(e) = &setup.1 {
            return Err(EngineError::Db(format!("sqlite functions: {e}")));
        }
        std::fs::create_dir_all(data_dir).map_err(|e| EngineError::Io(e.to_string()))?;
        std::fs::create_dir_all(cache_dir).map_err(|e| EngineError::Io(e.to_string()))?;
        let path = data_dir.join(DB_FILE);
        let mut rebuilt = false;
        let (db, journal, queued) = match open_store(&path, false) {
            Ok(store) => store,
            Err(OpenFail::Fatal(e)) => return Err(e),
            Err(OpenFail::Corrupt) => {
                remove_db_files(&path)?;
                rebuilt = true;
                match open_store(&path, true) {
                    Ok(store) => store,
                    Err(OpenFail::Fatal(e)) => return Err(e),
                    Err(OpenFail::Corrupt) => return Err(EngineError::Db("mobile.db is corrupt after a rebuild".into())),
                }
            }
        };
        let ckpt = Checkpointer::new();
        let sync = crate::sync::Worker::default();
        let engine = Engine {
            shared: Arc::new(Shared {
                path: db.path,
                writer: Mutex::new(db.writer),
                readers: Mutex::new(db.readers),
                ckpt,
                secrets,
                audit: mailvault_core::credential_audit::Tally::new(),
                log_sink: OnceLock::new(),
                event_sink: OnceLock::new(),
                list_gens: Mutex::new(HashMap::new()),
                closing: AtomicBool::new(false),
                taps_waiting: std::sync::atomic::AtomicUsize::new(0),
                cache_dir: cache_dir.to_path_buf(),
                settles: Mutex::new(HashMap::new()),
                oauth: crate::oauth::OAuth::default(),
                net_log: crate::net_activity::open(data_dir),
                jmap: crate::backend::jmap::Sessions::default(),
                parks: std::sync::atomic::AtomicU64::new(0),
                background: crate::background::Pending::default(),
                search: crate::search::Search::default(),
                premium: crate::premium::Premium::default(),
                followup: crate::followup::Worker::default(),
                offline: crate::offline::State::default(),
                threads: crate::threads::Cache::default(),
                view_hide: Mutex::new(None),
                logs: crate::logs::shared(data_dir),
                launched: Mutex::new(std::collections::HashSet::new()),
                pgp_keys: Mutex::new(()),
                usage: crate::usage::State::default(),
                app_db: crate::tags::AppDb::new(data_dir),
                auto_tags: crate::auto_tags::State::default(),
                replay: crate::actions::Replay::new(sync.clone()),
                people: crate::people::People::default(),
                #[cfg(test)]
                max_txn_rows: std::sync::atomic::AtomicU64::new(0),
                #[cfg(test)]
                body_cap: std::sync::atomic::AtomicU64::new(crate::body::CACHE_CAP),
            }),
            attachments: crate::attachments::Attachments::open(cache_dir),
            cache_dir: cache_dir.to_path_buf(),
            sync,
            outbox: crate::outbox::Outbox::new(cache_dir),
            live: crate::live::Live::default(),
            downloader: crate::offline::Downloader::default(),
            startup_replay: AtomicBool::new(journal || queued),
            adopter: None,
        };
        let mut engine = engine;
        if setup.0 != rusqlite::ffi::SQLITE_OK {
            engine.shared.log(&format!("[db] SQLite kept its memory statistics on (code {}): it had started before the engine", setup.0));
        }
        Checkpointer::start(&engine.shared);
        let verbose = crate::logs::is_verbose(engine.setting(crate::logs::VERBOSITY).ok().flatten().as_deref());
        engine.shared.logs.open(data_dir, verbose);
        if rebuilt {
            engine.shared.log("[db] mobile.db was corrupt: deleted and rebuilt empty");
        }
        engine.shared.offline.set_data_dir(data_dir);
        crate::offline::sweep_orphans(&engine.shared);
        crate::transfer_export::sweep(&engine);
        crate::outbox::sweep(&engine.shared, cache_dir, crate::outbox::ORPHAN_AGE);
        crate::premium::load(&engine.shared);
        if let Err(e) = crate::body::drop_stale_graph_bodies(&engine.shared) {
            engine.shared.log(&format!("[body] dropping stale Graph bodies: {e}"));
        }
        // The index: opened here, filled by its own worker thread (rows it has not seen are
        // backfilled there, never on this path).
        crate::search::open(&engine.shared, data_dir, cache_dir);
        crate::search::start(&engine.shared);
        // Asleep until the first reminder's time (none: an hour at a time).
        crate::followup::start(&engine.shared);
        // The deleted-mail bin's retention sweep (`bin.rs`).
        crate::bin::start(&engine.shared);
        // The auto-tag rules' worker (`auto_tags.rs`).
        crate::auto_tags::start(&engine.shared);
        // Snooze's wake worker (`snooze.rs`).
        crate::snooze::start(&engine.shared);
        engine.adopter = crate::archive::start(&engine.shared);
        Ok(engine)
    }

    /// Starts the replay and the outbox `open` held back, once.
    pub(crate) fn start_startup_replay(&self) {
        if self.startup_replay.swap(false, Ordering::SeqCst) {
            self.shared.replay.wake(&self.shared, None);
            self.outbox.wake(&self.shared, None);
        }
    }

    pub(crate) fn shared(&self) -> &Arc<Shared> {
        &self.shared
    }

    pub(crate) fn sync_worker(&self) -> &crate::sync::Worker {
        &self.sync
    }

    pub(crate) fn replay(&self) -> &crate::actions::Replay {
        &self.shared.replay
    }

    pub(crate) fn outbox(&self) -> &crate::outbox::Outbox {
        &self.outbox
    }

    pub(crate) fn attachments(&self) -> &crate::attachments::Attachments {
        &self.attachments
    }

    pub(crate) fn live(&self) -> &crate::live::Live {
        &self.live
    }

    pub(crate) fn offline_downloader(&self) -> &crate::offline::Downloader {
        &self.downloader
    }

    /// Tests: the most bytes one attachment job has held in a buffer at once (a raw chunk in, or
    /// its decoded bytes out).
    #[doc(hidden)]
    pub fn attachment_peak_buffer(&self) -> u64 {
        self.attachments.peak_buffer()
    }

    /// The directory for rebuildable files the shell passed to `open`.
    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    /// The platform secret store the shell passed to `open`.
    pub fn secrets(&self) -> &dyn SecretStore {
        self.shared.secrets.as_ref()
    }

    /// A stored secret, read with an audit line (`Shared::read_secret`).
    pub(crate) fn read_secret(&self, entry: &str, item: &str, purpose: &str) -> Result<Option<String>, String> {
        self.shared.read_secret(entry, item, purpose)
    }

    /// Installs the sink for the engine's log lines. The first sink wins; returns false if one was
    /// already set.
    pub fn set_log_sink(&self, sink: impl Fn(&str) + Send + Sync + 'static) -> bool {
        self.shared.log_sink.set(Box::new(sink)).is_ok()
    }

    /// Installs the sink for engine events (`crate::events`): name and JSON payload. Called on the
    /// thread that produced the event (often the sync worker), with no engine lock held. The first
    /// sink wins; returns false if one was already set.
    pub fn set_event_sink(&self, sink: impl Fn(&str, Value) + Send + Sync + 'static) -> bool {
        let set = self.shared.event_sink.set(Box::new(sink)).is_ok();
        self.start_startup_replay();
        set
    }

    /// Tests: the replay backoff, in place of 5 s doubling to 5 min. `base` is the first delay
    /// after a failed attempt; each further failure doubles it up to `cap`.
    #[doc(hidden)]
    pub fn set_action_backoff(&self, base: std::time::Duration, cap: std::time::Duration) {
        self.shared.replay.set_backoff(base, cap);
    }

    /// Tests: the outbox's per-account backoff, in place of 5 s doubling to 5 min.
    #[doc(hidden)]
    pub fn set_outbox_backoff(&self, base: std::time::Duration, cap: std::time::Duration) {
        self.outbox.set_backoff(base, cap);
    }

    /// Tests: the open-time sweep of `<cache>/out`, for dirs at least `older_than` old.
    #[doc(hidden)]
    pub fn sweep_outgoing(&self, older_than: std::time::Duration) {
        crate::outbox::sweep(&self.shared, &self.cache_dir, older_than);
    }

    /// The `settings` value under `key`, `None` when unset. Never a secret.
    pub fn setting(&self, key: &str) -> Result<Option<String>, EngineError> {
        self.read(|c| {
            c.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get::<_, Option<String>>(0))
                .optional()
                .map(Option::flatten)
        })
    }

    /// Stores `value` under `key`, replacing what was there. Never a secret. The user's settings
    /// (`notifications`, `notificationPreview`, `language`, `onboardingComplete`) go through the
    /// same checks and side effects as `mobile.settings.set` (turning notifications on takes the
    /// background run's baseline).
    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), EngineError> {
        if crate::settings::is_internal(key) {
            return Err(EngineError::Db(format!("{key} is the engine's own")));
        }
        if let Some(r) = crate::settings::set_user_key(self, key, value) {
            return r;
        }
        self.write(|c| {
            c.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, value],
            )?;
            Ok(())
        })
    }

    /// Writes one line to the installed sink, or to stderr when none is set.
    #[cfg(feature = "perf-gate")]
    pub(crate) fn log(&self, line: &str) {
        self.shared.log(line)
    }

    /// Runs `f` inside `BEGIN IMMEDIATE` on the single writer connection.
    pub(crate) fn write<T>(&self, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, EngineError> {
        self.shared.write(f)
    }

    /// Runs `f` in one deferred read transaction on a pooled read-only connection.
    pub(crate) fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, EngineError> {
        self.shared.read(f)
    }

    /// Test seam: the writer's `wal_autocheckpoint`.
    #[cfg(test)]
    pub(crate) fn autocheckpoint_for_test(&self) -> i64 {
        lock(&self.shared.writer).query_row("PRAGMA wal_autocheckpoint", [], |r| r.get(0)).unwrap()
    }

    /// Test seam for `read_not_blocked_by_writer`: runs `f` inside a write transaction that stays
    /// open until `f` returns. Unit tests only, so no build of the crate (shipping or perf-gate)
    /// carries it.
    #[cfg(test)]
    fn hold_write_txn_for_test<T>(&self, f: impl FnOnce() -> T) -> Result<T, EngineError> {
        self.write(|c| {
            // Make it a real write so the WAL has a pending writer.
            c.execute(
                "INSERT OR REPLACE INTO messages
                 (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
                 VALUES ('hold','hold',1,'','','',0,'',0,0,0)",
                [],
            )?;
            Ok(f())
        })
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // The worker stops at its next batch (a network call in flight is bounded by core's
        // timeouts) and exits; nothing waits for it.
        self.shared.closing.store(true, Ordering::SeqCst);
        // Stops at its next file.
        if let Some(adopter) = self.adopter.take() {
            let _ = adopter.join();
        }
        self.shared.ckpt.stop_and_join();
        self.sync.stop();
        self.shared.replay.stop();
        self.outbox.stop();
        self.shared.followup.stop();
        self.attachments.stop();
        self.live.stop();
        // The foreground downloader sees `closing` once woken.
        crate::offline::wake(&self.shared);
        // Closes search.db now: its EXCLUSIVE lock would outlive this engine in a worker's Arc.
        crate::search::close(&self.shared);
        // Frees the loopback port if a sign-in was still open; flows are forgotten.
        self.shared.oauth.close();
    }
}

impl Shared {
    /// Runs `f` inside `BEGIN IMMEDIATE` on the single writer connection.
    pub(crate) fn write<T>(&self, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, EngineError> {
        let tap = TAP.get();
        if tap {
            self.taps_waiting.fetch_add(1, Ordering::SeqCst);
        }
        let w = lock(&self.writer);
        if tap {
            self.taps_waiting.fetch_sub(1, Ordering::SeqCst);
        }
        self.write_on(&w, f)
    }

    /// A bulk writer between two of its units: the writer lock is not fair, so a tap waiting on
    /// it would lose it to the next unit again and again, and wait out the whole batch. Waits
    /// while a tap is waiting, at most [`LET_IN_MAX`].
    pub(crate) fn let_writers_in(&self) {
        let start = std::time::Instant::now();
        while self.taps_waiting.load(Ordering::SeqCst) > 0 && start.elapsed() < LET_IN_MAX {
            std::thread::sleep(std::time::Duration::from_micros(200));
        }
    }

    /// [`Shared::write`] when the writer is free right now; `None` (and `f` not run) when another
    /// write holds it. For writes that may be skipped rather than wait, such as an LRU touch on
    /// the path that opens a message.
    pub(crate) fn try_write<T>(&self, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Option<Result<T, EngineError>> {
        let w = match self.writer.try_lock() {
            Ok(w) => w,
            Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return None,
        };
        Some(self.write_on(&w, f))
    }

    fn write_on<T>(&self, w: &Connection, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, EngineError> {
        let tx = Transaction::new_unchecked(w, TransactionBehavior::Immediate).map_err(|e| EngineError::Db(e.to_string()))?;
        #[cfg(test)]
        let before = w.total_changes();
        let out = f(w).map_err(|e| EngineError::Db(e.to_string()))?;
        #[cfg(test)]
        self.max_txn_rows.fetch_max(w.total_changes() - before, Ordering::SeqCst);
        tx.commit().map_err(|e| EngineError::Db(e.to_string()))?;
        self.ckpt.wrote();
        Ok(out)
    }

    /// Bulk writers (the downloader, a sync pass) call this before each unit of work: it waits
    /// while the checkpointer catches up with a long WAL, at most [`BULK_WAIT_MAX`], so the log
    /// can start over. Taps never call it.
    pub(crate) fn bulk_gate(&self) {
        self.ckpt.wait_caught_up();
    }

    /// Runs `f` in one deferred read transaction on a pooled read-only connection. Never touches
    /// the writer mutex, so an open write transaction does not delay it.
    pub(crate) fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T, rusqlite::Error>) -> Result<T, EngineError> {
        let pooled = lock(&self.readers).pop();
        let conn = match pooled {
            Some(c) => c,
            None => read_conn(&self.path).map_err(|e| EngineError::Db(e.to_string()))?,
        };
        let out = (|| {
            let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Deferred)?;
            let out = f(&conn)?;
            tx.commit()?;
            Ok(out)
        })()
        .map_err(|e: rusqlite::Error| EngineError::Db(e.to_string()));
        lock(&self.readers).push(conn);
        out
    }

    pub(crate) fn secrets(&self) -> &dyn SecretStore {
        self.secrets.as_ref()
    }

    /// Every read of a stored secret goes through here and is counted: each kind (item, why it
    /// was read, outcome) is written once per window with a count of its repeats
    /// (`mailvault_core::credential_audit`), worded as the daemon's `audit_secret_read`. Never a
    /// value, never an entry's key.
    pub(crate) fn read_secret(&self, entry: &str, item: &str, purpose: &str) -> Result<Option<String>, String> {
        let read = self.secrets.get(entry);
        let outcome = mailvault_core::credential_audit::outcome(&read);
        let what = format!("{item} read by the phone engine for {purpose}, {outcome}");
        for line in mailvault_core::credential_audit::lines(&self.audit, &what, self.logs.is_verbose()) {
            self.log(&line);
        }
        read
    }

    /// The engine was dropped; background work should stop.
    pub(crate) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    /// Unit tests: the most rows one write transaction has changed; `reset` starts a new count.
    #[cfg(test)]
    pub(crate) fn max_txn_rows(&self, reset: bool) -> u64 {
        if reset {
            self.max_txn_rows.swap(0, Ordering::SeqCst)
        } else {
            self.max_txn_rows.load(Ordering::SeqCst)
        }
    }

    /// The directory `mobile.db` lives in (the data dir the shell passed).
    pub(crate) fn data_dir(&self) -> Option<&Path> {
        self.path.parent()
    }

    /// Writes one line to the installed sink, or to stderr when none is set, with every Premium
    /// secret the engine holds (install id, customer id, receipt) scrubbed out.
    pub(crate) fn log(&self, line: &str) {
        let line = self.premium.scrub(line);
        match self.log_sink.get() {
            Some(sink) => sink(&line),
            None => eprintln!("{line}"),
        }
        self.logs.write(&line);
    }

    /// Hands one event to the installed sink; dropped when none is set. Call with no engine lock
    /// held: the sink may call back into the engine.
    pub(crate) fn emit(&self, name: &str, payload: Value) {
        if let Some(sink) = self.event_sink.get() {
            sink(name, payload);
        }
    }

    /// The folder's current list generation. A page reads it BEFORE its read transaction, so a
    /// page is never labelled newer than the rows it holds.
    pub(crate) fn list_gen(&self, account_id: &str, folder: &str) -> Result<i64, EngineError> {
        let key = (account_id.to_string(), folder.to_string());
        // Held across the seeding read (a reader connection, never the writer), so a seed and a
        // bump cannot interleave.
        let mut gens = lock(&self.list_gens);
        if let Some(g) = gens.get(&key) {
            return Ok(*g);
        }
        let seeded: i64 = self.read(|c| {
            c.query_row(
                "SELECT max(list_gen) FROM messages WHERE account_id = ?1 AND folder = ?2",
                (account_id, folder),
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()
            .map(|o| o.flatten().unwrap_or(0))
        })?;
        gens.insert(key, seeded);
        Ok(seeded)
    }

    /// Publishes a new generation for the folder, after the write that stamped `gen` on its rows
    /// has committed, and returns it: `gen`, or one past the current generation when another writer
    /// (a sync pass and an action both stamp rows) already published `gen`. So every change gets a
    /// generation newer than any published before it, and the list never skips one as old.
    pub(crate) fn publish_list_gen(&self, account_id: &str, folder: &str, gen: i64) -> i64 {
        let mut gens = lock(&self.list_gens);
        let slot = gens.entry((account_id.to_string(), folder.to_string())).or_insert(0);
        *slot = (*slot + 1).max(gen);
        *slot
    }

    /// Call inside the write transaction that settles an action on `folder`: the folder's clean
    /// pass count starts again from zero.
    pub(crate) fn bump_settle(&self, account_id: &str, folder: &str) {
        let mut m = lock(&self.settles);
        let e = m.entry((account_id.to_string(), folder.to_string())).or_default();
        e.settled += 1;
        e.clean_passes = 0;
    }

    /// The folder's settle state as a sync pass starts (before its flag read).
    pub(crate) fn settles(&self, account_id: &str, folder: &str) -> Settles {
        lock(&self.settles).get(&(account_id.to_string(), folder.to_string())).copied().unwrap_or_default()
    }

    /// May a pass that started at `at` clear an override the server disagrees with? Only when
    /// nothing settled in the folder since it started and one whole clean pass came before it, so
    /// two consecutive passes that both started after the last settle have read the same truth.
    pub(crate) fn may_clear_disagreeing(&self, account_id: &str, folder: &str, at: Settles) -> bool {
        at.clean_passes >= 1 && self.settles(account_id, folder).settled == at.settled
    }

    /// How many actions have settled in each folder of the account, before its folders are counted.
    pub(crate) fn settled_by_folder(&self, account_id: &str) -> HashMap<String, u64> {
        lock(&self.settles).iter().filter(|((a, _), _)| a == account_id).map(|((_, f), s)| (f.clone(), s.settled)).collect()
    }

    /// A pass that started at `at` completed: it counts as clean when nothing settled meanwhile.
    pub(crate) fn pass_completed(&self, account_id: &str, folder: &str, at: Settles) {
        let mut m = lock(&self.settles);
        let e = m.entry((account_id.to_string(), folder.to_string())).or_default();
        if e.settled == at.settled {
            e.clean_passes = e.clean_passes.max(at.clean_passes + 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn page(e: &Engine) -> Value {
        e.rpc("mobile.messages.page", json!({ "accountId": "a", "folder": "INBOX", "cursor": null, "limit": 50 }))
            .unwrap()
    }

    /// No commit checkpoints (the writer's autocheckpoint is off): the checkpointer copies the
    /// WAL into the file on its own thread once writes gather.

    /// A bulk writer between its units lets a waiting tap in, not another bulk writer: two sync
    /// passes would otherwise pause for each other at every unit.
    #[test]
    fn a_bulk_writer_does_not_wait_for_another_bulk_writer() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let shared = e.shared().clone();
        let (held, wait_held) = std::sync::mpsc::channel();
        let a = {
            let s = shared.clone();
            std::thread::spawn(move || {
                s.write(|_| {
                    held.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(300));
                    Ok(())
                })
            })
        };
        wait_held.recv().unwrap();
        let b = {
            let s = shared.clone();
            std::thread::spawn(move || {
                let _ = crate::sync::write_for(&s, "a", |_| Ok(()));
            })
        };
        std::thread::sleep(Duration::from_millis(50));
        let t = Instant::now();
        shared.let_writers_in();
        let waited = t.elapsed();
        a.join().unwrap().unwrap();
        b.join().unwrap();
        assert!(waited < Duration::from_millis(10), "waited {waited:?} for a bulk writer");
    }

    #[test]
    fn the_wal_is_checkpointed_off_the_writers_path() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        assert_eq!(e.autocheckpoint_for_test(), 0);
        let file = tmp.path().join(DB_FILE);
        let before = std::fs::metadata(&file).unwrap().len();
        let filler = "x".repeat(4000);
        for chunk in 0..20i64 {
            e.write(|c| {
                for i in 0..50i64 {
                    c.execute("INSERT INTO settings (key, value) VALUES (?1, ?2)", (format!("k{chunk}-{i}"), &filler))?;
                }
                Ok(())
            })
            .unwrap();
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while std::fs::metadata(&file).unwrap().len() < before + 2_000_000 {
            assert!(std::time::Instant::now() < deadline, "the WAL never reached the file");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    #[test]
    fn read_not_blocked_by_writer() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Arc::new(Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap());
        e.write(|c| {
            for uid in 1..=250i64 {
                c.execute(
                    "INSERT INTO messages
                     (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments)
                     VALUES ('a','INBOX',?1,'s','n','n@example.test',?1,'',0,0,0)",
                    [uid],
                )?;
            }
            Ok(())
        })
        .unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let w = Arc::clone(&e);
        let t = std::thread::spawn(move || {
            w.hold_write_txn_for_test(|| {
                tx.send(()).unwrap();
                std::thread::sleep(Duration::from_secs(2));
            })
            .unwrap();
        });
        rx.recv().unwrap();
        let t0 = Instant::now();
        let p = page(&e);
        let took = t0.elapsed();
        assert_eq!(p["rows"].as_array().unwrap().len(), 50);
        assert!(took < Duration::from_millis(100), "read took {took:?} behind a writer");
        t.join().unwrap();
    }

    /// The viewer's header reads the recipients from the list row: `to` is the stored address
    /// list, and a row with none (or a value that does not read) has an empty one.
    #[test]
    fn page_rows_carry_their_recipients() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        e.write(|c| {
            for (uid, to) in [(1i64, Some(r#"[{"name":"Grace","address":"grace@example.test"},{"name":"","address":"linus@example.test"}]"#)), (2, None), (3, Some("not json"))] {
                c.execute(
                    "INSERT INTO messages
                     (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, to_json)
                     VALUES ('a','INBOX',?1,'s','n','n@example.test',?1,'',0,0,0,COALESCE(?2,'[]'))",
                    (uid, to),
                )?;
            }
            Ok(())
        })
        .unwrap();
        let p = page(&e);
        let by_uid = |uid: i64| p["rows"].as_array().unwrap().iter().find(|r| r["uid"] == uid).unwrap()["to"].clone();
        assert_eq!(
            by_uid(1),
            json!([{ "name": "Grace", "address": "grace@example.test" }, { "name": "", "address": "linus@example.test" }])
        );
        assert_eq!(by_uid(2), json!([]));
        assert_eq!(by_uid(3), json!([]));
    }
}
