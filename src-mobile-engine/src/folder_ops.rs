//! Folder management on the phone: desktop's New folder, Rename, Move folder and Delete
//! (FolderContextMenu.jsx, FolderNameDialog.jsx, MoveFolderDialog.jsx, sidebar/FolderOps.jsx).
//!
//! - `mobile.folders.create {accountId, parent?, name}` -> `{path}`: `name` under `parent` (a stored
//!   path), or at the top.
//! - `mobile.folders.rename {accountId, path, name}` -> `{path}`: same parent, new last name.
//! - `mobile.folders.move {accountId, path, parent?}` -> `{path}`: same last name under `parent`, or
//!   at the top. Never into itself or one of its subfolders.
//! - `mobile.folders.delete {accountId, path, permanent?}` -> `{path}`: as desktop, a folder outside
//!   Trash moves into it (`path` is where it went); with `permanent` it is deleted with its
//!   subfolders (`path` null). One already inside Trash, or no Trash, without `permanent` is
//!   `INVALID`: nothing is deleted for good unless asked.
//!
//! An Outlook or JMAP folder's stored path is its id: it keeps it when it is renamed or moved, and
//! only the server knows what lies inside Trash. A `delete` without `permanent` of one that does
//! answers `{path, inTrash: true}` with nothing done: the page asks before it deletes for good.
//! Every other delete of one answers its `path`, gone or in Trash.
//!
//! Inbox and the special folders (Sent, Trash, ...) are never renamed, moved or deleted. A name
//! holds no delimiter. Each runs online, then lists the account's folders again (sync's folder
//! list), so `mobile.folders.list` shows the result at once; a renamed folder's mail is fetched
//! again under its new path by the next sync. Server failures answer `INTERNAL` with the sync code
//! (`NETWORK`, `AUTH_FAILED`, ...) as the message, never the server's text.

use crate::backend::FolderChange;
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use crate::sync::Fail;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    account_id: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    parent: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    permanent: bool,
}

struct Stored {
    special_use: Option<String>,
}

fn invalid(why: &str) -> RpcError {
    RpcError::Invalid(why.into())
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn folder(c: &Connection, account: &str, path: &str) -> rusqlite::Result<Option<Stored>> {
    c.query_row("SELECT special_use FROM folders WHERE account_id = ?1 AND path = ?2", (account, path), |r| {
        Ok(Stored { special_use: r.get(0)? })
    })
    .optional()
}

/// The account's hierarchy delimiter: the one its folders were listed with, else `/`.
fn delimiter(c: &Connection, account: &str) -> rusqlite::Result<String> {
    Ok(c
        .query_row(
            "SELECT delimiter FROM folders WHERE account_id = ?1 AND delimiter IS NOT NULL AND delimiter != '' LIMIT 1",
            [account],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_else(|| "/".into()))
}

fn trash(c: &Connection, account: &str) -> rusqlite::Result<Option<String>> {
    c.query_row(
        "SELECT path FROM folders WHERE account_id = ?1 AND (special_use = '\\Trash' COLLATE NOCASE OR (special_use IS NULL AND path = 'Trash' COLLATE NOCASE))
         ORDER BY special_use IS NULL LIMIT 1",
        [account],
        |r| r.get(0),
    )
    .optional()
}

fn subfolders(c: &Connection, account: &str, path: &str, d: &str) -> rusqlite::Result<Vec<String>> {
    let mut st = c.prepare_cached("SELECT path FROM folders WHERE account_id = ?1 AND substr(path, 1, ?3) = ?2")?;
    let prefix = format!("{path}{d}");
    let rows = st.query_map((account, &prefix, prefix.chars().count() as i64), |r| r.get::<_, String>(0))?;
    rows.collect()
}

fn protected(path: &str, f: &Stored) -> bool {
    path.eq_ignore_ascii_case("INBOX") || f.special_use.as_deref().is_some_and(|s| !s.trim().is_empty())
}

fn leaf<'a>(path: &'a str, d: &str) -> &'a str {
    path.rsplit_once(d).map_or(path, |(_, l)| l)
}

fn under(parent: Option<&str>, name: &str, d: &str) -> String {
    match parent {
        Some(p) => format!("{p}{d}{name}"),
        None => name.to_string(),
    }
}

fn clean_name(name: Option<&str>, d: &str) -> Result<String, RpcError> {
    let n = name.unwrap_or("").trim();
    if n.is_empty() || n.contains(d) {
        return Err(invalid("a folder name is required and holds no delimiter"));
    }
    Ok(n.to_string())
}

enum Op {
    /// A folder known by its id (Graph, JMAP).
    Keyed(FolderChange),
    Create(String),
    Rename(String, String),
    Delete(Vec<String>),
}

