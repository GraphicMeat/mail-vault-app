//! The phone's archive (desktop's Archive): a message's whole `.eml` kept in the app's own storage,
//! as a Maildir like the desktop's, `<data_dir>/archive/<email>/<folder>/cur/<n>:2,<FLAGS>.eml`,
//! and named by a row of `archived` (`mobile.db`, schema 12; its `file` is relative to
//! `<data_dir>/archive`). Never aged out: it goes when it is unarchived, purged (Delete
//! everywhere), or its account is removed. Not Premium, as on desktop.
//!
//! While the server has the message, its list row is the server's and `archived.uid` names it. When
//! the server's copy leaves (deleted, moved, expunged, its folder dropped or renumbered), [`detach`]
//! gives the row a uid no server gives, [`BASE`] + the archive row's id, so it stays in the list as
//! the only copy: read from the file ([`open_for`]), its flags the phone's own ([`act`]). When the
//! same message turns up in that folder again (a move that landed, a new UIDVALIDITY, an undo),
//! [`attach`] gives the archive to the server's row and drops the other.
//!
//! The files alone say what is kept: the address, the folder, the flags, and (the file's mtime)
//! when the message arrived. [`adopt`] lists any file no row names, so a `mobile.db` that was
//! lost or rebuilt empty gets its kept mail back once the account is added again. [`restow`] keeps
//! names and folders in step with the rows, and a file goes before its row, so a deleted message
//! is never found again. [`FILES`] is held over every change of a file and its row.
//!
//! - `mobile.archive.add {accountId, folder, uids}` -> `{archived: [uid], queued: [uid], failed:
//!   [{uid, error}]}`: downloads each message and keeps it. One kept already counts as archived.
//!   What could not be downloaded now is `queued`: journaled with the user's other actions
//!   ([`JOB`], replayed by [`run_owed`]), so it is kept once the server answers. A failure of the
//!   connection queues the rest with it. `failed` is only what the server no longer has (`GONE`).
//! - `mobile.archive.remove {accountId, folder, uids}` -> `{removed}`: an only copy goes to the
//!   deleted-mail bin first, and stays when the bin cannot take it.
//! - `mobile.archive.list {accountId, folder}` -> `{uids}`.
//!
//! Export .eml is `mobile.message.raw` (the kept file, no server asked) and `mobile.export.file`.

