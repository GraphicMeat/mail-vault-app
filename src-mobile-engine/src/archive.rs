//! The phone's archive (desktop's Archive): a message's whole `.eml` kept in the app's own storage,
//! `<data_dir>/archive/<account hash>/<id>.eml`, named by a row of `archived` (`mobile.db`, schema
//! 12). Never aged out: it goes when it is unarchived, purged (Delete everywhere), or its account
//! is removed. Not Premium, as on desktop.
//!
//! While the server has the message, its list row is the server's and `archived.uid` names it. When
//! the server's copy leaves (deleted, moved, expunged, its folder dropped or renumbered), [`detach`]
//! gives the row a uid no server gives, [`BASE`] + the archive row's id, so it stays in the list as
//! the only copy: read from the file ([`open_for`]), its flags the phone's own ([`act`]). When the
//! same message turns up in that folder again (a move that landed, a new UIDVALIDITY, an undo),
//! [`attach`] gives the archive to the server's row and drops the other.
//!
//! - `mobile.archive.add {accountId, folder, uids}` -> `{archived: [uid], failed: [{uid, error}]}`:
//!   downloads each message and keeps it. One kept already counts as archived. A failure of the
//!   connection fails the rest with it.
//! - `mobile.archive.remove {accountId, folder, uids}` -> `{removed}`: an only copy goes to the
//!   deleted-mail bin first, and stays when the bin cannot take it.
//! - `mobile.archive.list {accountId, folder}` -> `{uids}`.
//!
//! ponytail: a corrupt `mobile.db` is rebuilt empty, and the files it named are then listed nowhere;
//! write each file's account and folder beside it and read them back in if that ever bites.
//!
//! Export .eml is `mobile.message.raw` (the kept file, no server asked) and `mobile.export.file`.

use crate::actions::Kind;
use crate::backend::{self, ApplyOutcome, Backend, BeforeWire, DeletePlan, Flags, FolderInfo, FolderRow, Header, RawBody, Selected, Window};
use crate::db::{Engine, Shared};
use crate::events::FOLDER_CHANGED;
use crate::rpc::{parse, RpcError};
use crate::sync::{self, Fail};
use mailvault_core::imap::PartInfo;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;

/// Uids from here up name a message only the phone holds (desktop's `importUid.js` range). SQL
/// that must see the server's rows alone says `uid < 3221225472`.
pub(crate) const BASE: u32 = 0xC000_0000;
/// Rows one write transaction moves.
const UNIT: usize = 25;
const DAY_MS: i64 = 86_400_000;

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

/// `account`'s kept files.
pub(crate) fn dir(shared: &Shared, account: &str) -> Option<PathBuf> {
    let hash = crate::offline::attachments_dir(shared, account)?;
    Some(shared.data_dir()?.join("archive").join(hash.file_name()?))
}

/// The kept file of `uid`: `None` when it is not archived.
fn file_of(shared: &Shared, account: &str, folder: &str, uid: u32) -> Result<Option<PathBuf>, Fail> {
    let name: Option<String> = shared.read(|c| {
        c.query_row("SELECT file FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid as i64), |r| r.get(0)).optional()
    })?;
    Ok(name.and_then(|n| dir(shared, account).map(|d| d.join(n))))
}

/// The kept bytes of `uid`: `None` when it is not archived or its file is gone. A file that is
/// there and does not read is a failure, never "nothing kept": the caller may be about to drop it.
pub(crate) fn read(shared: &Shared, account: &str, folder: &str, uid: u32) -> Result<Option<Vec<u8>>, Fail> {
    let Some(path) = file_of(shared, account, folder, uid)? else { return Ok(None) };
    match std::fs::read(&path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            shared.log(&format!("[archive] {account} {folder} {uid}: its file is gone"));
            Ok(None)
        }
        Err(e) => Err(Fail::Code(crate::accounts::Code::Invalid, format!("reading the kept message: {e}"))),
    }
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
    let (mut archived, mut lost): (Vec<u32>, Vec<Value>) = (Vec::new(), Vec::new());
    let mut backend: Option<Box<dyn Backend + '_>> = None;
    // The connection's failure: every later message fails with it, without another wait.
    let mut down: Option<&'static str> = None;
    for uid in p.uids {
        if file_of(shared, &p.account_id, &folder, uid).map_err(failed)?.is_some() {
            archived.push(uid);
            continue;
        }
        let kept = match down {
            Some(code) => Err(code),
            None => match keep(shared, &mut backend, &p.account_id, &here, uid) {
                Ok(true) => Ok(()),
                Ok(false) => Err("GONE"),
                Err(Fail::Code(code, why)) => {
                    shared.log(&format!("[archive] {} {folder} {uid}: {} {why}", p.account_id, code.as_str()));
                    if code != crate::accounts::Code::Invalid {
                        down = Some(code.as_str());
                    }
                    Err(code.as_str())
                }
                Err(f) => return Err(failed(f)),
            },
        };
        match kept {
            Ok(()) => archived.push(uid),
            Err(code) => lost.push(json!({ "uid": uid, "error": code })),
        }
    }
    Ok(json!({ "archived": archived, "failed": lost }))
}