/// Runs `op` on the server, then lists the account's folders again.
/// Answers what [`Backend::change_folder`](crate::backend::Backend::change_folder) did for a keyed op.
fn run(engine: &Engine, account: &str, op: Op) -> Result<Option<String>, RpcError> {
    let shared = engine.shared();
    let done = (|| {
        let mut backend = crate::backend::open(shared, account)?;
        let mut id = None;
        match &op {
            Op::Keyed(change) => id = backend.change_folder(change)?,
            Op::Create(path) => backend.create_folder(path)?,
            Op::Rename(from, to) => {
                backend.rename_folder(from, to)?;
                // Its archived messages go with it, before the listing finds the old path gone.
                let (d, subs) = shared.read(|c| {
                    let d = delimiter(c, account)?;
                    let subs = subfolders(c, account, from, &d)?;
                    Ok((d, subs))
                })?;
                crate::archive::detach(shared, account, from, None, to, false)?;
                for sub in subs {
                    crate::archive::detach(shared, account, &sub, None, &format!("{to}{d}{}", &sub[from.len() + d.len()..]), false)?;
                }
            }
            Op::Delete(paths) => backend.delete_folders(paths)?,
        }
        crate::sync::sync_folder_list(shared, backend.as_mut(), account, &|| false)?;
        Ok(id)
    })();
    match done {
        Ok(id) => Ok(id),
        Err(Fail::Gone) => Err(invalid("unknown account")),
        Err(Fail::Closing) => Err(internal("the engine is closing")),
        Err(Fail::Code(code, _)) => {
            shared.log(&format!("[folders] {account}: {}", code.as_str()));
            Err(internal(code.as_str()))
        }
    }
}

fn exists(engine: &Engine, account: &str, path: &str) -> Result<bool, RpcError> {
    Ok(engine.read(|c| folder(c, account, path)).map_err(internal)?.is_some())
}

/// Whether the account's folders are known by their ids, not their place ([`FolderChange`]).
fn keyed(engine: &Engine, account: &str) -> Result<bool, RpcError> {
    let kind = engine.read(|c| c.query_row("SELECT kind FROM accounts WHERE id = ?1", [account], |r| r.get::<_, String>(0)).optional()).map_err(internal)?;
    Ok(kind.is_some_and(|k| k != "imap"))
}

/// A name for a keyed folder: any but an empty one, since no path is made of it.
fn plain_name(name: Option<&str>) -> Result<String, RpcError> {
    name.map(str::trim).filter(|n| !n.is_empty()).map(str::to_string).ok_or_else(|| invalid("a folder name is required"))
}

fn run_keyed(engine: &Engine, account: &str, change: FolderChange) -> Result<Value, RpcError> {
    Ok(json!({ "path": run(engine, account, Op::Keyed(change))? }))
}

fn movable(engine: &Engine, account: &str, path: &str) -> Result<String, RpcError> {
    let (f, d) = engine.read(|c| Ok((folder(c, account, path)?, delimiter(c, account)?))).map_err(internal)?;
    let f = f.ok_or_else(|| invalid("unknown folder"))?;
    if protected(path, &f) {
        return Err(invalid("Inbox and the special folders stay where they are"));
    }
    Ok(d)
}

pub(crate) fn create(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    if let Some(parent) = p.parent.as_deref() {
        if !exists(engine, &p.account_id, parent)? {
            return Err(invalid("unknown parent folder"));
        }
    }
    if keyed(engine, &p.account_id)? {
        return run_keyed(engine, &p.account_id, FolderChange::Create { parent: p.parent, name: plain_name(p.name.as_deref())? });
    }
    let d = engine.read(|c| delimiter(c, &p.account_id)).map_err(internal)?;
    let name = clean_name(p.name.as_deref(), &d)?;
    let path = under(p.parent.as_deref(), &name, &d);
    if exists(engine, &p.account_id, &path)? {
        return Err(invalid("a folder with that name is already there"));
    }
    run(engine, &p.account_id, Op::Create(path.clone()))?;
    Ok(json!({ "path": path }))
}

pub(crate) fn rename(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let path = p.path.clone().ok_or_else(|| invalid("path is required"))?;
    let d = movable(engine, &p.account_id, &path)?;
    if keyed(engine, &p.account_id)? {
        return run_keyed(engine, &p.account_id, FolderChange::Rename { path, name: plain_name(p.name.as_deref())? });
    }
    let name = clean_name(p.name.as_deref(), &d)?;
    let to = under(path.rsplit_once(d.as_str()).map(|(parent, _)| parent), &name, &d);
    if to == path {
        return Ok(json!({ "path": path }));
    }
    if exists(engine, &p.account_id, &to)? {
        return Err(invalid("a folder with that name is already there"));
    }
    run(engine, &p.account_id, Op::Rename(path, to.clone()))?;
    Ok(json!({ "path": to }))
}