use crate::actions::Kind;
use crate::backend::{self, ApplyOutcome, Backend, BeforeWire, DeletePlan, Flags, FolderInfo, FolderRow, Header, RawBody, Selected, Window};
use crate::db::{lock, Engine, Shared};
use crate::events::FOLDER_CHANGED;
use crate::rpc::{parse, RpcError};
use crate::sync::{self, Fail};
use mailvault_core::imap::{EmailAddress, PartInfo};
use mailvault_core::maildir::{build_maildir_filename, mirror_cur, parse_flags_from_filename, vault_filename_uid};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Uids from here up name a message only the phone holds (desktop's `importUid.js` range). SQL
/// that must see the server's rows alone says `uid < 3221225472`.
pub(crate) const BASE: u32 = 0xC000_0000;
/// Rows one write transaction moves.
const UNIT: usize = 25;
/// The journal's name for messages still to be kept (never a `Kind`, like the bin's `restore`).
pub(crate) const JOB: &str = "archive";
const DAY_MS: i64 = 86_400_000;
/// The longest file or directory name (bytes) the phone's filesystems take.
const NAME_MAX: usize = 255;
/// Held over every change of a kept file and its row, taken before the database's writer. One for
/// the process: every live engine of a data directory changes the same files.
static FILES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) const V11_TO_V12: &str = "
CREATE TABLE IF NOT EXISTS archived (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  folder     TEXT NOT NULL,
  uid        INTEGER NOT NULL,
  file       TEXT NOT NULL,
  UNIQUE (account_id, folder, uid)
);
";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    account_id: String,
    folder: String,
    uids: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListParams {
    account_id: String,
    folder: String,
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn failed(f: Fail) -> RpcError {
    match f {
        Fail::Gone => RpcError::Invalid("unknown account".into()),
        Fail::Closing => internal("the engine is closing"),
        Fail::Code(code, why) => internal(format!("{} {why}", code.as_str())),
    }
}

// ── The files ───────────────────────────────────────────────────────────────

/// Stands in for a name the filesystem cannot take.
fn hashed(name: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash: String = Sha256::digest(name.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("~{hash}")
}

/// The directory of `email`'s kept mail: the address, lower case.
fn account_name(email: &str) -> String {
    let e = email.to_lowercase();
    if e.len() <= NAME_MAX && mirror_cur(Path::new("r"), &e, "INBOX").is_ok() { e } else { hashed(&e) }
}

/// Where `folder`'s kept files go, relative to `<data_dir>/archive`: the folder's own path, as the
/// desktop's external mirror names it. One that would leave the tree or is too long is hashed
/// ([`adopt`] finds it again from the folder list).
fn folder_dir(email: &str, folder: &str) -> String {
    let account = account_name(email);
    let plain = mirror_cur(Path::new("r"), &account, folder).is_ok() && folder.split(['/', '\\']).all(|c| c.len() <= NAME_MAX);
    let folder = if plain { folder.to_string() } else { hashed(folder) };
    format!("{account}/{folder}/cur")
}

fn root(shared: &Shared) -> Option<PathBuf> {
    Some(shared.data_dir()?.join("archive"))
}

fn email_of(shared: &Shared, account: &str) -> Result<Option<String>, Fail> {
    Ok(shared.read(|c| c.query_row("SELECT email FROM accounts WHERE id = ?1", [account], |r| r.get(0)).optional())?)
}

/// `account`'s kept files.
pub(crate) fn dir(shared: &Shared, account: &str) -> Option<PathBuf> {
    let email = email_of(shared, account).ok()??;
    Some(root(shared)?.join(account_name(&email)))
}

/// The number a kept file's name carries.
fn number(file: &str) -> Option<u32> {
    vault_filename_uid(file.rsplit('/').next()?)
}

/// The first number from `wanted` up that no file of `dir` but `own` carries.
fn free_number(dir: &Path, wanted: u32, own: Option<&Path>) -> u32 {
    let used: HashSet<u32> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| own != Some(e.path().as_path()))
        .filter_map(|e| vault_filename_uid(&e.file_name().to_string_lossy()))
        .collect();
    (wanted..=u32::MAX).find(|n| !used.contains(n)).unwrap_or(wanted)
}

fn flag_words(seen: bool, flagged: bool, answered: bool) -> Vec<String> {
    [(seen, "seen"), (flagged, "flagged"), (answered, "replied")].iter().filter(|f| f.0).map(|f| f.1.to_string()).collect()
}

/// The kept file of `uid`: `None` when it is not archived.
fn file_of(shared: &Shared, account: &str, folder: &str, uid: u32) -> Result<Option<PathBuf>, Fail> {
    let name: Option<String> = shared.read(|c| {
        c.query_row("SELECT file FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid as i64), |r| r.get(0)).optional()
    })?;
    Ok(name.and_then(|n| root(shared).map(|d| d.join(n))))
}

/// `path`'s bytes, `None` when there is no such file.
fn load(path: &Path) -> Result<Option<Vec<u8>>, Fail> {
    match std::fs::read(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Fail::Code(crate::accounts::Code::Invalid, format!("reading the kept message: {e}"))),
    }
}

/// The kept bytes of `uid`: `None` when it is not archived or its file is gone. A file that is
/// there and does not read is a failure, never "nothing kept": the caller may be about to drop it.
pub(crate) fn read(shared: &Shared, account: &str, folder: &str, uid: u32) -> Result<Option<Vec<u8>>, Fail> {
    let Some(path) = file_of(shared, account, folder, uid)? else { return Ok(None) };
    if let Some(raw) = load(&path)? {
        return Ok(Some(raw));
    }
    // It may be moving under [`restow`]: looked up again once that is done.
    let _files = lock(&FILES);
    let Some(path) = file_of(shared, account, folder, uid)? else { return Ok(None) };
    let raw = load(&path)?;
    if raw.is_none() {
        shared.log(&format!("[archive] {account} {folder} {uid}: its file is gone"));
    }
    Ok(raw)
}

/// Renames the kept files of `folder`'s `uids` (the whole account without them) to what their rows
/// say now: the folder's directory, the flags, and the server's uid as the number when it is free.
/// Best effort: a file that cannot move stays where its row names it.
fn restow(shared: &Shared, account: &str, folder: Option<&str>, uids: Option<&[u32]>) {
    if let Err(f) = restow_rows(shared, account, folder, uids) {
        shared.log(&format!("[archive] {account}: renaming kept files: {:?}", failed(f)));
    }
}

fn restow_rows(shared: &Shared, account: &str, folder: Option<&str>, uids: Option<&[u32]>) -> Result<(), Fail> {
    let (Some(email), Some(root)) = (email_of(shared, account)?, root(shared)) else { return Ok(()) };
    let only = uids.map(|u| format!(" AND a.uid IN ({})", sync::uid_list(u))).unwrap_or_default();
    let sql = format!(
        "SELECT a.id, a.folder, a.uid, a.file, COALESCE(m.local_seen, m.seen), COALESCE(m.local_flagged, m.flagged), m.answered
         FROM archived a JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
         WHERE a.account_id = ?1 AND (?2 IS NULL OR a.folder = ?2){only}"
    );
    let rows: Vec<(i64, String, i64, String, bool, bool, bool)> = shared.read(|c| {
        let mut st = c.prepare(&sql)?;
        let rows = st.query_map((account, folder), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?.collect();
        rows
    })?;
    for (id, folder, uid, file, seen, flagged, answered) in rows {
        // A name that is not the archive's own is left alone.
        let Some(number) = number(&file) else { continue };
        let dir = folder_dir(&email, &folder);
        let wanted = if uid < i64::from(BASE) { uid as u32 } else { number };
        let flags = flag_words(seen, flagged, answered);
        let name = |n: u32| format!("{dir}/{}", build_maildir_filename(n, &flags));
        if file == name(wanted) {
            continue;
        }
        let _files = lock(&FILES);
        let held: Option<String> = shared.read(|c| c.query_row("SELECT file FROM archived WHERE id = ?1", [id], |r| r.get(0)).optional())?;
        let from = root.join(&file);
        if held.as_deref() != Some(file.as_str()) || !from.is_file() {
            continue;
        }
        // Only its flags changed: its number is its own already, no need to read the directory.
        let own_number = number == wanted && file.rsplit_once('/').is_some_and(|(d, _)| d == dir);
        let to = name(if own_number { number } else { free_number(&root.join(&dir), wanted, Some(&from)) });
        if to == file {
            continue;
        }
        if let Err(e) = std::fs::create_dir_all(root.join(&dir)).and_then(|()| std::fs::rename(&from, root.join(&to))) {
            shared.log(&format!("[archive] {account} {folder} {uid}: renaming its file: {e}"));
            continue;
        }
        if let Err(f) = sync::write_for(shared, account, |c| c.execute("UPDATE archived SET file = ?2 WHERE id = ?1", (id, &to))) {
            let _ = std::fs::rename(root.join(&to), &from);
            return Err(f);
        }
    }
    Ok(())
}

// ── RPCs ────────────────────────────────────────────────────────────────────

/// `mobile.archive.add`; see the module.
pub(crate) fn add(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let shared = engine.shared();
    let Some(folder) = sync::folder_path(shared, &p.account_id, &p.folder).map_err(internal)? else {
        return Err(RpcError::Invalid("unknown folder".into()));
    };
    let validity: Option<i64> = shared
        .read(|c| c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (&p.account_id, &folder), |r| r.get(0)))
        .map_err(internal)?;
    let here = FolderRow::new(&folder, validity);
    let (mut archived, mut owed, mut lost): (Vec<u32>, Vec<u32>, Vec<Value>) = (Vec::new(), Vec::new(), Vec::new());
    let mut backend: Option<Box<dyn Backend + '_>> = None;
    // The connection failed: every later message is owed with it, without another wait.
    let mut down = false;
    for uid in p.uids {
        if file_of(shared, &p.account_id, &folder, uid).map_err(failed)?.is_some() {
            archived.push(uid);
            continue;
        }
        if down {
            owed.push(uid);
            continue;
        }
        let kept = match &mut backend {
            Some(b) => keep(shared, b.as_mut(), &p.account_id, &here, uid),
            None => backend::open(shared, &p.account_id).and_then(|b| keep(shared, backend.insert(b).as_mut(), &p.account_id, &here, uid)),
        };
        match kept {
            Ok(true) => archived.push(uid),
            Ok(false) => lost.push(json!({ "uid": uid, "error": "GONE" })),
            Err(Fail::Code(code, why)) => {
                shared.log(&format!("[archive] {} {folder} {uid}: {} {why}", p.account_id, code.as_str()));
                down = code != crate::accounts::Code::Invalid;
                owed.push(uid);
            }
            Err(f) => return Err(failed(f)),
        }
    }
    if !owed.is_empty() {
        crate::actions::journal_archive(shared, &p.account_id, &here, &owed).map_err(failed)?;
        engine.replay().wake(shared, None);
    }
    Ok(json!({ "archived": archived, "queued": owed, "failed": lost }))
}

/// Downloads `uid` and keeps it: the file first (durable), then its row. `false` when the server or
/// the list no longer has it.
fn keep(shared: &Shared, backend: &mut dyn Backend, account: &str, folder: &FolderRow, uid: u32) -> Result<bool, Fail> {
    let Some(raw) = backend.raw(folder, uid)? else {
        return Ok(false);
    };
    let disk = |e: String| Fail::Code(crate::accounts::Code::Invalid, format!("keeping the message: {e}"));
    let row: Option<(i64, bool, bool, bool)> = shared.read(|c| {
        c.query_row(
            "SELECT date_ms, COALESCE(local_seen, seen), COALESCE(local_flagged, flagged), answered FROM messages
             WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
            (account, &folder.path, uid as i64),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
    })?;
    let Some((date_ms, seen, flagged, answered)) = row else { return Ok(false) };
    let root = root(shared).ok_or_else(|| disk("no data directory".into()))?;
    let dir = folder_dir(&email_of(shared, account)?.ok_or(Fail::Gone)?, &folder.path);
    let _files = lock(&FILES);
    if file_of(shared, account, &folder.path, uid)?.is_some() {
        return Ok(true);
    }
    std::fs::create_dir_all(root.join(&dir)).map_err(|e| disk(e.to_string()))?;
    let n = free_number(&root.join(&dir), uid, None);
    let name = format!("{dir}/{}", build_maildir_filename(n, &flag_words(seen, flagged, answered)));
    let path = root.join(&name);
    mailvault_core::fsx::write_durable(&path, &raw).map_err(|e| disk(e.to_string()))?;
    // When it arrived, for a list rebuilt from the files ([`adopt`]).
    let arrived = UNIX_EPOCH + Duration::from_millis(date_ms.max(0) as u64);
    if let Err(e) = std::fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(arrived)) {
        shared.log(&format!("[archive] {account} {} {uid}: dating its file: {e}", folder.path));
    }
    // The row it was asked for is still there, under the generation the bytes were read in.
    let made = sync::write_for(shared, account, |c| {
        c.execute(
            "INSERT OR IGNORE INTO archived (account_id, folder, uid, file)
             SELECT m.account_id, m.folder, m.uid, ?4 FROM messages m
             JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder
             WHERE m.account_id = ?1 AND m.folder = ?2 AND m.uid = ?3 AND f.uid_validity IS ?5",
            (account, &folder.path, uid as i64, &name, folder.uid_validity),
        )
    });
    if !matches!(made, Ok(1)) {
        let _ = std::fs::remove_file(&path);
    }
    Ok(made? == 1)
}

/// Keeps the journaled `uids` of `folder` ([`JOB`]). One that is kept already is done, and so is
/// one the server no longer has: the next pass takes its row.
pub(crate) fn run_owed(shared: &Shared, backend: &mut dyn Backend, account: &str, folder: &FolderRow, uids: &[u32]) -> Result<(), Fail> {
    for &uid in uids {
        if file_of(shared, account, &folder.path, uid)?.is_none() && keep(shared, backend, account, folder, uid)? {
            changed(shared, account, &folder.path, 0, 0, 1)?;
        }
    }
    Ok(())
}

/// `mobile.archive.remove`; see the module.
pub(crate) fn remove(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let shared = engine.shared();
    let folder = sync::folder_path(shared, &p.account_id, &p.folder).map_err(internal)?.unwrap_or(p.folder);
    Ok(json!({ "removed": drop_kept(shared, &p.account_id, &folder, &p.uids).map_err(failed)? }))
}

/// `mobile.archive.list`; see the module.
pub(crate) fn list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ListParams = parse(params)?;
    let uids: Vec<i64> = engine
        .read(|c| {
            let mut st = c.prepare_cached("SELECT uid FROM archived WHERE account_id = ?1 AND folder = ?2 ORDER BY uid")?;
            let rows = st.query_map((&p.account_id, &p.folder), |r| r.get(0))?.collect();
            rows
        })
        .map_err(internal)?;
    Ok(json!({ "uids": uids }))
}