/// Downloads `uid` and keeps it: the file first (durable), then its row. `false` when the server or
/// the list no longer has it.
fn keep<'a>(shared: &'a Shared, backend: &mut Option<Box<dyn Backend + 'a>>, account: &str, folder: &FolderRow, uid: u32) -> Result<bool, Fail> {
    if backend.is_none() {
        *backend = Some(backend::open(shared, account)?);
    }
    let Some(raw) = backend.as_mut().expect("opened above").raw(folder, uid)? else {
        return Ok(false);
    };
    let disk = |e: String| Fail::Code(crate::accounts::Code::Invalid, format!("keeping the message: {e}"));
    let dir = dir(shared, account).ok_or_else(|| disk("no data directory".into()))?;
    std::fs::create_dir_all(&dir).map_err(|e| disk(e.to_string()))?;
    let name = format!("{}.eml", mailvault_core::app_db::deleted::new_id());
    let path = dir.join(&name);
    mailvault_core::fsx::write_durable(&path, &raw).map_err(|e| disk(e.to_string()))?;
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
    Ok(made? == 1 || file_of(shared, account, &folder.path, uid)?.is_some())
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
        let Some(path) = file_of(shared, account, folder, uid)? else { continue };
        if uid >= BASE {
            let binned = read(shared, account, folder, uid).and_then(|raw| {
                let Some(raw) = raw else { return Ok(()) };
                crate::bin::keep(shared, account, folder, uid, &raw).map_err(|e| Fail::Code(crate::accounts::Code::Invalid, format!("deleted bin: {e}")))
            });
            if binned.is_err() {
                out = binned;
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
        let _ = std::fs::remove_file(path);
        removed += 1;
    }
    if left > 0 {
        crate::search::forget_gone(shared, account, folder, uids);
        changed(shared, account, folder, 0, left, 0)?;
    }
    out.map(|()| removed)
}

/// The archive rows of `uids` go, inside the caller's transaction (a purge that landed); their
/// files, for [`remove_files`] once it commits.
pub(crate) fn drop_in(c: &Connection, account: &str, folder: &str, uids: &[u32]) -> rusqlite::Result<Vec<String>> {
    let list = sync::uid_list(uids);
    let mut st = c.prepare(&format!("DELETE FROM archived WHERE account_id = ?1 AND folder = ?2 AND uid IN ({list}) RETURNING file"))?;
    let rows = st.query_map((account, folder), |r| r.get(0))?.collect();
    rows
}

pub(crate) fn remove_files(shared: &Shared, account: &str, files: &[String]) {
    let Some(dir) = dir(shared, account) else { return };
    for f in files {
        let _ = std::fs::remove_file(dir.join(f));
    }
}

/// The account is being removed: its kept files go (its rows went with its other rows).
pub(crate) fn forget_account(shared: &Shared, account: &str) {
    if let Some(dir) = dir(shared, account) {
        let _ = std::fs::remove_dir_all(dir);
    }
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
/// phone's own row goes.
pub(crate) fn attach(shared: &Shared, account: &str, folder: &str) -> Result<(), Fail> {
    let pairs: Vec<(i64, i64, i64)> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT a.id, a.uid,
                    (SELECT s.uid FROM messages s
                     WHERE s.account_id = a.account_id AND s.folder = a.folder AND s.date_ms BETWEEN m.date_ms - ?3 AND m.date_ms + ?3
                       AND s.uid < 3221225472 AND s.message_id = m.message_id AND s.from_address = m.from_address AND s.subject = m.subject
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
    let mut gone = Vec::new();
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
        }
    }
    crate::search::forget_gone(shared, account, folder, &gone);
    changed(shared, account, folder, 0, gone.len(), 0)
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
struct Kept(Option<Vec<(PartInfo, Vec<u8>)>>, Option<Vec<u8>>);

impl Kept {
    fn read(raw: Option<Vec<u8>>) -> Result<Kept, Fail> {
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
        Ok(Some(RawBody { parts: infos, html, text, attachments_unknown: false, truncated: false }))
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
    fn search(&mut self, _: &FolderRow, _: &str, _: usize) -> Result<Vec<Header>, Fail> {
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