pub(crate) fn move_folder(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let path = p.path.clone().ok_or_else(|| invalid("path is required"))?;
    let d = movable(engine, &p.account_id, &path)?;
    if let Some(parent) = p.parent.as_deref() {
        if parent == path || parent.starts_with(&format!("{path}{d}")) {
            return Err(invalid("a folder cannot move into itself"));
        }
        if !exists(engine, &p.account_id, parent)? {
            return Err(invalid("unknown parent folder"));
        }
    }
    if keyed(engine, &p.account_id)? {
        return run_keyed(engine, &p.account_id, FolderChange::Move { path, parent: p.parent });
    }
    let to = under(p.parent.as_deref(), leaf(&path, &d), &d);
    if to == path {
        return Ok(json!({ "path": path }));
    }
    if exists(engine, &p.account_id, &to)? {
        return Err(invalid("a folder with that name is already there"));
    }
    run(engine, &p.account_id, Op::Rename(path, to.clone()))?;
    Ok(json!({ "path": to }))
}

pub(crate) fn delete(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let path = p.path.clone().ok_or_else(|| invalid("path is required"))?;
    let d = movable(engine, &p.account_id, &path)?;
    if keyed(engine, &p.account_id)? {
        let change = if p.permanent { FolderChange::Destroy { path: path.clone() } } else { FolderChange::Bin { path: path.clone() } };
        return Ok(match run(engine, &p.account_id, Op::Keyed(change))? {
            None => json!({ "path": path, "inTrash": true }),
            id => json!({ "path": id }),
        });
    }
    let (bin, subs) = engine
        .read(|c| Ok((trash(c, &p.account_id)?, subfolders(c, &p.account_id, &path, &d)?)))
        .map_err(internal)?;
    let in_bin = bin.as_deref().is_some_and(|t| path.starts_with(&format!("{t}{d}")));
    if in_bin && !p.permanent {
        return Err(invalid("already in Trash: only a permanent delete"));
    }
    if p.permanent {
        let mut all = subs;
        all.push(path);
        run(engine, &p.account_id, Op::Delete(all))?;
        return Ok(json!({ "path": null }));
    }
    let bin = bin.ok_or_else(|| invalid("no Trash folder"))?;
    let to = under(Some(&bin), leaf(&path, &d), &d);
    if exists(engine, &p.account_id, &to)? {
        return Err(invalid("a folder with that name is already in Trash"));
    }
    run(engine, &p.account_id, Op::Rename(path, to.clone()))?;
    Ok(json!({ "path": to }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mock_imap::Mailbox;
    use std::sync::Arc;

    fn paths(e: &Engine, account: &str) -> Vec<String> {
        let mut v: Vec<String> = e
            .read(|c| {
                let mut st = c.prepare("SELECT path FROM folders WHERE account_id = ?1")?;
                let rows = st.query_map([account], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap();
        v.sort();
        v
    }

    #[test]
    fn creates_renames_moves_and_deletes_folders_on_the_server() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailboxes(vec![
            Mailbox::new("INBOX"),
            Mailbox::new("Trash").with_attrs(&["\\HasNoChildren", "\\Trash"]),
        ]));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let a = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &a, None);
        let call = |m: &str, v: Value| {
            let mut v = v;
            v["accountId"] = json!(a);
            e.rpc(m, v)
        };

        assert_eq!(call("mobile.folders.create", json!({ "name": "Projects" })).unwrap()["path"], "Projects");
        assert_eq!(call("mobile.folders.create", json!({ "parent": "Projects", "name": "2026" })).unwrap()["path"], "Projects/2026");
        assert_eq!(paths(&e, &a), ["INBOX", "Projects", "Projects/2026", "Trash"]);

        assert!(call("mobile.folders.create", json!({ "name": "a/b" })).is_err(), "no delimiter in a name");
        assert!(call("mobile.folders.create", json!({ "name": "Projects" })).is_err(), "already there");
        assert!(call("mobile.folders.rename", json!({ "path": "INBOX", "name": "X" })).is_err(), "Inbox stays");
        assert!(call("mobile.folders.delete", json!({ "path": "Trash" })).is_err(), "Trash stays");
        assert!(call("mobile.folders.move", json!({ "path": "Projects", "parent": "Projects/2026" })).is_err(), "not into itself");

        assert_eq!(call("mobile.folders.rename", json!({ "path": "Projects", "name": "Work" })).unwrap()["path"], "Work");
        assert_eq!(paths(&e, &a), ["INBOX", "Trash", "Work", "Work/2026"]);
        assert_eq!(call("mobile.folders.move", json!({ "path": "Work/2026" })).unwrap()["path"], "2026");
        assert_eq!(paths(&e, &a), ["2026", "INBOX", "Trash", "Work"]);

        assert_eq!(call("mobile.folders.delete", json!({ "path": "2026" })).unwrap()["path"], "Trash/2026");
        assert_eq!(paths(&e, &a), ["INBOX", "Trash", "Trash/2026", "Work"]);
        assert!(call("mobile.folders.delete", json!({ "path": "Trash/2026" })).is_err(), "in Trash only a permanent delete");
        assert_eq!(call("mobile.folders.delete", json!({ "path": "Trash/2026", "permanent": true })).unwrap()["path"], Value::Null);
        assert_eq!(call("mobile.folders.delete", json!({ "path": "Work", "permanent": true })).unwrap()["path"], Value::Null);
        assert_eq!(paths(&e, &a), ["INBOX", "Trash"]);
    }
}