/// Takes `uids` out of the archive, their files with them. An only copy goes into the deleted-mail
/// bin first, then leaves the list.
fn drop_kept(shared: &Shared, account: &str, folder: &str, uids: &[u32]) -> Result<usize, Fail> {
    let (mut removed, mut left) = (0, 0);
    let mut out = Ok(());
    for &uid in uids {
        let _files = lock(&FILES);
        let Some(path) = file_of(shared, account, folder, uid)? else { continue };
        if uid >= BASE {
            let binned = load(&path).and_then(|raw| {
                let Some(raw) = raw else { return Ok(()) };
                crate::bin::keep(shared, account, folder, uid, &raw).map_err(|e| Fail::Code(crate::accounts::Code::Invalid, format!("deleted bin: {e}")))
            });
            if binned.is_err() {
                out = binned;
                break;
            }
        }
        // The file first: one left without its row would be found and listed again.
        if let Err(e) = std::fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                out = Err(Fail::Code(crate::accounts::Code::Invalid, format!("dropping the kept message: {e}")));
                break;
            }
        }
        sync::write_for(shared, account, |c| {
            c.execute("DELETE FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid as i64))?;
            if uid >= BASE {
                left += drop_row(c, account, folder, uid)?;
            }
            Ok(())
        })?;
        removed += 1;
    }
    if left > 0 {
        crate::search::forget_gone(shared, account, folder, uids);
        changed(shared, account, folder, 0, left, 0)?;
    }
    out.map(|()| removed)
}

