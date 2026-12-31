//! Saved views on the phone: desktop's views (core `app_db::views`), kept in the phone's core
//! `app.db` beside the tags and fields (`tags.rs` [`AppDb`]), and run over the phone's own search
//! index (`search.rs`, core `search_index` in `<data>/search.db`) with desktop's request building
//! (core `view_eval`). The index holds what the phone holds: a view on the phone finds only mail
//! inside each account's offline window (what the phone has synced), never the server's whole
//! mailbox.
//!
//! What differs from desktop's daemon (`handlers/views.rs`), and why:
//! - Rows come back from `mobile.db` (`search::join_back`), in the phone's list-row shape, not
//!   from desktop's custody and header cache.
//! - A tag or field condition names messages by `msg_key`. The phone keys a Graph or JMAP message
//!   with no Message-ID as `r:<remote id>` (`tags.rs`); the index spells that message
//!   `u:<folder>:<uid>` with the phone's uid, so such keys are translated through `remote_ids`
//!   before the index sees them (`msg_keys` and `excludeMessages` alike).
//! - The answered flag is the server's (`mobile.db` `answered`, from `\Answered` or JMAP
//!   `$answered`), indexed as desktop's `R`. Graph reports none, so a Graph message is never
//!   answered, as on desktop.
//! - The editor's suggestions read the phone's index, which keeps no display names: a sender is
//!   offered by its address.
//! - No attachment export, no keyword builder.
//! - Hide view mail is one pick for every folder (desktop's all-accounts layer; its per-account
//!   and per-folder picks are not on the phone); it reaches All Inboxes too (`rpc.rs`
//!   `all_inboxes_page`).
//!
//! # API
//!
//! - `mobile.views.list {}` -> `{views: [{id, name, icon, position, builtin, def}]}`: in order;
//!   desktop's three starters are seeded the first time (core `ensure_starters`, once).
//! - `mobile.views.save {view}` -> `{view}`: makes the view, or edits the one of that id (its
//!   position stays). A name has at most [`MAX_NAME_CHARS`] characters; a view the user made
//!   needs one. A new view beyond [`MAX_FREE_VIEWS`] of the user's own without Premium is
//!   `PREMIUM_REQUIRED`, as desktop's views page refuses it (the starters do not count).
//! - `mobile.views.delete {id}` -> `{views}`; `mobile.views.reorder {ids}` -> `{views}` (every
//!   view once, as core requires).
//! - `mobile.views.evaluate {viewId | def, cursor?, folder?, waiting?}` -> `{available, rows, total, cursor}`
//!   (`folder`: a `views.folders` row's targets, `{accountId: path}`, narrows the view to it;
//!   `waiting`: `{accountId: {folder: [uid]}}`, deleted or moved but its Undo still offered: not found): list
//!   rows (plus `accountId` and `folder`), newest first across accounts, [`PAGE`] index hits a page;
//!   `cursor` is where the page ended (core `PageKey`), null at the end. `available: false` (with `reason: "unavailable"`, no rows) when
//!   the phone has no search index this run.
//! - `mobile.views.conversations {messages: {accountId: {folder: [uid]}}}` -> `{rows}`: the rest of
//!   the conversations of a view's rows, for the list's threads (desktop's `threadRows` of
//!   `views.evaluate`): the mail they answer and are answered by in any folder but Trash, Junk and
//!   Drafts (your replies in Sent too), in the same row shape, none of `messages`.
//! - `mobile.views.setHidden {viewIds: [id] | null, viewIdsByAccount?, viewIdsByMailbox?}` ->
//!   `{available, members: {accountId: {folder: {uids, unread}}}}`: desktop's Hide view mail
//!   (`views.hidden_members`), an account's and a folder's own pick included (core `HidePicks`). Every message the
//!   picked views find is left out of the folder lists (`mobile.messages.page`, flat and threaded)
//!   until it is called again; `null` (or no index) turns the hide off. The page calls it when the
//!   pick changes and after each sync, so new mail in a view leaves the list too.
//! - `mobile.views.folders`, `.senders`, `.pickerMembers`, `.holding`: desktop's `views.folders`,
//!   `views.senders`, `views.picker_members` and `views.holding`, in their shapes (see each
//!   function).
//! - `mobile.views.counts {}` -> `{counts: {viewId: total}}`; `{}` without an index.
//! - `mobile.views.suggestSenders {prefix, accounts?, limit?}` -> `{senders: [{address, name,
//!   count}]}` and `mobile.views.suggestTerms {prefix, accounts?, offset?, limit?}` -> `{terms:
//!   [{term, count}]}`: the editor's typeahead (core `suggest_senders` / `suggest_terms`, as
//!   desktop's `views.suggest_*`), over the accounts named (none: every account); empty without
//!   an index.
//!
//! Threading: on the RPC thread. `app.db` is read first (the definition and the tag and field
//! identities), then `mobile.db` (the accounts, the key translation), then the search lock once per
//! request (one statement), then `mobile.db` again for the rows; no two are ever held at once.