/// The files of `uids` go, ahead of [`drop_in`]'s rows (a purge that landed, journal row `seq`):
/// one left behind would be found and listed again.
pub(crate) fn unfile(shared: &Shared, account: &str, folder: &str, uids: &[u32], seq: i64) -> Result<(), Fail> {
    let _files = lock(&FILES);
    let journaled = shared.read(|c| c.query_row("SELECT 1 FROM pending_actions WHERE seq = ?1", [seq], |_| Ok(())).optional())?;
    if journaled.is_none() {
        return Ok(());
    }
    for &uid in uids {
        if let Some(path) = file_of(shared, account, folder, uid)? {
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(())
}

/// The archive rows of `uids` go, inside the caller's transaction.
pub(crate) fn drop_in(c: &Connection, account: &str, folder: &str, uids: &[u32]) -> rusqlite::Result<usize> {
    let list = sync::uid_list(uids);
    c.execute(&format!("DELETE FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid IN ({list})"), (account, folder))
}

/// The account is being removed: its kept files go. Before its rows do, which name the address.
/// The caller holds the returned lock until the rows are gone, so no download lands a file in
/// between that adding the account again would list.
#[must_use]
pub(crate) fn forget_account(shared: &Shared, account: &str) -> std::sync::MutexGuard<'static, ()> {
    let files = lock(&FILES);
    if let Some(dir) = dir(shared, account) {
        match std::fs::remove_dir_all(dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => shared.log(&format!("[archive] {account}: removing its kept files: {e}")),
            _ => {}
        }
    }
    files
}

// ── Actions on an only copy ─────────────────────────────────────────────────

/// `mobile.actions.apply` on messages only the phone holds (`uids` from [`BASE`] up): done here and
/// now, nothing journaled. Returns the uids that have no row.
pub(crate) fn act(shared: &Shared, account: &str, folder: &str, uids: &[u32], kind: Kind, target: Option<&str>) -> Result<Vec<u32>, RpcError> {
    let mut skipped = Vec::new();
    let mut held = Vec::new();
    for &uid in uids {
        match file_of(shared, account, folder, uid).map_err(failed)? {
            Some(_) => held.push(uid),
            None => skipped.push(uid),
        }
    }
    if held.is_empty() {
        return Ok(skipped);
    }
    let out = match (kind, target) {
        (Kind::Delete | Kind::Purge, _) => drop_kept(shared, account, folder, &held).map(|_| ()),
        (Kind::Move, Some(to)) => match sync::folder_path(shared, account, to).map_err(internal)? {
            Some(to) if to != folder => detach(shared, account, folder, Some(&held), &to, false),
            _ => return Err(RpcError::Invalid("unknown move target".into())),
        },
        _ => {
            let col = if matches!(kind, Kind::Seen | Kind::Unseen) { "seen" } else { "flagged" };
            sync::write_for(shared, account, |c| {
                c.execute(
                    &format!("UPDATE messages SET {col} = ?3 WHERE account_id = ?1 AND folder = ?2 AND uid IN ({})", sync::uid_list(&held)),
                    (account, folder, kind.value()),
                )
            })
            .and_then(|n| {
                restow(shared, account, Some(folder), Some(&held));
                crate::search::reflag_soon(shared, account, folder, &held);
                changed(shared, account, folder, 0, 0, n)
            })
        }
    };
    out.map(|()| skipped).map_err(failed)
}

fn changed(shared: &Shared, account: &str, folder: &str, added: usize, removed: usize, updated: usize) -> Result<(), Fail> {
    let gen = shared.list_gen(account, folder)? + 1;
    let gen = shared.publish_list_gen(account, folder, gen);
    shared.emit(FOLDER_CHANGED, json!({ "accountId": account, "folder": folder, "added": added, "removed": removed, "updated": updated, "listGen": gen }));
    Ok(())
}

// ── The server's copy comes and goes ────────────────────────────────────────

const OWNED: [&str; 3] = ["bodies", "attachments", "body_retry"];

fn drop_row(c: &Connection, account: &str, folder: &str, uid: u32) -> rusqlite::Result<usize> {
    for t in OWNED {
        c.execute(&format!("DELETE FROM {t} WHERE account_id = ?1 AND folder = ?2 AND uid = ?3"), (account, folder, uid as i64))?;
    }
    c.execute("DELETE FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid as i64))
}

/// Archive row `id` and its message become the phone's own in `to`: the uid [`BASE`] + `id`, the
/// flags as the list showed them. The body the phone read stays for an IMAP account, whose part
/// sections are the file's; Graph's and JMAP's name their server's parts, so theirs is read again
/// from the file when it is opened (ponytail: until then search knows such a message by its
/// headers only; index the file here if that is missed).
fn rekey(c: &Connection, account: &str, id: i64, folder: &str, uid: i64, to: &str, gen: i64) -> rusqlite::Result<()> {
    rekey_as(c, account, id, folder, uid, to, i64::from(BASE) + id, gen)
}

/// [`rekey`] under the uid `own`.
#[allow(clippy::too_many_arguments)]
fn rekey_as(c: &Connection, account: &str, id: i64, folder: &str, uid: i64, to: &str, own: i64, gen: i64) -> rusqlite::Result<()> {
    let imap: bool = c.query_row("SELECT kind = 'imap' FROM accounts WHERE id = ?1", [account], |r| r.get(0))?;
    for t in OWNED {
        if imap || uid >= i64::from(BASE) {
            c.execute(
                &format!("UPDATE {t} SET folder = ?4, uid = ?5 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3"),
                (account, folder, uid, to, own),
            )?;
        } else {
            c.execute(&format!("DELETE FROM {t} WHERE account_id = ?1 AND folder = ?2 AND uid = ?3"), (account, folder, uid))?;
        }
    }
    c.execute(
        "UPDATE messages SET folder = ?4, uid = ?5, list_gen = ?6, seen = COALESCE(local_seen, seen), flagged = COALESCE(local_flagged, flagged),
           local_seen = NULL, local_flagged = NULL, local_deleted = NULL, out_of_window_ms = NULL
         WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
        (account, folder, uid, to, own, gen),
    )?;
    c.execute("UPDATE archived SET folder = ?2, uid = ?3 WHERE id = ?1", (id, to, own))?;
    Ok(())
}

/// The archived messages of `folder` (only `uids`, when given) leave the server's rows and stay in
/// `to` as the phone's own (see the module), before the caller drops those rows. With
/// `keep_pending`, one a journaled action names stays as it is, as in `sync::delete_uids`.
pub(crate) fn detach(shared: &Shared, account: &str, folder: &str, uids: Option<&[u32]>, to: &str, keep_pending: bool) -> Result<(), Fail> {
    let only = uids.map(|u| format!(" AND uid IN ({})", sync::uid_list(u))).unwrap_or_default();
    let guard = if keep_pending { format!(" AND uid NOT IN ({})", crate::actions::PENDING_UIDS) } else { String::new() };
    let sql = format!("SELECT id, uid FROM archived WHERE account_id = ?1 AND folder = ?2 AND (uid < {BASE} OR ?2 <> ?3){only}{guard} LIMIT {UNIT}");
    loop {
        let gen = shared.list_gen(account, to)? + 1;
        let rows: Vec<(i64, i64)> = sync::write_for(shared, account, |c| {
            let rows = c.prepare(&sql)?.query_map((account, folder, to), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<(i64, i64)>, _>>()?;
            for (id, uid) in &rows {
                rekey(c, account, *id, folder, *uid, to, gen)?;
            }
            Ok(rows)
        })?;
        if rows.is_empty() {
            return Ok(());
        }
        let old: Vec<u32> = rows.iter().map(|(_, uid)| *uid as u32).collect();
        let own: Vec<u32> = rows.iter().map(|(id, _)| (i64::from(BASE) + id) as u32).collect();
        restow(shared, account, Some(to), Some(&own));
        crate::search::forget_gone(shared, account, folder, &old);
        index_own(shared, account, to)?;
        if folder != to {
            changed(shared, account, folder, 0, rows.len(), 0)?;
        }
        changed(shared, account, to, rows.len(), 0, 0)?;
        attach(shared, account, to)?;
    }
}

/// A move of `folder`'s archived messages that landed in `to` under the uids the server answered
/// (`pairs`, old and new, of generation `validity`), before [`detach`] takes the rest. One older
/// than the offline window goes straight to its new uid, since no pass will list it there; a newer
/// one waits as the phone's own for the pass that does, so the newest uid held here never runs
/// ahead of mail not listed yet. IMAP only: the other kinds number their messages themselves.
pub(crate) fn follow(shared: &Shared, account: &str, folder: &str, to: &str, validity: Option<i64>, pairs: &[(u32, u32)]) -> Result<(), Fail> {
    let before = crate::offline::bounds(shared, account, crate::accounts::now_ms()).fetch_from;
    let sql = format!(
        "SELECT a.id FROM archived a
         JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
         JOIN accounts k ON k.id = a.account_id AND k.kind = 'imap'
         JOIN folders f ON f.account_id = a.account_id AND f.path = ?3 AND f.uid_validity = ?5
         WHERE a.account_id = ?1 AND a.folder = ?2 AND a.uid = ?4 AND m.date_ms < ?6
           AND a.uid NOT IN ({})
           AND NOT EXISTS (SELECT 1 FROM messages t WHERE t.account_id = ?1 AND t.folder = ?3 AND t.uid = ?7)",
        crate::actions::PENDING_UIDS
    );
    let gen = shared.list_gen(account, to)? + 1;
    let (mut old, mut new) = (Vec::new(), Vec::new());
    for &(was, now) in pairs {
        let done = sync::write_for(shared, account, |c| {
            let id: Option<i64> = c.query_row(&sql, rusqlite::params![account, folder, to, was, validity, before, now], |r| r.get(0)).optional()?;
            let Some(id) = id else { return Ok(false) };
            rekey_as(c, account, id, folder, was.into(), to, now.into(), gen)?;
            Ok(true)
        })?;
        if done {
            old.push(was);
            new.push(now);
        }
    }
    if new.is_empty() {
        return Ok(());
    }
    restow(shared, account, Some(to), Some(&new));
    crate::search::forget_gone(shared, account, folder, &old);
    crate::search::index_uids(shared, account, to, &new);
    changed(shared, account, folder, 0, old.len(), 0)?;
    changed(shared, account, to, new.len(), 0, 0)
}

/// The archived message `message_id` left `from` for `to` on the server by its Message-ID, no uid
/// told (a snooze that woke): its archive goes with it, and `to`'s next pass attaches it.
pub(crate) fn moved_by_id(shared: &Shared, account: &str, from: &str, to: &str, message_id: &str) -> Result<(), Fail> {
    let uids: Vec<u32> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT a.uid FROM archived a JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
             WHERE a.account_id = ?1 AND a.folder = ?2 AND m.message_id = ?3",
        )?;
        let rows = st.query_map((account, from, message_id), |r| r.get::<_, i64>(0).map(|u| u as u32))?.collect();
        rows
    })?;
    if uids.is_empty() {
        return Ok(());
    }
    detach(shared, account, from, Some(&uids), to, false)
}

/// Whether `folder` still has an archived message under a server's uid.
pub(crate) fn any_on_server(shared: &Shared, account: &str, folder: &str) -> Result<bool, Fail> {
    Ok(shared.read(|c| {
        c.query_row("SELECT EXISTS(SELECT 1 FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid < 3221225472)", (account, folder), |r| r.get(0))
    })?)
}

/// Puts `folder`'s only copies in the search index (again, after a wipe of the folder).
pub(crate) fn index_own(shared: &Shared, account: &str, folder: &str) -> Result<(), Fail> {
    let own: Vec<u32> = shared.read(|c| {
        let mut st = c.prepare_cached("SELECT uid FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid >= 3221225472")?;
        let rows = st.query_map((account, folder), |r| r.get::<_, i64>(0).map(|u| u as u32))?.collect();
        rows
    })?;
    for chunk in own.chunks(200) {
        crate::search::index_uids(shared, account, folder, chunk);
    }
    Ok(())
}

/// Every kept file of `account` follows its row (after [`rehome`] committed).
pub(crate) fn rehomed(shared: &Shared, account: &str) {
    restow(shared, account, None, None);
}

/// Every archived message of `account` moves to INBOX as the phone's own, inside the transaction
/// that drops the account's server rows (its transport changed).
pub(crate) fn rehome(c: &Connection, account: &str) -> rusqlite::Result<()> {
    let rows: Vec<(i64, String, i64)> =
        c.prepare("SELECT id, folder, uid FROM archived WHERE account_id = ?1")?.query_map([account], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
    for (id, folder, uid) in rows {
        rekey(c, account, id, &folder, uid, "INBOX", 1)?;
    }
    Ok(())
}

/// The server's rows just written to `folder` may hold a message the phone kept as its own: found
/// by Message-ID, sender, subject and arrival (within a day), it takes the archive over, and the
/// phone's own row goes. A row listed from a file ([`adopt`]) was decoded by another parser than
/// the server's, so spacing, a missing subject and the address's case do not tell two apart.
pub(crate) fn attach(shared: &Shared, account: &str, folder: &str) -> Result<(), Fail> {
    let pairs: Vec<(i64, i64, i64)> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT a.id, a.uid,
                    (SELECT s.uid FROM messages s
                     WHERE s.account_id = a.account_id AND s.folder = a.folder AND s.date_ms BETWEEN m.date_ms - ?3 AND m.date_ms + ?3
                       AND s.uid < 3221225472 AND trim(s.message_id, '<>') = trim(m.message_id, '<>')
                       AND replace(replace(s.subject, ' ', ''), '(NoSubject)', '') = replace(replace(m.subject, ' ', ''), '(NoSubject)', '')
                       AND (lower(s.from_address) = lower(m.from_address) OR (m.from_address = '' AND s.from_address = 'unknown@unknown.com'))
                       AND s.local_deleted IS NULL
                       AND NOT EXISTS (SELECT 1 FROM archived t WHERE t.account_id = s.account_id AND t.folder = s.folder AND t.uid = s.uid)
                     LIMIT 1) AS live
             FROM archived a JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
             WHERE a.account_id = ?1 AND a.folder = ?2 AND a.uid >= 3221225472 AND m.message_id <> '' AND live IS NOT NULL",
        )?;
        let rows = st.query_map((account, folder, DAY_MS), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect();
        rows
    })?;
    if pairs.is_empty() {
        return Ok(());
    }
    let (mut gone, mut kept) = (Vec::new(), Vec::new());
    for (id, own, live) in pairs {
        let bound = sync::write_for(shared, account, |c| {
            // Two copies of one message kept: the second stays the phone's own.
            let n = c.execute(
                "UPDATE OR IGNORE archived SET uid = ?2 WHERE id = ?1 AND uid = ?3
                   AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id = ?4 AND m.folder = ?5 AND m.uid = ?2)",
                (id, live, own, account, folder),
            )?;
            if n > 0 {
                drop_row(c, account, folder, own as u32)?;
            }
            Ok(n > 0)
        })?;
        if bound {
            gone.push(own as u32);
            kept.push(live as u32);
        }
    }
    // The server's flags are the message's now.
    restow(shared, account, Some(folder), Some(&kept));
    crate::search::forget_gone(shared, account, folder, &gone);
    changed(shared, account, folder, 0, gone.len(), 0)
}