use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use mailvault_core::app_db::views::{self as store, View, ViewDef};
use mailvault_core::search_index::{self, query, text::vault_dir_name};
use mailvault_core::view_eval::{self, HidePicks, ViewAccount};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// Index hits a page of a view reads (as `mobile.search.local`).
const PAGE: usize = 50;
/// Longest view name (desktop's field takes 80).
pub(crate) const MAX_NAME_CHARS: usize = 80;
/// Longest icon (a preset name or `emoji:<one emoji>`).
const MAX_ICON_CHARS: usize = 40;
/// How many views of its own a phone without Premium keeps, the starters aside: desktop's
/// `MAX_FREE_VIEWS`.
pub(crate) const MAX_FREE_VIEWS: usize = 3;

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn listed(shared: &Shared) -> Result<Vec<View>, RpcError> {
    shared
        .app_db
        .with(|c| {
            store::ensure_starters(c)?;
            store::list(c)
        })
        .map_err(internal)
}

pub(crate) fn list(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    Ok(json!({ "views": listed(engine.shared())? }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveParams {
    view: View,
}

/// A view as the phone stores it: checked and trimmed.
pub(crate) fn checked(view: View) -> Result<View, RpcError> {
    let id = view.id.trim().to_string();
    if id.is_empty() || id.chars().count() > 100 {
        return Err(RpcError::Invalid("a view needs an id".into()));
    }
    let name = view.name.trim().to_string();
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(RpcError::Invalid(format!("a view name has at most {MAX_NAME_CHARS} characters")));
    }
    if view.icon.chars().count() > MAX_ICON_CHARS {
        return Err(RpcError::Invalid("icon too long".into()));
    }
    Ok(View { id, name, ..view })
}

pub(crate) fn save(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SaveParams = parse(params)?;
    let view = checked(p.view)?;
    let shared = engine.shared();
    let premium = crate::premium::active(shared);
    let saved = shared
        .app_db
        .with(|c| {
            store::ensure_starters(c)?;
            let known = store::get(c, &view.id)?.is_some();
            let own = store::list(c)?.iter().filter(|saved| saved.builtin.is_none()).count();
            if !known && !premium && own >= MAX_FREE_VIEWS {
                return Ok(Err(RpcError::Premium("PREMIUM_REQUIRED")));
            }
            // Core refuses a view the user made with no name: the person's input, not a fault.
            Ok(store::save(c, &view).map_err(RpcError::Invalid))
        })
        .map_err(internal)??;
    Ok(json!({ "view": saved }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdParams {
    id: String,
}

pub(crate) fn delete(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: IdParams = parse(params)?;
    engine.shared().app_db.with(|c| store::delete(c, &p.id)).map_err(internal)?;
    Ok(json!({ "views": listed(engine.shared())? }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReorderParams {
    ids: Vec<String>,
}

pub(crate) fn reorder(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ReorderParams = parse(params)?;
    engine.shared().app_db.with(|c| Ok(store::reorder(c, &p.ids))).map_err(internal)?.map_err(RpcError::Invalid)?;
    Ok(json!({ "views": listed(engine.shared())? }))
}

/// Every account on the phone as a view runs over it: its address and the addresses it sends as
/// (its own for "to me" / "not from me"), and its folders by special use (`\Trash`, ...).
fn accounts(shared: &Shared) -> Result<Vec<ViewAccount>, RpcError> {
    shared
        .read(|c| {
            let rows: Vec<(String, String)> = {
                let mut st = c.prepare_cached("SELECT id, email FROM accounts ORDER BY id")?;
                let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                rows
            };
            let ids: Vec<String> = rows.iter().map(|(id, _)| id.clone()).collect();
            let own = crate::account_settings::own_addresses(c, &ids);
            let mut st = c.prepare_cached("SELECT path, special_use FROM folders WHERE account_id = ?1 AND special_use IS NOT NULL")?;
            let mut hidden = c.prepare_cached(
                "SELECT m.folder, m.uid FROM pending_actions p, json_each(p.uids_json) j
                 JOIN messages m ON m.account_id = p.account_id AND m.folder = p.folder AND m.uid = j.value
                 WHERE p.account_id = ?1 AND m.local_deleted = 1
                 UNION
                 SELECT o.folder, o.uid FROM pending_actions p, json_each(p.uids_json) j
                 JOIN messages m ON m.account_id = p.account_id AND m.folder = p.folder AND m.uid = j.value
                 JOIN messages o ON o.account_id = m.account_id AND o.gm_msgid = m.gm_msgid
                 WHERE p.account_id = ?1 AND m.local_deleted = 1 AND p.kind IN ('delete', 'purge')",
            )?;
            let mut out = Vec::with_capacity(rows.len());
            for (id, email) in rows {
                let mut aliases: Vec<String> = own["aliases"][&id].as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(|a| a["address"].as_str().map(str::to_string)).collect();
                if let Some(send_as) = own["sendAsAddresses"][&id].as_str().filter(|s| !s.trim().is_empty()) {
                    aliases.push(send_as.to_string());
                }
                let mut special_use = HashMap::new();
                for found in st.query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
                    let (path, use_) = found?;
                    special_use.entry(use_).or_insert(path);
                }
                // Hidden from the lists the moment it is deleted or moved, while the index keeps it
                // until the server has done it. Through the queue: `local_deleted` has no index.
                // Gmail takes a deleted message out of every label: the rows with its id go too,
                // and no other row, whatever its headers say.
                let mut gone: HashMap<String, Vec<u32>> = HashMap::new();
                for found in hidden.query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))? {
                    let (path, uid) = found?;
                    gone.entry(path).or_default().push(uid);
                }
                out.push(ViewAccount { gone, account_id: id, address: email, aliases, known_mailboxes: Vec::new(), special_use, ..ViewAccount::default() });
            }
            Ok(out)
        })
        .map_err(internal)
}

/// The index's spelling of each of `keys` for `account`: a phone `r:<remote id>` key (a Graph or
/// JMAP message with no Message-ID) becomes the index's `u:<folder>:<uid>` of the row holding that
/// remote id (two, when the message is in two folders); a key no row holds is dropped; every other
/// key is the index's already.
fn index_keys(shared: &Shared, account: &str, keys: &[String]) -> Result<Vec<String>, RpcError> {
    if !keys.iter().any(|k| k.starts_with("r:")) {
        return Ok(keys.to_vec());
    }
    shared
        .read(|c| {
            let mut st = c.prepare_cached("SELECT folder, uid FROM remote_ids WHERE account_id = ?1 AND remote_id = ?2")?;
            let mut out = Vec::with_capacity(keys.len());
            for key in keys {
                match key.strip_prefix("r:") {
                    None => out.push(key.clone()),
                    Some(remote) => {
                        for found in st.query_map((account, remote), |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
                            let (folder, uid) = found?;
                            out.push(format!("u:{}:{uid}", vault_dir_name(&folder)));
                        }
                    }
                }
            }
            Ok(out)
        })
        .map_err(internal)
}

/// The view's requests (`view_eval::batches`) with every key in the index's spelling.
fn requests(shared: &Shared, def: &ViewDef, accounts: &[ViewAccount], keys: &HashMap<String, Vec<String>>) -> Result<Vec<query::SearchRequest>, RpcError> {
    let mut index: HashMap<String, Vec<String>> = HashMap::with_capacity(keys.len());
    for (account, list) in keys {
        index.insert(account.clone(), index_keys(shared, account, list)?);
    }
    let now = mailvault_core::clock::now_secs();
    let mut out = Vec::new();
    for (mut request, group) in view_eval::batches(def, accounts, &index, now) {
        // A message kept out by hand is named by its phone key too.
        if request.exclude_keys.iter().any(|k| k.starts_with("r:")) {
            let mut all = Vec::new();
            for account in &group {
                all.extend(index_keys(shared, &account.account_id, &request.exclude_keys)?);
            }
            all.sort();
            all.dedup();
            request.exclude_keys = all;
        }
        out.push(request);
    }
    Ok(out)
}

/// The definition (`viewId` or `def`) and its tag and field identities per account: the `app.db`
/// part of a run, before any other lock.
fn prepared(engine: &Engine, params: &Value, accounts: &[ViewAccount]) -> Result<(ViewDef, HashMap<String, Vec<String>>), RpcError> {
    engine
        .shared()
        .app_db
        .with(|c| {
            // A starter opened before the list was ever asked for is there all the same.
            store::ensure_starters(c)?;
            let def = match view_eval::definition(c, params) {
                Ok(d) => d,
                Err(e) => return Ok(Err(RpcError::Invalid(e))),
            };
            let keys = view_eval::filter_keys(c, &def, accounts)?;
            Ok(Ok((def, keys)))
        })
        .map_err(internal)?
}

/// One index page of `request`; `None` without an index this run.
fn page_of(shared: &Shared, request: &query::SearchRequest) -> Result<Option<query::SearchPage>, RpcError> {
    let guard = search_index::lock(&shared.search.conn);
    let Some(c) = guard.as_ref() else { return Ok(None) };
    query::search(c, request).map(Some).map_err(internal)
}

/// How many messages `request` finds and how many of them are unread; `None` without an index.
fn count_of(shared: &Shared, request: &query::SearchRequest) -> Result<Option<(u64, u64)>, RpcError> {
    let guard = search_index::lock(&shared.search.conn);
    let Some(c) = guard.as_ref() else { return Ok(None) };
    query::count_with_unread(c, request).map(Some).map_err(internal)
}

fn unavailable() -> Value {
    json!({ "available": false, "reason": "unavailable", "rows": [], "total": 0, "cursor": null })
}

/// One folder of a view (a `views.folders` row's `targets`): each account's own path for it.
type Folder = std::collections::BTreeMap<String, String>;

/// The view narrowed to `folder`, as desktop's `view_batches`: per path, the accounts on it and the
/// definition with that one mailbox. An account `folder` names nothing on is left out.
fn narrowed(def: &ViewDef, accounts: &[ViewAccount], folder: Option<&Folder>) -> Vec<(ViewDef, Vec<ViewAccount>)> {
    let Some(folder) = folder else { return vec![(def.clone(), accounts.to_vec())] };
    let mut paths: Vec<&String> = folder.values().collect();
    paths.sort();
    paths.dedup();
    paths
        .into_iter()
        .filter(|path| def.mailboxes.is_empty() || def.mailboxes.contains(path))
        .map(|path| {
            let on_path = accounts.iter().filter(|a| folder.get(&a.account_id) == Some(path)).cloned().collect();
            (ViewDef { mailboxes: vec![path.clone()], ..def.clone() }, on_path)
        })
        .collect()
}

pub(crate) fn evaluate(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts = accounts(engine.shared())?;
    let (def, keys) = prepared(engine, &params, &accounts)?;
    let folder: Option<Folder> = match params.get("folder") {
        None | Some(Value::Null) => None,
        Some(f) => Some(serde_json::from_value(f.clone()).map_err(|e| RpcError::Invalid(format!("folder: {e}")))?),
    };
    let mut requests_all = Vec::new();
    for (def, on) in narrowed(&def, &accounts, folder.as_ref()) {
        requests_all.extend(requests(shared, &def, &on, &keys)?);
    }
    let requests = requests_all;
    let after = query::PageKey::from_param(&params);
    let waiting: HashMap<String, HashMap<String, Vec<u32>>> = match params.get("waiting") {
        None | Some(Value::Null) => HashMap::new(),
        Some(w) => serde_json::from_value(w.clone()).map_err(|e| RpcError::Invalid(format!("waiting: {e}")))?,
    };
    let waiting: Vec<(String, String, Vec<u32>)> =
        waiting.into_iter().flat_map(|(account, folders)| folders.into_iter().map(move |(folder, uids)| (account.clone(), folder, uids))).collect();
    let mut hits: Vec<(usize, query::SearchHit)> = Vec::new();
    let mut totals: Vec<usize> = Vec::with_capacity(requests.len());
    for (i, request) in requests.iter().enumerate() {
        let request = query::SearchRequest { limit: Some(PAGE + 1), after, waiting: waiting.clone(), ..request.clone() };
        let Some(page) = page_of(shared, &request)? else { return Ok(unavailable()) };
        totals.push(page.total as usize);
        hits.extend(page.hits.into_iter().map(|h| (i, h)));
    }
    let (hits, end) = query::newest_page(hits, PAGE);
    let page: Vec<query::SearchHit> = hits.into_iter().map(|(_, h)| h).collect();
    let folders = crate::search::folder_paths(engine)?;
    let rows = crate::search::join_back(engine, &folders, &page)?;
    let total: usize = totals.iter().sum();
    Ok(json!({ "available": true, "rows": rows, "total": total, "cursor": end }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConversationsParams {
    /// `{accountId: {folder: [uid]}}`
    messages: HashMap<String, HashMap<String, Vec<i64>>>,
}

/// `mobile.views.conversations`: see the module's API. One read of each account's ids, so it is
/// asked once for a listing and not per page of it.
pub(crate) fn conversations(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ConversationsParams = parse(params)?;
    let shared = engine.shared();
    let accounts = accounts(shared)?;
    let rows = shared
        .read(|c| {
            let mut out = Vec::new();
            for account in &accounts {
                let Some(folders) = p.messages.get(&account.account_id) else { continue };
                let seeds: HashSet<(String, i64)> = folders.iter().flat_map(|(folder, uids)| uids.iter().map(|uid| (folder.clone(), *uid))).collect();
                let special = |use_: &str| account.special_use.get(use_).map(String::as_str);
                let skip: HashSet<&str> = ["\\Trash", "\\Junk", "\\Drafts"].into_iter().filter_map(special).collect();
                for (folder, uid) in crate::threads::mates(c, &account.account_id, &seeds, special("\\Sent"), &skip)? {
                    let Some(mut row) = crate::threads::row_of(c, &account.account_id, &folder, uid)? else { continue };
                    row["accountId"] = json!(account.account_id);
                    row["folder"] = json!(folder);
                    out.push(row);
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    Ok(json!({ "rows": rows }))
}

pub(crate) fn counts(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts = accounts(engine.shared())?;
    let views = listed(shared)?;
    // Every message the view finds, and the unread among them (desktop's `viewCountMode` badge).
    let mut counts = serde_json::Map::new();
    let mut unread = serde_json::Map::new();
    for view in &views {
        let keys = shared.app_db.with(|c| view_eval::filter_keys(c, &view.def, &accounts)).map_err(internal)?;
        let (mut total, mut unseen) = (0u64, 0u64);
        for request in requests(shared, &view.def, &accounts, &keys)? {
            match count_of(shared, &request)? {
                Some((all, new)) => (total, unseen) = (total + all, unseen + new),
                // Zero would be a claim about the mail: no index, no counts.
                None => return Ok(json!({ "counts": {}, "unread": {} })),
            }
        }
        counts.insert(view.id.clone(), json!(total));
        unread.insert(view.id.clone(), json!(unseen));
    }
    Ok(json!({ "counts": counts, "unread": unread }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SuggestParams {
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    accounts: Vec<String>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

pub(crate) fn suggest_senders(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SuggestParams = parse(params)?;
    let guard = search_index::lock(&engine.shared().search.conn);
    let Some(c) = guard.as_ref() else { return Ok(json!({ "senders": [] })) };
    let found = query::suggest_senders(c, &p.accounts, &p.prefix, p.limit.unwrap_or(8).min(50)).map_err(internal)?;
    Ok(json!({ "senders": found }))
}

pub(crate) fn suggest_terms(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SuggestParams = parse(params)?;
    let guard = search_index::lock(&engine.shared().search.conn);
    let Some(c) = guard.as_ref() else { return Ok(json!({ "terms": [] })) };
    let found = query::suggest_terms(c, &p.accounts, &p.prefix, p.offset, p.limit.unwrap_or(20).min(50)).map_err(internal)?;
    Ok(json!({ "terms": found }))
}

/// Each `(account, vault dir)` the index names, as the folder path it stands for: the one path of
/// that name, or `None` when no folder or two folders spell it (a hit there is never guessed).
fn dir_paths(engine: &Engine) -> Result<HashMap<(String, String), Vec<String>>, RpcError> {
    let mut by_dir: HashMap<(String, String), Vec<String>> = HashMap::new();
    for (a, path) in crate::search::folder_paths(engine)? {
        by_dir.entry((a, vault_dir_name(&path))).or_default().push(path);
    }
    Ok(by_dir)
}

fn one_path<'a>(by_dir: &'a HashMap<(String, String), Vec<String>>, account: &str, dir: &str) -> Option<&'a String> {
    match by_dir.get(&(account.to_string(), dir.to_string())).map(Vec::as_slice) {
        Some([one]) => Some(one),
        _ => None,
    }
}

/// Where a folder sits in the list under a view, by its role on its account (desktop's `role_of`).
const ROLES: [(&str, &str); 5] = [("\\Sent", "sent"), ("\\Drafts", "drafts"), ("\\Archive", "archive"), ("\\Junk", "junk"), ("\\Trash", "trash")];
const ROLE_ORDER: [&str; 6] = ["inbox", "sent", "drafts", "archive", "junk", "trash"];

fn role_of(path: &str, account: &ViewAccount) -> Option<&'static str> {
    if path.eq_ignore_ascii_case("INBOX") {
        return Some("inbox");
    }
    ROLES.iter().find(|(use_, _)| account.special_use.get(*use_).is_some_and(|p| p == path)).map(|(_, role)| *role)
}

fn unavailable_list(key: &str) -> Value {
    json!({ "available": false, "reason": "unavailable", key: [] })
}

/// `mobile.views.folders {viewId | def, unread?}` -> `{available, folders: [{key, role?, name,
/// count, unread?, targets: {accountId: path}}]}`: desktop's `views.folders`, the folders a view
/// finds mail in, grouped across accounts by role (Sent is Sent whatever each account calls it),
/// else by path; inbox, sent, drafts, archive, junk, trash first, then by name.
pub(crate) fn folders(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts = accounts(engine.shared())?;
    let (def, keys) = prepared(engine, &params, &accounts)?;
    let with_unread = params.get("unread").and_then(Value::as_bool) == Some(true);
    let by_dir = dir_paths(engine)?;
    // key -> (role, (first account's position, its path), count, unread, targets)
    let mut groups: HashMap<String, (Option<&'static str>, (usize, String), u64, u64, Folder)> = HashMap::new();
    for request in requests(shared, &def, &accounts, &keys)? {
        let counted = {
            let guard = search_index::lock(&shared.search.conn);
            let Some(c) = guard.as_ref() else { return Ok(unavailable_list("folders")) };
            query::folder_counts(c, &request, with_unread).map_err(internal)?
        };
        for (account_id, dir, count, unread) in counted {
            let Some((position, account)) = accounts.iter().enumerate().find(|(_, a)| a.account_id == account_id) else { continue };
            let (path, role) = match one_path(&by_dir, &account_id, &dir) {
                Some(path) => (path.clone(), role_of(path, account)),
                None => (dir.clone(), None),
            };
            let key = role.map_or_else(|| format!("box:{path}"), str::to_owned);
            let entry = groups.entry(key).or_insert_with(|| (role, (position, path.clone()), 0, 0, Folder::new()));
            if position < entry.1 .0 {
                entry.1 = (position, path.clone());
            }
            entry.2 += count;
            entry.3 += unread;
            entry.4.insert(account_id, path);
        }
    }
    let mut list: Vec<_> = groups.into_iter().filter(|(_, g)| g.2 > 0).collect();
    let rank = |role: Option<&str>| role.and_then(|r| ROLE_ORDER.iter().position(|o| *o == r)).unwrap_or(ROLE_ORDER.len());
    list.sort_by(|(_, a), (_, b)| rank(a.0).cmp(&rank(b.0)).then_with(|| a.1 .1.to_lowercase().cmp(&b.1 .1.to_lowercase())));
    let folders: Vec<Value> = list
        .into_iter()
        .map(|(key, (role, (_, name), count, unread, targets))| {
            let mut folder = json!({ "key": key, "name": name, "count": count, "targets": targets });
            if with_unread {
                folder["unread"] = json!(unread);
            }
            if let Some(role) = role {
                folder["role"] = json!(role);
            }
            folder
        })
        .collect();
    Ok(json!({ "available": true, "folders": folders }))
}

/// `mobile.views.senders {viewId | def, limit?}` -> `{available, senders: [{address, name, count,
/// own}]}`: desktop's `views.senders`, who sends what the view's words find with its own sender
/// rules off (so a sender it keeps out stays offered), most mail first; `own`: an address of an
/// account in the view's scope. The phone's index keeps no display names: `name` is mostly empty.
pub(crate) fn senders(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts = accounts(engine.shared())?;
    let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(30).min(100) as usize;
    let (def, keys) = prepared(engine, &params, &accounts)?;
    let open = ViewDef { senders: Vec::new(), exclude_senders: Vec::new(), ..def };
    let own: Vec<String> = accounts
        .iter()
        .filter(|a| open.accounts.is_empty() || open.accounts.contains(&a.account_id))
        .flat_map(view_eval::own_addresses)
        .collect();
    let mut merged: std::collections::BTreeMap<String, (String, u64)> = std::collections::BTreeMap::new();
    for request in requests(shared, &open, &accounts, &keys)? {
        let counted = {
            let guard = search_index::lock(&shared.search.conn);
            let Some(c) = guard.as_ref() else { return Ok(unavailable_list("senders")) };
            query::sender_counts(c, &request, limit).map_err(internal)?
        };
        for sender in counted {
            let entry = merged.entry(sender.address).or_default();
            if entry.0.is_empty() {
                entry.0 = sender.name;
            }
            entry.1 += sender.count;
        }
    }
    let mut ranked: Vec<(String, String, u64)> = merged.into_iter().map(|(address, (name, count))| (address, name, count)).collect();
    ranked.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(limit);
    let senders: Vec<Value> =
        ranked.into_iter().map(|(address, name, count)| json!({ "address": address, "name": name, "count": count, "own": own.contains(&address) })).collect();
    Ok(json!({ "available": true, "senders": senders }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HoldingParams {
    account_id: String,
    folder: String,
    uid: u32,
}

/// `mobile.views.holding {accountId, folder, uid}` -> `{available, viewIds, messageId}`: desktop's
/// `views.holding`, the views that hold one message, in order, for a tapped notification.
/// `available: false` (with `reason`) without an index or when the index has no such message.
pub(crate) fn holding(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: HoldingParams = parse(params)?;
    let shared = engine.shared();
    let unavailable = |reason: &str| Ok(json!({ "available": false, "reason": reason, "viewIds": [] }));
    let accounts: Vec<ViewAccount> = accounts(engine.shared())?.into_iter().filter(|a| a.account_id == p.account_id).collect();
    let Some(page) = page_of(shared, &view_eval::one_message(&p.account_id, &p.folder, p.uid))? else { return unavailable("unavailable") };
    let Some(hit) = page.hits.first() else { return unavailable("notIndexed") };
    let views = listed(shared)?;
    let Some(mut held) = held_by(shared, &accounts, &p.folder, &[p.uid], &views)? else { return unavailable("unavailable") };
    let ids = held.remove(&p.uid).unwrap_or_default();
    Ok(json!({ "available": true, "viewIds": ids, "messageId": hit.message_id }))
}

/// Which of `views` hold each of `uids` of `folder` (`accounts`: its account alone), in their
/// order; `None` without an index.
fn held_by(shared: &Shared, accounts: &[ViewAccount], folder: &str, uids: &[u32], views: &[View]) -> Result<Option<HashMap<u32, Vec<String>>>, RpcError> {
    let mut held: HashMap<u32, Vec<String>> = HashMap::new();
    for view in views {
        if !view.def.mailboxes.is_empty() && !view.def.mailboxes.iter().any(|m| m == folder) {
            continue;
        }
        let keys = shared.app_db.with(|c| view_eval::filter_keys(c, &view.def, accounts)).map_err(internal)?;
        let requests = requests(shared, &view.def, accounts, &keys)?;
        for uid in uids {
            for request in &requests {
                let one = query::SearchRequest { mailboxes: Some(vec![folder.to_string()]), uid: Some(*uid), ..request.clone() };
                let guard = search_index::lock(&shared.search.conn);
                let Some(c) = guard.as_ref() else { return Ok(None) };
                if !query::member_keys(c, &one).map_err(internal)?.is_empty() {
                    held.entry(*uid).or_default().push(view.id.clone());
                    break;
                }
            }
        }
    }
    Ok(Some(held))
}

/// Which of the views named `ids` hold each of `uids`, for the background run's policy
/// (background.rs). Nothing without an index.
pub(crate) fn holding_among(shared: &Shared, account: &str, folder: &str, uids: &[u32], ids: &[Value]) -> Result<HashMap<u32, Vec<String>>, RpcError> {
    let views: Vec<View> = listed(shared)?.into_iter().filter(|v| ids.iter().any(|id| id == &json!(v.id))).collect();
    if views.is_empty() || uids.is_empty() {
        return Ok(HashMap::new());
    }
    let accounts: Vec<ViewAccount> = accounts(shared)?.into_iter().filter(|a| a.account_id == account).collect();
    Ok(held_by(shared, &accounts, folder, uids, &views)?.unwrap_or_default())
}

/// `mobile.views.pickerMembers {}` -> `{available, members: {viewId: {accountId: {folder:
/// [uid]}}}}`: desktop's `views.picker_members`, the hide picker's numbers: each view's own
/// messages, as the folder lists show them. A view with none listed is left out.
pub(crate) fn picker_members(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let accounts = accounts(engine.shared())?;
    let views: Vec<(String, ViewDef, HashMap<String, Vec<String>>)> = shared
        .app_db
        .with(|c| {
            store::ensure_starters(c)?;
            let mut out = Vec::new();
            for v in store::list(c)? {
                let keys = view_eval::filter_keys(c, &v.def, &accounts)?;
                out.push((v.id, v.def, keys));
            }
            Ok(out)
        })
        .map_err(internal)?;
    let by_dir = dir_paths(engine)?;
    // view -> (account, folder) -> uids
    let mut found: Vec<(String, std::collections::BTreeMap<(String, String), std::collections::BTreeSet<i64>>)> = Vec::new();
    for (id, def, keys) in &views {
        let mut per_view = std::collections::BTreeMap::new();
        for request in requests(shared, def, &accounts, keys)? {
            let hits = {
                let guard = search_index::lock(&shared.search.conn);
                let Some(c) = guard.as_ref() else { return Ok(json!({ "available": false, "members": {} })) };
                query::member_keys(c, &request).map_err(internal)?
            };
            for (account, dir, uid) in hits {
                let Some(folder) = one_path(&by_dir, &account, &dir) else { continue };
                per_view.entry((account, folder.clone())).or_insert_with(std::collections::BTreeSet::new).insert(i64::from(uid));
            }
        }
        found.push((id.clone(), per_view));
    }
    let mut members = serde_json::Map::new();
    engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!("SELECT 1 FROM messages WHERE {} AND uid = ?3", crate::rpc::LISTED))?;
            for (view, per_view) in &found {
                let mut boxes = serde_json::Map::new();
                for ((account, folder), uids) in per_view {
                    let mut listed: Vec<i64> = Vec::new();
                    for uid in uids {
                        if st.exists((account, folder, uid))? {
                            listed.push(*uid);
                        }
                    }
                    if listed.is_empty() {
                        continue;
                    }
                    let entry = boxes.entry(account.clone()).or_insert_with(|| json!({}));
                    entry[folder.as_str()] = json!(listed);
                }
                if !boxes.is_empty() {
                    members.insert(view.clone(), Value::Object(boxes));
                }
            }
            Ok(())
        })
        .map_err(internal)?;
    Ok(json!({ "available": true, "members": members }))
}

/// The messages Hide view mail leaves out, per `(account, folder)`.
pub(crate) type Hidden = HashMap<(String, String), HashSet<i64>>;

/// Whether the hide leaves `uid` of `account`'s `folder` out.
pub(crate) fn is_hidden(hidden: Option<&Hidden>, account: &str, folder: &str, uid: i64) -> bool {
    hidden.is_some_and(|h| h.get(&(account.to_string(), folder.to_string())).is_some_and(|s| s.contains(&uid)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetHiddenParams {
    view_ids: Option<Vec<String>>,
    #[serde(default)]
    view_ids_by_account: HashMap<String, Vec<String>>,
    #[serde(default)]
    view_ids_by_mailbox: HashMap<String, HashMap<String, Vec<String>>>,
}

pub(crate) fn set_hidden(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SetHiddenParams = parse(params)?;
    let shared = engine.shared();
    let Some(ids) = p.view_ids else {
        apply_hide(shared, None);
        return Ok(json!({ "available": true, "members": {} }));
    };
    let picks = HidePicks { default: Some(ids), by_account: p.view_ids_by_account, by_mailbox: p.view_ids_by_mailbox };
    let accounts = accounts(engine.shared())?;
    let views: Vec<(String, ViewDef, HashMap<String, Vec<String>>)> = shared
        .app_db
        .with(|c| {
            store::ensure_starters(c)?;
            let mut out = Vec::new();
            for v in store::list(c)? {
                if picks.names_anywhere(&v.id) {
                    let keys = view_eval::filter_keys(c, &v.def, &accounts)?;
                    out.push((v.id, v.def, keys));
                }
            }
            Ok(out)
        })
        .map_err(internal)?;
    let folders = crate::search::folder_paths(engine)?;
    let mut by_dir: HashMap<(String, String), Vec<String>> = HashMap::new();
    for (a, path) in &folders {
        by_dir.entry((a.clone(), vault_dir_name(path))).or_default().push(path.clone());
    }
    let mut hidden: Hidden = HashMap::new();
    for (view, def, keys) in &views {
        let picked: Vec<ViewAccount> = accounts.iter().filter(|a| picks.runs_for(view, &a.account_id)).cloned().collect();
        for request in requests(shared, def, &picked, keys)? {
            let hits = {
                let guard = search_index::lock(&shared.search.conn);
                let Some(c) = guard.as_ref() else {
                    drop(guard);
                    apply_hide(shared, None);
                    return Ok(json!({ "available": false, "members": {} }));
                };
                query::member_keys(c, &request).map_err(internal)?
            };
            for (account, dir, uid) in hits {
                // A name two folders share is ambiguous: neither list hides it.
                let Some([folder]) = by_dir.get(&(account.clone(), dir)).map(Vec::as_slice) else { continue };
                if picks.in_mailbox(view, &account, folder) {
                    hidden.entry((account, folder.clone())).or_default().insert(i64::from(uid));
                }
            }
        }
    }
    // Only what the lists hold, with how much of it is unread.
    let mut members = serde_json::Map::new();
    let mut kept: Hidden = HashMap::new();
    engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!("SELECT COALESCE(local_seen, seen) FROM messages WHERE {} AND uid = ?3", crate::rpc::LISTED))?;
            for ((account, folder), uids) in &hidden {
                let mut listed: Vec<i64> = Vec::new();
                let mut unread = 0;
                for uid in uids {
                    if let Some(seen) = st.query_row((account, folder, uid), |r| r.get::<_, bool>(0)).ok() {
                        listed.push(*uid);
                        unread += usize::from(!seen);
                    }
                }
                if listed.is_empty() {
                    continue;
                }
                listed.sort_unstable();
                let entry = members.entry(account.clone()).or_insert_with(|| json!({}));
                entry[folder.as_str()] = json!({ "uids": listed, "unread": unread });
                kept.insert((account.clone(), folder.clone()), listed.into_iter().collect());
            }
            Ok(())
        })
        .map_err(internal)?;
    apply_hide(shared, Some(kept));
    Ok(json!({ "available": true, "members": members }))
}

/// Puts `next` in place and tells the lists of every folder whose hidden set changed to load
/// again (a new list generation and `mobile.folder.changed`, as a sync does).
fn apply_hide(shared: &Shared, next: Option<Hidden>) {
    let next = next.map(std::sync::Arc::new);
    let old = std::mem::replace(&mut *crate::db::lock(&shared.view_hide), next.clone());
    let empty = HashSet::new();
    let get = |h: &Option<std::sync::Arc<Hidden>>, k: &(String, String)| h.as_ref().and_then(|h| h.get(k).cloned()).unwrap_or_else(|| empty.clone());
    let mut keys: HashSet<(String, String)> = HashSet::new();
    keys.extend(old.iter().flat_map(|h| h.keys().cloned()));
    keys.extend(next.iter().flat_map(|h| h.keys().cloned()));
    for key in keys {
        if get(&old, &key) == get(&next, &key) {
            continue;
        }
        let gen = shared.publish_list_gen(&key.0, &key.1, 0);
        shared.emit(
            crate::events::FOLDER_CHANGED,
            json!({ "accountId": key.0, "folder": key.1, "added": 0, "removed": 0, "updated": 0, "listGen": gen }),
        );
    }
}