// ── Kept files no row names ─────────────────────────────────────────────────

/// The `.eml` files in the `cur` directories under `dir`, as `rel/...` names.
fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) {
    let in_cur = rel.rsplit('/').next() == Some("cur");
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        match e.file_type() {
            Ok(t) if t.is_dir() => walk(&e.path(), &format!("{rel}/{name}"), out),
            Ok(t) if t.is_file() && in_cur && name.ends_with(".eml") && vault_filename_uid(&name).is_some() => out.push(format!("{rel}/{name}")),
            _ => {}
        }
    }
}

/// A kept file read back: what its list row needs.
struct Found {
    file: String,
    folder: String,
    header: Header,
    date_ms: i64,
    snippet: String,
}

/// The list row of the file `file`, `None` when it does not read as mail.
fn found(path: &Path, file: String, folder: String) -> Option<Found> {
    let raw = std::fs::read(path).ok()?;
    let date_ms = std::fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t: SystemTime| t.duration_since(UNIX_EPOCH).ok())?.as_millis() as i64;
    let flags = parse_flags_from_filename(file.rsplit('/').next()?);
    let mail = mailvault_core::vault_eml::parse_eml_bytes_light(&raw, 0, flags).ok()?;
    // The parser's stand-in for no `From:`.
    let from = if mailvault_core::imap::is_missing_sender(mail.from.name.as_deref(), &mail.from.address) {
        EmailAddress { name: None, address: String::new() }
    } else {
        EmailAddress { name: mail.from.name, address: mail.from.address }
    };
    let people = |l: Vec<mailvault_core::vault_eml::MaildirAddress>| l.into_iter().map(|a| EmailAddress { name: a.name, address: a.address }).collect::<Vec<_>>();
    let snippet = mailvault_core::vault_eml::preview_snippet(mail.text.as_deref(), mail.html.as_deref());
    let header = Header {
        jmap_id: None,
        uid: 0,
        seq: 0,
        display_index: None,
        message_id: mail.message_id,
        in_reply_to: None,
        references: None,
        subject: mail.subject,
        from,
        to: people(mail.to),
        cc: people(mail.cc),
        bcc: people(mail.bcc),
        message_date: mail.date.clone(),
        received_at: None,
        sent_at: mail.date.clone(),
        date: mail.date,
        internal_date: None,
        flags: mail.flags,
        size: u32::try_from(raw.len()).ok(),
        has_attachments: mail.has_attachments,
        source: None,
        reply_to: people(mail.reply_to).into_iter().next(),
        return_path: mail.meta.return_path,
        authentication_results: mail.meta.authentication_results,
        dkim_signature: mail.meta.dkim_signature,
        list_unsubscribe: mail.meta.list_unsubscribe,
        list_unsubscribe_post: mail.meta.list_unsubscribe_post,
        list_id: mail.meta.list_id,
        precedence: mail.meta.precedence,
        auto_reply: None,
        snippet: None,
    };
    Some(Found { file, folder, header, date_ms, snippet })
}

/// Lists every kept file of `account` that no row names (`mobile.db` was lost: see the module), as
/// a message only the phone holds, which [`attach`] then gives to the server's copy. A folder the
/// list does not have puts its files in INBOX, as a dropped folder does; with no INBOX listed yet
/// nothing is done. Safe to repeat; `stop` leaves the rest for the next run.
pub(crate) fn adopt(shared: &Shared, account: &str, stop: &dyn Fn() -> bool) -> Result<(), Fail> {
    let (Some(email), Some(root)) = (email_of(shared, account)?, root(shared)) else { return Ok(()) };
    let folders: Vec<String> = shared.read(|c| {
        let mut st = c.prepare_cached("SELECT path FROM folders WHERE account_id = ?1")?;
        let rows = st.query_map([account], |r| r.get(0))?.collect();
        rows
    })?;
    let Some(inbox) = folders.iter().find(|f| sync::is_inbox(f)).cloned() else { return Ok(()) };
    let name = account_name(&email);
    let mut files = Vec::new();
    walk(&root.join(&name), &name, &mut files);
    let rows: Vec<(i64, String, String)> = shared.read(|c| {
        let mut st = c.prepare_cached("SELECT id, folder, file FROM archived WHERE account_id = ?1")?;
        let rows = st.query_map([account], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect();
        rows
    })?;
    let named: HashSet<&str> = rows.iter().map(|r| r.2.as_str()).collect();
    let unnamed: Vec<&String> = files.iter().filter(|f| !named.contains(f.as_str())).collect();
    // Rows whose file is not where they say, looked for only when there is a file to give one.
    let mut missing: Vec<&(i64, String, String)> = rows.iter().filter(|r| !unnamed.is_empty() && !root.join(&r.2).exists()).collect();
    let by_dir: HashMap<String, &String> = folders.iter().map(|f| (folder_dir(&email, f), f)).collect();
    let mut batch = Vec::new();
    for file in unnamed {
        if stop() || shared.is_closing() {
            break;
        }
        let Some((dir, _)) = file.rsplit_once('/') else { continue };
        // A rename cut before its row learned the new name: the row takes it back.
        let cut = missing.iter().position(|r| {
            number(&r.2) == number(file) && (r.2.rsplit_once('/').is_some_and(|(d, _)| d == dir) || folder_dir(&email, &r.1) == dir)
        });
        if let Some(i) = cut {
            let id = missing.remove(i).0;
            let _files = lock(&FILES);
            if root.join(file).is_file() {
                sync::write_for(shared, account, |c| {
                    c.execute(
                        "UPDATE archived SET file = ?2 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM archived WHERE account_id = ?3 AND file = ?2)",
                        (id, file, account),
                    )
                })?;
            }
            continue;
        }
        let folder = by_dir.get(dir).map_or_else(|| inbox.clone(), |f| f.to_string());
        match found(&root.join(file), file.clone(), folder) {
            Some(f) => batch.push(f),
            None => shared.log(&format!("[archive] {account}: a kept file does not read as mail")),
        }
        if batch.len() == UNIT {
            list_found(shared, account, &root, std::mem::take(&mut batch))?;
        }
    }
    list_found(shared, account, &root, batch)?;
    // Names a cut run or the server's flags left behind.
    restow(shared, account, None, None);
    Ok(())
}

/// The rows of one batch of [`adopt`]'s files.
fn list_found(shared: &Shared, account: &str, root: &Path, batch: Vec<Found>) -> Result<(), Fail> {
    if batch.is_empty() {
        return Ok(());
    }
    shared.bulk_gate();
    let mut gens = HashMap::new();
    for f in &batch {
        gens.insert(f.folder.clone(), shared.list_gen(account, &f.folder)? + 1);
    }
    let mut added: HashMap<String, usize> = HashMap::new();
    {
        let _files = lock(&FILES);
        let listed = sync::write_for(shared, account, |c| {
            let mut listed = Vec::new();
            for f in &batch {
                let named: Option<i64> =
                    c.query_row("SELECT id FROM archived WHERE account_id = ?1 AND file = ?2", (account, &f.file), |r| r.get(0)).optional()?;
                if named.is_some() || !root.join(&f.file).is_file() {
                    continue;
                }
                // A uid no other row has until the row's id is known.
                c.execute("INSERT INTO archived (account_id, folder, uid, file) VALUES (?1, ?2, -1, ?3)", (account, &f.folder, &f.file))?;
                let id = c.last_insert_rowid();
                let uid = i64::from(BASE) + id;
                c.execute("UPDATE archived SET uid = ?2 WHERE id = ?1", (id, uid))?;
                let mut header = f.header.clone();
                header.uid = uid as u32;
                sync::insert_headers(c, account, &f.folder, std::slice::from_ref(&header), gens[&f.folder])?;
                c.execute(
                    "UPDATE messages SET date_ms = ?4, snippet = ?5 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3",
                    (account, &f.folder, uid, f.date_ms, &f.snippet),
                )?;
                listed.push(f.folder.clone());
            }
            Ok(listed)
        })?;
        for folder in listed {
            *added.entry(folder).or_default() += 1;
        }
    }
    for (folder, n) in added {
        index_own(shared, account, &folder)?;
        changed(shared, account, &folder, n, 0, 0)?;
        attach(shared, account, &folder)?;
    }
    Ok(())
}

/// At open: the accounts already stored get their unlisted files back without waiting for a sync.
/// The engine joins the thread when it drops.
pub(crate) fn start(shared: &Arc<Shared>) -> Option<std::thread::JoinHandle<()>> {
    let accounts: Vec<String> = shared
        .read(|c| {
            let mut st = c.prepare("SELECT id FROM accounts")?;
            let rows = st.query_map([], |r| r.get(0))?.collect();
            rows
        })
        .unwrap_or_default();
    if accounts.is_empty() {
        return None;
    }
    let weak: Weak<Shared> = Arc::downgrade(shared);
    let spawned = std::thread::Builder::new().name("mv-engine-adopt".into()).spawn(move || {
        crate::sync::background_qos();
        for account in accounts {
            let Some(shared) = weak.upgrade().filter(|s| !s.is_closing()) else { return };
            if let Err(f) = adopt(&shared, &account, &|| false) {
                shared.log(&format!("[archive] {account}: listing kept files: {:?}", failed(f)));
            }
        }
    });
    spawned.map_err(|e| shared.log(&format!("[archive] adopt thread: {e}"))).ok()
}

// ── Reading a kept message ──────────────────────────────────────────────────

/// The backend that reads `uid`: the kept file for a message only the phone holds, and for any
/// archived one of an IMAP account (its sections are the server's; Graph's and JMAP's are not, so
/// those ask the server, and [`lost`] follows when it no longer has the message). Else the server.
pub(crate) fn open_for<'a>(shared: &'a Shared, account: &str, folder: &str, uid: u32) -> Result<Box<dyn Backend + 'a>, Fail> {
    if uid >= BASE {
        return Ok(Box::new(Kept::read(read(shared, account, folder, uid)?)?));
    }
    let imap: Option<bool> = shared.read(|c| c.query_row("SELECT kind = 'imap' FROM accounts WHERE id = ?1", [account], |r| r.get(0)).optional())?;
    // A file that does not read, or parse, is no reason not to ask the server.
    if imap == Some(true) {
        if let Ok(kept @ Kept(_, Some(_))) = read(shared, account, folder, uid).and_then(Kept::read) {
            return Ok(Box::new(kept));
        }
    }
    backend::open(shared, account)
}

/// The server answered that `uid` is gone, before a pass noticed (one outside the window none
/// would): an archived message becomes the phone's own now.
pub(crate) fn lost(shared: &Shared, account: &str, folder: &str, uid: u32) {
    if let Err(f) = detach(shared, account, folder, Some(&[uid]), folder, true) {
        shared.log(&format!("[archive] {account} {folder} {uid}: {:?}", failed(f)));
    }
}

/// A kept message as a backend that reads: its parts, body and bytes. `None`: its file is gone.
pub(crate) struct Kept(pub(crate) Option<Vec<(PartInfo, Vec<u8>)>>, Option<Vec<u8>>);

impl Kept {
    pub(crate) fn read(raw: Option<Vec<u8>>) -> Result<Kept, Fail> {
        let parts = raw
            .as_deref()
            .map(mailvault_core::imap::parts::eml_parts)
            .transpose()
            .map_err(|e| Fail::Code(crate::accounts::Code::Invalid, format!("the kept message does not parse: {e}")))?;
        Ok(Kept(parts, raw))
    }
}

fn no<T>() -> Result<T, Fail> {
    Err(Fail::unsupported("a server request for a kept message"))
}

impl Backend for Kept {
    fn parts(&mut self, _: &FolderRow, _: u32) -> Result<Option<Vec<PartInfo>>, Fail> {
        Ok(self.0.as_ref().map(|parts| parts.iter().map(|(p, _)| p.clone()).collect()))
    }
    fn body(&mut self, folder: &FolderRow, uid: u32) -> Result<Option<RawBody>, Fail> {
        let Some(infos) = self.parts(folder, uid)? else { return Ok(None) };
        let (html, text) = crate::body::body_part_infos(&infos);
        let read = |p: Option<&PartInfo>| {
            let (_, bytes) = self.0.iter().flatten().find(|(q, _)| Some(&q.section) == p.map(|p| &p.section))?;
            Some(mailvault_core::imap::parts::decode_text(bytes, p?.charset.as_deref()))
        };
        let (html, text) = (read(html), read(text));
        Ok(Some(RawBody { parts: infos, html, text, attachments_unknown: false, truncated: false, subject: None }))
    }
    fn part_range(&mut self, _: &FolderRow, _: u32, section: &str, offset: u64, len: u32) -> Result<Option<Vec<u8>>, Fail> {
        let part = self.0.iter().flatten().find(|(p, _)| p.section == section);
        Ok(part.map(|(_, bytes)| bytes.iter().skip(offset as usize).take(len as usize).copied().collect()))
    }
    fn raw(&mut self, _: &FolderRow, _: u32) -> Result<Option<Vec<u8>>, Fail> {
        Ok(self.1.clone())
    }
    fn folders(&mut self) -> Result<Vec<FolderInfo>, Fail> {
        no()
    }
    fn select(&mut self, _: &str) -> Result<Selected, Fail> {
        no()
    }
    fn window(&mut self, _: &str, _: i64) -> Result<Window, Fail> {
        no()
    }
    fn headers(&mut self, _: &FolderRow, _: &[u32]) -> Result<Vec<Header>, Fail> {
        no()
    }
    fn flags(&mut self, _: &FolderRow, _: &[u32]) -> Result<Vec<(u32, Flags)>, Fail> {
        no()
    }
    fn search(&mut self, _: &FolderRow, _: &mailvault_core::imap::ServerSearch<'_>, _: usize) -> Result<Vec<Header>, Fail> {
        no()
    }
    fn apply(&mut self, _: &FolderRow, _: Kind, _: &[u32], _: Option<&str>, _: Option<&DeletePlan>, _: BeforeWire<'_>) -> Result<ApplyOutcome, Fail> {
        no()
    }
    fn send(&mut self, _: &mailvault_core::smtp::OutgoingEmail, _: &backend::Identity) -> Result<backend::SendOutcome, backend::SendFail> {
        no().map_err(|f| backend::SendFail::unsent(f, true))
    }
    fn file_sent(&mut self, _: &backend::SendOutcome, _: Option<&str>) -> Result<(), Fail> {
        no()
    }
    fn wait_for_change(&mut self, _: &FolderRow, _: &backend::Watch) -> Result<backend::Change, Fail> {
        no()
    }
}

#[cfg(test)]
mod tests {
    use super::folder_dir;

    #[test]
    fn a_folder_dir_is_readable_and_never_leaves_the_accounts_tree() {
        assert_eq!(folder_dir("A@Example.test", "Work/Sub"), "a@example.test/Work/Sub/cur");
        assert_eq!(folder_dir("a@example.test", "INBOX.Sent"), "a@example.test/INBOX.Sent/cur");
        for folder in ["../x", "a//b", "/etc", &"x".repeat(256)] {
            let dir = folder_dir("a@example.test", folder);
            assert!(dir.starts_with("a@example.test/~") && dir.ends_with("/cur") && dir.len() < 60, "{dir}");
        }
        assert!(folder_dir("../@x", "INBOX").starts_with('~'));
    }
}
