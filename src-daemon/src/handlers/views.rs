//! Saved-view RPCs.
//!
//! A view is a stored set of filters, evaluated here and never in the app: a
//! set difference against a partly loaded list is not a view, it is a guess.
//! The definition lives in `app.db`; the rows come from the search index, in
//! the same shape `mail_search` returns, so the list renders them unchanged.
use crate::handlers::common::{blocking, done};
use crate::handlers::vault_files::ExportJob;
use crate::ipc::RpcResponse;
use crate::state::DaemonState;
use mailvault_core::app_db;
use serde_json::Value;
use std::sync::Arc;

use app_db::views::{self, View, ViewDef};
use mailvault_core::search_index::query::{newest_page, PageKey, SearchHit, SearchPage, SearchRequest, MAX_LIMIT};
// What a view asks the index, worked out in core so the phone engine asks the same.
use mailvault_core::view_eval::{definition, filter_keys, own_addresses, request_for, HidePicks, ViewAccount as Account};
use std::collections::HashMap;

/// One message a search put on screen.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    account_id: String,
    mailbox: String,
    uid: u32,
    /// What the caller read of the message (`views.copies`): its Message-ID and
    /// its folder's identity. The uid names another message once either differs.
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    native_identity: Option<mailvault_core::imap::NativeHeaderIdentity>,
}

fn json_of<T: serde::Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// The accounts a call runs over, each with the folders of the daemon's own
/// cached folder list added (`ViewAccount::fill_from_listing`): the app sends
/// only the folders of accounts it showed lately, and a folder missing here
/// reads as local-only, so its mail would be neither counted nor hidden.
fn accounts_of(state: &Arc<DaemonState>, params: &Value) -> Result<Vec<Account>, String> {
    let mut accounts: Vec<Account> =
        serde_json::from_value(params.get("accounts").cloned().unwrap_or(Value::Null)).map_err(|e| format!("accounts: {e}"))?;
    for account in &mut accounts {
        if let Some(listing) = crate::handlers::mail_search::cached_folder_listing(state, &account.account_id) {
            account.fill_from_listing(&listing);
        }
        if !account.gone.is_empty() && crate::handlers::vault_flags::shares_flags_across_folders(state, &account.account_id) {
            hide_label_copies(state, account);
        }
    }
    Ok(accounts)
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if !method.starts_with("views.") {
        return None;
    }
    let state = Arc::clone(state);
    let params = params.clone();
    if method == "views.export_attachments" {
        let Some(job_id) = params.get("jobId").and_then(Value::as_str).map(str::to_owned) else {
            return Some(done(id, Err("Missing jobId".to_string())));
        };
        if params.get("destDir").and_then(Value::as_str).is_none_or(str::is_empty) {
            return Some(done(id, Err("Missing destDir".to_string())));
        }
        // A job (`vault_files::ExportJob`): answered at once, reported in frames.
        let mut job = ExportJob::new(&state, job_id.clone(), 0);
        tokio::spawn(async move {
            let _ = blocking(move || {
                let result = export_attachments(&state, &params, &mut job);
                job.finish(result);
            })
            .await;
        });
        return Some(done(id, Ok(serde_json::json!({ "jobId": job_id }))));
    }
    let method = method.to_string();
    Some(done(id, blocking(move || run(&state, &method, &params)).await.and_then(|r| r)))
}

/// Every real attachment the view finds, flat in one folder the person
/// picked. The app narrows the definition first when a person picked one
/// month or year out of the range; `hasAttachments` is forced here so a view
/// without it cannot walk every message in the vault. A search is not a view
/// (its targets span folders and servers a definition cannot name), so it
/// hands over the rows on screen as `messages`. Progress is counted in
/// messages: how many files a view holds is unknown until each is parsed.
fn export_attachments(state: &Arc<DaemonState>, params: &Value, job: &mut ExportJob) -> Result<Value, String> {
    let app_dir = state.app_dir.as_path();
    let dest_dir = params.get("destDir").and_then(Value::as_str).filter(|d| !d.is_empty()).ok_or("Missing destDir")?;
    let messages = match params.get("messages") {
        Some(list) => serde_json::from_value::<Vec<Message>>(list.clone())
            .map_err(|e| format!("messages: {e}"))?
            .into_iter()
            .map(|m| (m.account_id, m.mailbox, m.uid))
            .collect(),
        None => {
            let accounts = accounts_of(state, params)?;
            let (mut def, keys) = app_db::with(app_dir, |conn| {
                let def = definition(conn, params)?;
                Ok((def.clone(), filter_keys(conn, &def, &accounts)?))
            })?;
            def.has_attachments = true;
            messages_of(state, &def, &accounts, &keys, folder_param(params)?.as_ref())?
        }
    };
    // An unreachable vault fails the export whole, as before; a message it
    // has no copy of comes from the server (`raw_message`).
    crate::handlers::common::vault_root(state)?;
    // Called on a blocking thread (`route`), so it may wait here.
    let handle = tokio::runtime::Handle::current();
    let total = messages.len();
    json_of(mailvault_core::vault_files::export_many_attachments(
        &messages,
        std::path::Path::new(dest_dir),
        &mut |account_id, mailbox, uid| handle.block_on(crate::raw_message::raw_message(state, account_id, mailbox, uid, true)).map(|raw| raw.to_vec()),
        &mut |done| job.step(done, total, None),
    )?)
}

fn run(state: &Arc<DaemonState>, method: &str, params: &Value) -> Result<Value, String> {
    let reply = answer(state, method, params)?;
    // A saved view on screen, not select-all (an action on what it selects),
    // the editor's preview (a new question per keystroke)
    // nor a page further down the list.
    let saved_view = params.get("viewId").is_some()
        && params.get("members").and_then(Value::as_bool) != Some(true)
        && params.get("cursor").is_none_or(Value::is_null);
    Ok(match method {
        "views.evaluate" if saved_view => remembered(state, method, params, reply),
        "views.folders" | "views.counts" | "views.hidden_members" => remembered(state, method, params, reply),
        _ => reply,
    })
}

/// Keeps an answer the index gave, or stands in the last one for an index
/// that cannot answer yet (closed after a relaunch, or building): the views
/// show what they held and their mail stays out of the folders, until the
/// index opens and the app asks again. Marked `stale` where the reply has
/// room for it. Never for an index turned off: nothing would replace it.
fn remembered(state: &DaemonState, method: &str, params: &Value, reply: Value) -> Value {
    let app_dir = state.app_dir.as_path();
    // `views.counts` has no `available`: `{}` is its "cannot answer".
    let answered = match reply.get("available") {
        Some(available) => available.as_bool() == Some(true),
        None => reply.as_object().is_some_and(|counts| !counts.is_empty()),
    };
    if answered {
        last_answer::keep(app_dir, method, params, &reply);
        return reply;
    }
    if crate::search_index::is_off(&state.search_index) {
        return reply;
    }
    match last_answer::recall(app_dir, method, params) {
        Some(mut old) => {
            if old.get("available").is_some() {
                old["stale"] = Value::Bool(true);
            }
            old
        }
        None => reply,
    }
}

/// The last answer of each view call, one file per question
/// (`view-answers/<sha256>.json` in the app dir). The question is the call
/// without its account details, which change with every folder listing, but
/// with the account ids: a different set of accounts is a different question.
mod last_answer {
    use serde_json::Value;
    use sha2::{Digest, Sha256};
    use std::path::{Path, PathBuf};

    fn path(app_dir: &Path, method: &str, params: &Value) -> PathBuf {
        let mut ids: Vec<String> = params
            .get("accounts")
            .and_then(Value::as_array)
            .map(|accounts| {
                accounts.iter().filter_map(|a| a.get("accountId").and_then(Value::as_str).map(str::to_owned)).collect()
            })
            .unwrap_or_default();
        ids.sort();
        let mut question = params.clone();
        if let Some(map) = question.as_object_mut() {
            map.remove("accounts");
        }
        let key = serde_json::json!([method, question, ids]).to_string();
        app_dir.join("view-answers").join(format!("{:x}.json", Sha256::digest(key.as_bytes())))
    }

    /// Written only when it changed, and through a rename so a reader never
    /// sees half of it. A failure costs the next relaunch its head start.
    pub(super) fn keep(app_dir: &Path, method: &str, params: &Value, reply: &Value) {
        let file = path(app_dir, method, params);
        let Ok(bytes) = serde_json::to_vec(reply) else { return };
        if std::fs::read(&file).is_ok_and(|old| old == bytes) {
            return;
        }
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(file.parent().unwrap_or(app_dir))?;
            let tmp = file.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
            std::fs::write(&tmp, &bytes)?;
            std::fs::rename(&tmp, &file).inspect_err(|_| {
                let _ = std::fs::remove_file(&tmp);
            })
        };
        if let Err(error) = write() {
            tracing::warn!("views: could not keep the last answer of {method}: {error}");
        }
    }

    pub(super) fn recall(app_dir: &Path, method: &str, params: &Value) -> Option<Value> {
        serde_json::from_slice(&std::fs::read(path(app_dir, method, params)).ok()?).ok()
    }
}

fn answer(state: &Arc<DaemonState>, method: &str, params: &Value) -> Result<Value, String> {
    let app_dir = state.app_dir.as_path();
    match method {
        "views.list" => app_db::with(app_dir, |conn| {
            views::ensure_starters(conn)?;
            json_of(views::list(conn)?)
        }),
        "views.save" => {
            let view: View =
                serde_json::from_value(params.get("view").cloned().unwrap_or(Value::Null)).map_err(|e| format!("view: {e}"))?;
            app_db::with(app_dir, |conn| json_of(views::save(conn, &view)?))
        }
        "views.delete" => {
            let id = params.get("id").and_then(Value::as_str).ok_or("Missing id")?.to_string();
            app_db::with(app_dir, |conn| views::delete(conn, &id).map(|_| Value::Null))
        }
        "views.reorder" => {
            let ids: Vec<String> = serde_json::from_value(params.get("ids").cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("ids: {e}"))?;
            app_db::with(app_dir, |conn| views::reorder(conn, &ids).map(|_| Value::Null))
        }
        "views.evaluate" => {
            let accounts = accounts_of(state, params)?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(500) as usize;
            // One folder of the view (`views.folders` targets): account -> mailbox.
            let folder = folder_param(params)?;
            // Every app.db read happens here, before the index lock is taken.
            let (def, keys) = app_db::with(app_dir, |conn| {
                let def = definition(conn, params)?;
                Ok((def.clone(), filter_keys(conn, &def, &accounts)?))
            })?;
            // `members`: every message the view finds, past the rows the list
            // renders, for select-all. Named, never rendered.
            if params.get("members").and_then(Value::as_bool) == Some(true) {
                return match members_of(state, &def, &accounts, &keys, folder.as_ref())? {
                    Err(reason) => Ok(serde_json::json!({ "available": false, "reason": reason, "members": [] })),
                    Ok(members) => {
                        let total = members.len();
                        Ok(serde_json::json!({ "available": true, "members": members, "total": total }))
                    }
                };
            }
            // `cursor`: the last reply's, for the page after it.
            evaluate(state, &def, &accounts, &keys, limit, folder.as_ref(), PageKey::from_param(params))
        }
        // The other folder copies of these messages, for a delete that leaves
        // none: `{ copies: [Member + copyOf: { mailbox, uid }], unproved }`, the
        // last counting possible copies nothing proved or disproved. Each message
        // carries the `messageId` (and `nativeIdentity`) the caller read.
        "views.copies" => {
            let accounts = accounts_of(state, params)?;
            let messages: Vec<Message> =
                serde_json::from_value(params.get("messages").cloned().unwrap_or(Value::Null)).map_err(|e| format!("messages: {e}"))?;
            // On a blocking thread (`route`), so it may wait here.
            let (copies, unproved) = tokio::runtime::Handle::current().block_on(copies_of(state, &accounts, &messages))?;
            Ok(serde_json::json!({ "copies": copies, "unproved": unproved }))
        }
        // The saved views that hold one message, in sidebar order, for a clicked
        // notification: `{ available, viewIds, messageId }`. A message the index
        // has not read yet is `available: false`, `reason: "notIndexed"`: ask again.
        "views.holding" => {
            let message: Message = serde_json::from_value(params.clone()).map_err(|e| format!("message: {e}"))?;
            let unavailable = |reason: &str| Ok(serde_json::json!({ "available": false, "reason": reason, "viewIds": [] }));
            let accounts = accounts_of(state, params)?;
            let Some(account) = accounts.iter().find(|a| a.account_id == message.account_id) else {
                return Err(format!("no such account: {}", message.account_id));
            };
            let (all, keys) = app_db::with(app_dir, |conn| {
                views::ensure_starters(conn)?;
                let all = views::list(conn)?;
                let keys = all.iter().map(|view| filter_keys(conn, &view.def, std::slice::from_ref(account))).collect::<Result<Vec<_>, _>>()?;
                Ok((all, keys))
            })?;
            let itself = mailvault_core::view_eval::one_message(&account.account_id, &message.mailbox, message.uid);
            let hits = match crate::search_index::search_page_reply(&state.search_index, &itself)? {
                Ok(reply) => reply.page.hits,
                Err(reason) => return unavailable(reason),
            };
            let Some(hit) = hits.into_iter().next() else { return unavailable("notIndexed") };
            let now = mailvault_core::clock::now_secs();
            let mut ids = Vec::new();
            for (view, keys) in all.iter().zip(&keys) {
                let Some(request) = mailvault_core::view_eval::holding(&view.def, account, keys, now, &message.mailbox, message.uid) else { continue };
                match crate::search_index::member_keys(&state.search_index, &request)? {
                    Ok(found) if !found.is_empty() => ids.push(&view.id),
                    Ok(_) => {}
                    Err(reason) => return unavailable(reason),
                }
            }
            Ok(serde_json::json!({ "available": true, "viewIds": ids, "messageId": hit.message_id }))
        }
        // The folders an open view finds mail in, for the sidebar under it:
        // `{ available, folders: [{ key, role?, name, count, targets }] }`.
        // Always the whole view, never one folder of it. A folder holding none
        // of its mail is left out.
        "views.folders" => {
            let accounts = accounts_of(state, params)?;
            let (def, keys) = app_db::with(app_dir, |conn| {
                let def = definition(conn, params)?;
                Ok((def.clone(), filter_keys(conn, &def, &accounts)?))
            })?;
            let unread = params.get("unread").and_then(Value::as_bool) == Some(true);
            folders(state, &def, &accounts, &keys, unread)
        }
        // Who sends what the view's words find, for the builder's "keep these
        // out" suggestions: `{ available, senders: [{ address, name, count,
        // own }] }`. The view's own sender rules are left off, so a sender it
        // blocks stays on the list to be allowed again.
        "views.senders" => {
            let accounts = accounts_of(state, params)?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(30).min(100) as usize;
            let (def, keys) = app_db::with(app_dir, |conn| {
                let def = definition(conn, params)?;
                Ok((def.clone(), filter_keys(conn, &def, &accounts)?))
            })?;
            senders(state, &def, &accounts, &keys, limit)
        }
        "views.counts" => {
            let accounts = accounts_of(state, params)?;
            let (all, keys) = app_db::with(app_dir, |conn| {
                views::ensure_starters(conn)?;
                let all = views::list(conn)?;
                let mut keys = HashMap::new();
                for view in &all {
                    keys.insert(view.id.clone(), filter_keys(conn, &view.def, &accounts)?);
                }
                Ok((all, keys))
            })?;
            // `unread`: each view answers `{ total, unread }`, counted in one
            // statement per batch, rather than its total alone.
            let with_unread = params.get("unread").and_then(Value::as_bool) == Some(true);
            // Custody read once for the whole refresh, not once per view.
            let seen = if with_unread {
                let ids: Vec<String> = accounts.iter().map(|account| account.account_id.clone()).collect();
                crate::search_index::read_state_for(&state.search_index, &ids)
            } else {
                Vec::new()
            };
            let mut counts = serde_json::Map::new();
            for view in &all {
                let empty = HashMap::new();
                let per_view = keys.get(&view.id).unwrap_or(&empty);
                if with_unread {
                    let Ok((total, unread)) = count_with_unread(state, &view.def, &accounts, per_view, &seen)? else {
                        return Ok(Value::Object(serde_json::Map::new()));
                    };
                    counts.insert(view.id.clone(), serde_json::json!({ "total": total, "unread": unread }));
                    continue;
                }
                let reply = evaluate(state, &view.def, &accounts, per_view, 0, None, None)?;
                // Zero is a claim about the mail. An index that cannot answer
                // has not made it, so the whole reply is empty rather than a
                // column of confident noughts.
                if reply.get("available").and_then(Value::as_bool) != Some(true) {
                    return Ok(Value::Object(serde_json::Map::new()));
                }
                counts.insert(view.id.clone(), reply.get("total").and_then(Value::as_u64).unwrap_or(0).into());
            }
            Ok(Value::Object(counts))
        }
        // Every message any saved view finds, per account and mailbox, for
        // the list that hides view mail. Background work: not foreground.
        // `viewIds` narrows it to the views the person picked; absent is all.
        // `viewIdsByMailbox` (account -> mailbox -> ids) is a folder's own
        // pick, which replaces `viewIds` in that folder alone.
        "views.hidden_members" => {
            let accounts = accounts_of(state, params)?;
            let picked: Option<Vec<String>> = params
                .get("viewIds")
                .map(|ids| serde_json::from_value(ids.clone()).map_err(|e| format!("viewIds: {e}")))
                .transpose()?;
            let picks = HidePicks {
                default: picked,
                by_account: optional_param(params, "viewIdsByAccount")?,
                by_mailbox: optional_param(params, "viewIdsByMailbox")?,
            };
            let (all, keys) = app_db::with(app_dir, |conn| {
                views::ensure_starters(conn)?;
                let mut all = views::list(conn)?;
                // A view only some account or folder picked still runs, for it.
                all.retain(|view| picks.names_anywhere(&view.id));
                let mut keys = HashMap::new();
                for view in &all {
                    keys.insert(view.id.clone(), filter_keys(conn, &view.def, &accounts)?);
                }
                Ok((all, keys))
            })?;
            hidden_members(state, &all, &accounts, &keys, &picks)
        }
        // The hide picker's numbers: each view's own members per account and
        // mailbox, as the lists show them. Background work, as above.
        "views.picker_members" => {
            let accounts = accounts_of(state, params)?;
            let (all, keys) = app_db::with(app_dir, |conn| {
                views::ensure_starters(conn)?;
                let all = views::list(conn)?;
                let mut keys = HashMap::new();
                for view in &all {
                    keys.insert(view.id.clone(), filter_keys(conn, &view.def, &accounts)?);
                }
                Ok((all, keys))
            })?;
            picker_members(state, &all, &accounts, &keys)
        }
        // The reader pane's view builder: the open message's distinctive
        // words. Foreground: a person is looking at the message.
        "views.keywords" => keywords(state, params),
        // The senders and subjects behind one of those words, on hover.
        "views.keyword_detail" => keyword_detail(state, params),
        // The editor's sender typeahead: `[{ address, name, count }]`, from
        // the same index the view runs on. No accounts named is every account.
        "views.suggest_senders" => {
            let prefix = params.get("prefix").and_then(Value::as_str).unwrap_or("");
            let accounts: Vec<String> = serde_json::from_value(params.get("accounts").cloned().unwrap_or(Value::Null))
                .unwrap_or_default();
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(8).min(50) as usize;
            json_of(crate::search_index::suggest_senders(&state.search_index, &accounts, prefix, limit)?)
        }
        // The editor's query-field typeahead: `[{ term, count }]`, 20 per
        // page by default. No accounts named is every account.
        "views.suggest_terms" => {
            let prefix = params.get("prefix").and_then(Value::as_str).unwrap_or("");
            let accounts: Vec<String> = serde_json::from_value(params.get("accounts").cloned().unwrap_or(Value::Null))
                .unwrap_or_default();
            let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20).min(50) as usize;
            json_of(crate::search_index::suggest_terms(&state.search_index, &accounts, prefix, offset, limit)?)
        }
        _ => Err(format!("Unknown method: {method}")),
    }
}

/// Candidate words of a message probed against the index.
const KEYWORD_CANDIDATES: usize = 150;
/// Ranked words a `views.keywords` reply holds.
const KEYWORDS_KEPT: usize = 15;
/// Reference numbers and street addresses it holds, each.
const KEYWORD_IDENTIFIERS_KEPT: usize = 6;
const KEYWORD_PHRASES_KEPT: usize = 6;
/// Candidate words read from attachment text.
const KEYWORD_ATTACHMENT_CANDIDATES: usize = 60;
/// `views.keywords` replies kept, most recently used last.
const KEYWORD_CACHE_CAP: usize = 64;
/// Hits a `views.keyword_detail` aggregates (the index's per-query cap).
const DETAIL_HITS: usize = 2000;
/// Senders and subjects a `views.keyword_detail` reply names.
const DETAIL_TOP: usize = 10;

/// Recent `views.keywords` replies. Reopening a message asks again, and its
/// answer is a read of the message plus up to 150 index probes that move only
/// as the mailbox grows.
fn keyword_cache() -> &'static std::sync::Mutex<std::collections::VecDeque<(String, Value)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::VecDeque<(String, Value)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn cached_keywords(key: &str) -> Option<Value> {
    let mut cache = keyword_cache().lock().unwrap_or_else(|p| p.into_inner());
    let at = cache.iter().position(|(k, _)| k == key)?;
    let entry = cache.remove(at)?;
    let reply = entry.1.clone();
    cache.push_back(entry);
    Some(reply)
}

fn cache_keywords(key: String, reply: Value) {
    let mut cache = keyword_cache().lock().unwrap_or_else(|p| p.into_inner());
    cache.retain(|(k, _)| *k != key);
    cache.push_back((key, reply));
    while cache.len() > KEYWORD_CACHE_CAP {
        cache.pop_front();
    }
}

/// `{ available, keywords: [{ term, tf, df, kind, source }] }`: the open
/// message's most distinctive terms. `kind` is `identifier` (a reference
/// number, at most 6), `phrase` (a street address, at most 6) or `word` (at
/// most 15), each kind best first, in that order. `source` is `body` or
/// `attachment`; attachment text is read only with `withAttachments`. The
/// words: The text is what the index
/// itself stores for the message (subject and stripped body); each word's
/// document frequency is one index probe, the lock released between probes
/// so a click never waits behind the whole list, and each probe stops
/// counting where the "too common" cut would drop the word anyway. An index
/// that cannot answer (off, closed, still building) is `available: false`
/// with no words, cached or not.
fn keywords(state: &Arc<DaemonState>, params: &Value) -> Result<Value, String> {
    use mailvault_core::search_index::keywords::{candidates, df_cap, identifiers, phrases, rank};
    let account_id = params.get("accountId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or("Missing accountId")?;
    let mailbox = params.get("mailbox").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or("Missing mailbox")?;
    let uid = params.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()).ok_or("Missing uid")?;
    // Attachment text is read only when asked for: the first answer must not
    // wait on a PDF.
    let with_attachments = params.get("withAttachments").and_then(Value::as_bool).unwrap_or(false);
    let unavailable = || serde_json::json!({ "available": false, "keywords": [] });
    let index = &state.search_index;
    // The readiness gate comes before the cache: an index switched off or
    // rebuilding answers nothing, whatever it said earlier.
    let Ok(row) = crate::search_index::indexed_message(index, account_id, mailbox, uid)? else {
        return Ok(unavailable());
    };
    // A message whose body the index holds has every word of it counted at
    // least once, so a word the index never saw is noise. One not indexed
    // yet keeps such words: the mailbox has simply not read it.
    let body_indexed = row.as_ref().is_some_and(|row| row.body_indexed);
    // Every answer is kept, an unread body's too: stepping through a folder
    // the indexer has not reached (or an On Demand one) would otherwise read,
    // maybe fetch, the message and probe the index again on every keypress.
    // What the index holds of the message is in the key (no row, body not
    // read, body indexed), so the indexer reaching it changes the key and
    // the answer is worked out again. The Message-ID tells a uid reused
    // after a mailbox reset from the message it used to name (for a message
    // the index has no row for, the header cache's), and the data dir keeps
    // two daemon states (tests) apart. No Message-ID anywhere: not cached.
    let held = match &row {
        None => "none",
        Some(_) if body_indexed => "body",
        Some(_) => "listed",
    };
    let message_id = match &row {
        Some(row) => row.message_id.clone(),
        None => listed_message_id(state, account_id, mailbox, uid),
    };
    let key = message_id
        .filter(|id| !id.is_empty())
        .map(|id| format!("{}|{account_id}|{mailbox}|{uid}|{id}|{held}|{with_attachments}", state.data_dir.display()));
    if let Some(reply) = key.as_deref().and_then(cached_keywords) {
        return Ok(reply);
    }
    let Ok(total) = crate::search_index::total_docs(index)? else { return Ok(unavailable()) };
    // Called on a blocking thread (`route`), so it may wait here.
    let raw = tokio::runtime::Handle::current()
        .block_on(crate::raw_message::raw_message(state, account_id, mailbox, uid, true))?;
    let doc = crate::search_index::index_doc_from_light(&raw, uid, "")
        .ok_or_else(|| format!("Email UID {uid} could not be parsed"))?;
    let att_text = if with_attachments { crate::search_index::attachment_texts(&raw).join("\n") } else { String::new() };
    let body_text = format!("{}\n{}", doc.subject, doc.body_text);
    let cap = df_cap(total);
    let gone = std::cell::Cell::new(false);
    // A word the index never saw is noise only when the whole message came
    // from the index's own reading of it: attachment text is not indexed.
    let drop_unseen = body_indexed && att_text.is_empty();
    let rank_kind = |cands: Vec<(String, u32)>, keep: usize| {
        rank(
            cands,
            total,
            |term| {
                // A person is waiting on every probe: the indexer stays parked
                // for the whole loop, not just its first lock hold.
                crate::search_index::note_foreground(index);
                match crate::search_index::term_doc_count(index, term, cap)? {
                    Ok(df) => Ok(df),
                    Err(reason) => {
                        gone.set(true);
                        Err(reason.to_string())
                    }
                }
            },
            keep,
            drop_unseen,
        )
    };
    let mut keywords: Vec<Value> = Vec::new();
    for (kind, keep, from_body, from_att) in [
        (
            "identifier",
            KEYWORD_IDENTIFIERS_KEPT,
            identifiers(&body_text, KEYWORD_CANDIDATES),
            identifiers(&att_text, KEYWORD_CANDIDATES),
        ),
        (
            "phrase",
            KEYWORD_PHRASES_KEPT,
            phrases(&body_text, KEYWORD_CANDIDATES),
            phrases(&att_text, KEYWORD_CANDIDATES),
        ),
        (
            "word",
            KEYWORDS_KEPT,
            candidates(&doc.subject, &doc.body_text, KEYWORD_CANDIDATES),
            candidates("", &att_text, KEYWORD_ATTACHMENT_CANDIDATES),
        ),
    ] {
        // Body first; a term in both counts once, at both counts, from the body.
        let mut merged: Vec<(String, u32)> = from_body;
        let mut source: HashMap<String, &str> = merged.iter().map(|(t, _)| (t.to_lowercase(), "body")).collect();
        for (term, tf) in from_att {
            match merged.iter_mut().find(|(t, _)| t.to_lowercase() == term.to_lowercase()) {
                Some(known) => known.1 = known.1.saturating_add(tf),
                None => {
                    source.insert(term.to_lowercase(), "attachment");
                    merged.push((term, tf));
                }
            }
        }
        let ranked = rank_kind(merged, keep);
        // The index went away between probes: unknown, not "no keywords".
        if gone.get() {
            return Ok(unavailable());
        }
        for k in ranked? {
            let from = source.get(&k.term.to_lowercase()).copied().unwrap_or("body");
            keywords.push(serde_json::json!({ "term": k.term, "tf": k.tf, "df": k.df, "kind": kind, "source": from }));
        }
    }
    let reply = serde_json::json!({ "available": true, "keywords": keywords });
    if let Some(key) = key {
        cache_keywords(key, reply.clone());
    }
    Ok(reply)
}

/// The Message-ID the header cache lists for `uid`, if it lists one (the
/// check `raw_message` makes of a copy it did not read from the vault). A
/// store that cannot be read names none.
fn listed_message_id(state: &DaemonState, account_id: &str, mailbox: &str, uid: u32) -> Option<String> {
    let rows = crate::custody::with_conn(state, |conn| {
        mailvault_core::custody::cache::load_by_uids(conn, account_id, mailbox, &[uid])
    })
    .ok()?;
    let row = rows.into_iter().next()?;
    row.get("messageId").or_else(|| row.get("message_id")).and_then(Value::as_str).map(str::to_string)
}

/// A subject without its reply and forward prefixes (`Re: Fwd: re:`).
fn base_subject(subject: &str) -> &str {
    let mut rest = subject.trim();
    loop {
        let Some(colon) = rest.find(':').filter(|&at| at <= 4) else { return rest };
        if !matches!(rest[..colon].trim().to_ascii_lowercase().as_str(), "re" | "fw" | "fwd") {
            return rest;
        }
        rest = rest[colon + 1..].trim_start();
    }
}

/// The key with the highest count; equal counts go to the smallest key.
fn most_frequent(counts: &std::collections::BTreeMap<String, u64>) -> Option<&String> {
    counts.iter().fold(None, |best: Option<(&String, u64)>, (key, &n)| match best {
        Some((_, top)) if top >= n => best,
        _ => Some((key, n)),
    })
    .map(|(key, _)| key)
}

/// `accounts` as account ids: plain strings, or objects carrying `accountId`
/// (the shape `views.evaluate` takes).
fn account_ids_of(params: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in params.get("accounts").and_then(Value::as_array).into_iter().flatten() {
        let id = entry.as_str().or_else(|| entry.get("accountId").and_then(Value::as_str)).unwrap_or("");
        if !id.is_empty() && !out.iter().any(|known| known == id) {
            out.push(id.to_string());
        }
    }
    out
}

/// `{ available, total, senders: [{ name, address, count }], subjects:
/// [{ subject, sender, count }] }` for the messages a search for `term`
/// finds across `accounts` (`total` is every match; the lists are read from
/// the first 2000, the index's per-query cap). Senders group by lowercased
/// address; subjects by their text without `Re:`/`Fwd:`, case aside, each
/// naming its most frequent sender. Ten of each, most first; equal counts in
/// key order. No accounts named is every account.
fn keyword_detail(state: &DaemonState, params: &Value) -> Result<Value, String> {
    use std::collections::{BTreeMap, HashMap};
    let term = params.get("term").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).ok_or("Missing term")?;
    let reply = |available: bool, total: u64, senders: Vec<Value>, subjects: Vec<Value>| {
        serde_json::json!({ "available": available, "total": total, "senders": senders, "subjects": subjects })
    };
    let mut account_ids = account_ids_of(params);
    // No accounts named is every account, as in the editor's typeaheads.
    if account_ids.is_empty() {
        account_ids = match crate::search_index::indexed_accounts(&state.search_index)? {
            Ok(all) => all,
            Err(_) => return Ok(reply(false, 0, Vec::new(), Vec::new())),
        };
        if account_ids.is_empty() {
            return Ok(reply(true, 0, Vec::new(), Vec::new()));
        }
    }
    let request = SearchRequest { account_ids, query: term.to_string(), limit: Some(DETAIL_HITS), ..Default::default() };
    let page = match crate::search_index::search_page(&state.search_index, &request)? {
        Ok(page) => page,
        Err(_) => return Ok(reply(false, 0, Vec::new(), Vec::new())),
    };
    // address -> (count, name -> count)
    let mut senders: HashMap<String, (u64, BTreeMap<String, u64>)> = HashMap::new();
    // subject key -> (shown text, count, address -> count)
    let mut subjects: HashMap<String, (String, u64, BTreeMap<String, u64>)> = HashMap::new();
    for hit in &page.hits {
        let row: Value = serde_json::from_str(&hit.row_json).unwrap_or(Value::Null);
        let address = row.pointer("/from/address").and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
        let name = row.pointer("/from/name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if !address.is_empty() {
            let entry = senders.entry(address.clone()).or_default();
            entry.0 += 1;
            if !name.is_empty() {
                *entry.1.entry(name).or_default() += 1;
            }
        }
        let subject = base_subject(row.get("subject").and_then(Value::as_str).unwrap_or(""));
        if !subject.is_empty() {
            let entry = subjects.entry(subject.to_lowercase()).or_insert_with(|| (subject.to_string(), 0, BTreeMap::new()));
            entry.1 += 1;
            if !address.is_empty() {
                *entry.2.entry(address).or_default() += 1;
            }
        }
    }
    let shown_sender = |address: &str| -> String {
        senders.get(address).and_then(|(_, names)| most_frequent(names)).cloned().unwrap_or_else(|| address.to_string())
    };
    let mut top_senders: Vec<(&String, &(u64, BTreeMap<String, u64>))> = senders.iter().collect();
    top_senders.sort_by(|a, b| b.1 .0.cmp(&a.1 .0).then_with(|| a.0.cmp(b.0)));
    let sender_rows: Vec<Value> = top_senders
        .into_iter()
        .take(DETAIL_TOP)
        .map(|(address, (count, names))| {
            serde_json::json!({ "name": most_frequent(names).cloned().unwrap_or_default(), "address": address, "count": count })
        })
        .collect();
    let mut top_subjects: Vec<(&String, &(String, u64, BTreeMap<String, u64>))> = subjects.iter().collect();
    top_subjects.sort_by(|a, b| b.1 .1.cmp(&a.1 .1).then_with(|| a.0.cmp(b.0)));
    let subject_rows: Vec<Value> = top_subjects
        .into_iter()
        .take(DETAIL_TOP)
        .map(|(_, (shown, count, by))| {
            let sender = most_frequent(by).map(|address| shown_sender(address)).unwrap_or_default();
            serde_json::json!({ "subject": shown, "sender": sender, "count": count })
        })
        .collect();
    Ok(reply(true, page.total, sender_rows, subject_rows))
}

/// Every message a view finds as `(account, mailbox, uid)`, walked page by
/// page past the index's per-query cap. The index lock is taken per page and
/// released before any file is read.
fn messages_of(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    folder: Option<&Folder>,
) -> Result<Vec<(String, String, u32)>, String> {
    let members = members_of(state, def, accounts, keys, folder)?.map_err(|reason| format!("search index unavailable: {reason}"))?;
    Ok(members.into_iter().map(|m| (m.account_id, m.mailbox, m.uid)).collect())
}

/// One message a view finds, named the way its rendered row is
/// (`stamp_local_row`'s `_accountId` / `_mailbox`), with the Message-ID the
/// index holds: the evidence a selection snapshot carries for it. It carries
/// the custody stamp its row would (`source`, `serverDeleted`,
/// `serverAbsent`, ...), so a member past the rendered rows that the server
/// has lost reads as `local-only` exactly as its row does.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    account_id: String,
    mailbox: String,
    uid: u32,
    message_id: Option<String>,
    source: String,
    is_archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_deleted: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_absent: Option<Value>,
    #[serde(rename = "_origin", skip_serializing_if = "Option::is_none")]
    origin: Option<Value>,
    #[serde(rename = "_localOnlyFolder", skip_serializing_if = "std::ops::Not::not")]
    local_only_folder: bool,
    /// The row identity its rendered row carries (`row_identity::stamp`):
    /// a vault hit's folder generation is pending (`null` + `identityPending`),
    /// a local-only one carries `localIdentity` instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    native_identity: Option<Value>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    identity_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_identity: Option<Value>,
    /// The email id a JMAP copy was proved by (`proved_copies`).
    #[serde(skip_serializing_if = "Option::is_none")]
    jmap_id: Option<String>,
}

/// Every message a view finds, walked page by page past the index's
/// per-query cap. The inner error is an index that could not answer. The
/// index lock is taken per page and released before any file is read.
fn members_of(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    folder: Option<&Folder>,
) -> Result<Result<Vec<Member>, String>, String> {
    let now = mailvault_core::clock::now_secs();
    let mut out = Vec::new();
    // Mail indexed mid-walk shifts later pages by a row; the same message
    // twice would land as `photo.png` and `photo (1).png`.
    let mut seen = std::collections::HashSet::new();
    for account in accounts.iter().filter(|account| def.accounts.is_empty() || def.accounts.contains(&account.account_id)) {
        let mut request = SearchRequest { limit: Some(MAX_LIMIT), ..request_for(def, account, keys, now) };
        if let Some(folder) = folder {
            let Some(mailbox) = folder.get(&account.account_id) else { continue };
            // A stale folder choice cannot expand a saved search's scope,
            // particularly when the caller asks for every member to act on.
            if !def.mailboxes.is_empty() && !def.mailboxes.contains(mailbox) {
                continue;
            }
            request.mailboxes = Some(vec![mailbox.clone()]);
        }
        // The custody proof `evaluate` stamps rows with, read once per
        // account and never under the index lock.
        let mut custody: Option<HashMap<(String, u32), Value>> = None;
        loop {
            let page = match crate::search_index::search_page_reply(&state.search_index, &request)? {
                Ok(reply) => reply.page,
                Err(reason) => return Ok(Err(reason.to_string())),
            };
            if custody.is_none() && !page.hits.is_empty() {
                custody = Some(
                    crate::custody::read_account_entries(state, &account.account_id)
                    .map(crate::handlers::mail_search::custody_by_vault_uid)
                    .unwrap_or_default(),
                );
            }
            let empty = HashMap::new();
            let custody_ref = custody.as_ref().unwrap_or(&empty);
            for hit in &page.hits {
                let is_archived = mailvault_core::message_store::flags_in_name(&hit.filename).iter().any(|f| f == "archived");
                let member = member(account, &hit.vault_dir, hit.uid, hit.message_id.clone(), is_archived, custody_ref);
                if seen.insert((account.account_id.clone(), member.mailbox.clone(), hit.uid)) {
                    out.push(member);
                }
            }
            if page.hits.len() < MAX_LIMIT {
                break;
            }
            request.offset += page.hits.len();
        }
    }
    Ok(Ok(out))
}

/// The member the vault holds as `uid` in `vault_dir`, stamped as its row is.
fn member(account: &Account, vault_dir: &str, uid: u32, message_id: Option<String>, is_archived: bool, custody: &HashMap<(String, u32), Value>) -> Member {
    let mut row = serde_json::json!({ "uid": uid, "isArchived": is_archived });
    crate::handlers::mail_search::stamp_local_row(&mut row, &account.account_id, vault_dir, &account.known_mailboxes, false, custody);
    let field = |key: &str| row.get(key).cloned();
    Member {
        account_id: account.account_id.clone(),
        mailbox: row.get("_mailbox").and_then(Value::as_str).unwrap_or_default().to_owned(),
        uid,
        message_id,
        source: row.get("source").and_then(Value::as_str).unwrap_or("local").to_owned(),
        is_archived,
        server_deleted: field("serverDeleted"),
        server_absent: field("serverAbsent"),
        origin: field("_origin"),
        local_only_folder: row.get("_localOnlyFolder").and_then(Value::as_bool) == Some(true),
        native_identity: field("nativeIdentity"),
        identity_pending: row.get("identityPending").and_then(Value::as_bool) == Some(true),
        local_identity: field("localIdentity"),
        jmap_id: None,
    }
}

/// A row that may be a copy of `original` (mailbox, uid) in another folder.
struct Twin {
    account_id: String,
    original: (String, u32),
    /// The generation the caller read the original in; None: not known.
    original_generation: Option<u32>,
    /// The Message-ID both rows carry.
    message_id: String,
    member: Member,
}

/// The copies of `messages` in the other folders of their accounts, each with
/// the message it is a copy of (`copyOf`). A permanent delete follows, and the
/// sender writes every header, so equal headers only nominate a copy
/// (`twins_of`): it is named once its identity is proved (`proved_copies`). A
/// copy that cannot be proved is left out, and so is one in a folder no server
/// has: its mail is the person's own archive.
async fn copies_of(state: &Arc<DaemonState>, accounts: &[Account], messages: &[Message]) -> Result<(Vec<Value>, usize), String> {
    let twins = twins_of(state, accounts, messages)?;
    let mut out = Vec::new();
    let (proved, mut unproved) = proved_copies(state, twins).await;
    for at in drop_absent(state, &unproved).await {
        unproved.remove(&at);
    }
    for twin in proved {
        let mut copy = json_of(twin.member)?;
        copy["copyOf"] = serde_json::json!({ "mailbox": twin.original.0, "uid": twin.original.1 });
        out.push(copy);
    }
    Ok((out, unproved.len()))
}

/// Of the possible copies nothing proved, the ones that are only a header row
/// the server no longer has: nothing is left to keep or delete, so the row
/// goes, as the folder's next sync would have it. The server must say so in the
/// generation the row was read in, and a copy the vault holds is one.
async fn drop_absent(state: &Arc<DaemonState>, unproved: &std::collections::HashSet<At>) -> Vec<At> {
    use mailvault_core::custody::cache;
    let deadline = tokio::time::Instant::now() + COPY_PROOF_BUDGET;
    let mut folders: std::collections::BTreeMap<(&str, &str), Vec<u32>> = std::collections::BTreeMap::new();
    for (account_id, mailbox, uid) in unproved {
        folders.entry((account_id, mailbox)).or_default().push(*uid);
    }
    let mut out = Vec::new();
    for ((account_id, mailbox), mut uids) in folders {
        uids.sort_unstable();
        let asked_at = mailvault_core::clock::now_ms();
        let Ok(Ok((generation, listed))) = tokio::time::timeout_at(deadline, listed_on_server(state, account_id, mailbox, &uids)).await else { continue };
        let on_server: std::collections::HashSet<u32> = listed.iter().map(|row| row.uid).collect();
        uids.retain(|uid| !on_server.contains(uid));
        let (st, account, folder) = (Arc::clone(state), account_id.to_owned(), mailbox.to_owned());
        let dropped = blocking(move || {
            let root = crate::handlers::common::vault_root(&st)?;
            // Not listed is the only no: a folder that cannot be read may hold it.
            uids.retain(|uid| st.vault_registry.resolve(&root, &account, &folder, *uid) == Some(None));
            let dropped = crate::custody::with_conn(&st, |c| {
                if generation.is_none() || cache::sync_meta(c, &account, &folder)?.0 != generation {
                    return Ok(Vec::new());
                }
                cache::remove_headers_written_by(c, &account, &folder, &uids, asked_at)
            })?;
            crate::search_index::forget_uids(&st.search_index, &account, &folder, &dropped);
            Ok::<_, String>(dropped)
        });
        match dropped.await.and_then(|dropped| dropped) {
            Ok(dropped) => out.extend(dropped.into_iter().map(|uid| (account_id.to_owned(), mailbox.to_owned(), uid))),
            Err(e) => tracing::info!("views: rows of {mailbox} the server no longer has were not dropped: {e}"),
        }
    }
    if !out.is_empty() {
        state.events.emit("search-index-rows-changed", serde_json::json!({}));
    }
    out
}

/// The rows of other folders with a message's Message-ID, sender, subject and
/// date. A message whose indexed Message-ID, or whose folder's identity, is no
/// longer what the caller read has none.
fn twins_of(state: &Arc<DaemonState>, accounts: &[Account], messages: &[Message]) -> Result<Vec<Twin>, String> {
    use mailvault_core::maildir::normalize_message_id;
    let index = &state.search_index;
    let mut seen: std::collections::HashSet<(String, String, u32)> =
        messages.iter().map(|m| (m.account_id.clone(), m.mailbox.clone(), m.uid)).collect();
    let mut groups: std::collections::BTreeMap<(&str, &str), Vec<&Message>> = std::collections::BTreeMap::new();
    for m in messages {
        groups.entry((m.account_id.as_str(), m.mailbox.as_str())).or_default().push(m);
    }
    let mut out = Vec::new();
    for ((account_id, mailbox), asked) in groups {
        let Some(account) = accounts.iter().find(|a| a.account_id == account_id) else { continue };
        let owner = crate::custody::with_conn(state, |c| mailvault_core::custody::cache::native_identity(c, account_id, mailbox)).ok().flatten();
        let row_mid = |row: &Value| row.get("messageId").and_then(Value::as_str).map(normalize_message_id).filter(|id| !id.is_empty());
        let captured: HashMap<u32, String> = asked
            .iter()
            .filter(|m| !matches!((&m.native_identity, &owner), (Some(read), Some(now)) if read != now))
            .filter_map(|m| Some((m.uid, normalize_message_id(m.message_id.as_deref()?))))
            .filter(|(_, id)| !id.is_empty())
            .collect();
        let generation: HashMap<u32, Option<u32>> = asked
            .iter()
            .map(|m| (m.uid, m.native_identity.as_ref().or(owner.as_ref()).and_then(|identity| identity.uid_validity)))
            .collect();
        let uids: Vec<u32> = captured.keys().copied().collect();
        // Two messages of one folder can claim one Message-ID: every one is kept.
        let mut originals: HashMap<String, Vec<(u32, Value)>> = HashMap::new();
        for row in crate::search_index::rows_reply(index, account_id, mailbox, &uids) {
            let Some(uid) = row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()) else { continue };
            match row_mid(&row) {
                Some(id) if captured.get(&uid) == Some(&id) => originals.entry(id).or_default().push((uid, row)),
                _ => tracing::info!("views: uid {uid} in {mailbox} is not the message the caller read; no copies of it are looked up"),
            }
        }
        let known: Vec<u32> = originals.values().flatten().map(|(uid, _)| *uid).collect();
        let ids: Vec<String> = crate::search_index::known_message_ids(index, account_id, mailbox, &known)?.into_values().flatten().collect();
        let dir = mailvault_core::search_index::text::vault_dir_name(mailbox);
        let mut twins: std::collections::BTreeMap<String, Vec<(u32, String)>> = std::collections::BTreeMap::new();
        for (dir, uid, id) in crate::search_index::message_id_twins(index, account_id, &dir, &ids)? {
            twins.entry(dir).or_default().push((uid, id));
        }
        if twins.is_empty() {
            continue;
        }
        let custody = crate::custody::read_account_entries(state, account_id)
            .map(crate::handlers::mail_search::custody_by_vault_uid)
            .unwrap_or_default();
        for (dir, found) in twins {
            let (folder, local_only, _) = crate::handlers::mail_search::mailbox_for_vault_dir(&dir, &account.known_mailboxes);
            if local_only {
                continue;
            }
            let uids: Vec<u32> = found.iter().map(|(uid, _)| *uid).collect();
            for row in crate::search_index::rows_reply(index, account_id, &folder, &uids) {
                let Some(uid) = row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()) else { continue };
                if seen.contains(&(account_id.to_owned(), folder.clone(), uid)) {
                    continue;
                }
                let Some(claimed) = row_mid(&row).and_then(|id| originals.get(&id)) else { continue };
                for (original, _) in claimed.iter().filter(|(_, original)| crate::bulk_worker::same_message_headers(original, &row)) {
                    let id = found.iter().find(|(u, _)| *u == uid).map(|(_, id)| id.clone());
                    out.push(Twin {
                        account_id: account_id.to_owned(),
                        original: (mailbox.to_owned(), *original),
                        original_generation: generation.get(original).copied().flatten(),
                        message_id: row_mid(&row).unwrap_or_default(),
                        member: member(account, &dir, uid, id, row.get("isArchived").and_then(Value::as_bool) == Some(true), &custody),
                    });
                }
            }
        }
        seen.extend(out.iter().map(|t| (t.account_id.clone(), t.member.mailbox.clone(), t.member.uid)));
    }
    Ok(out)
}

/// How long `proved_copies` may download bodies to compare, with
/// `COPY_PROOF_EACH` more for every possible copy. One it has not reached by
/// then is unproved.
const COPY_PROOF_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);
const COPY_PROOF_EACH: std::time::Duration = std::time::Duration::from_secs(1);

type At = (String, String, u32);

/// How an account's messages are proved to be one message.
enum ProvedBy {
    /// The provider names a message with one id wherever it is: that alone
    /// decides. Two ids are two messages, whatever their bodies say (anyone who
    /// got a mail can send it again byte for byte). One that left its folder has
    /// no id to read any more: what the server stamped on it decides
    /// (`compare_receipts`).
    Id,
    /// No such id (plain IMAP, Graph): both bodies are read and compared (the
    /// headers above them may differ: the Sent copy and the Inbox's of mail to
    /// oneself carry other Received lines).
    Body,
}

/// The twins that are the same message (`ProvedBy`), each with the folder
/// identity it was proved under: the generation the server or the vault gave
/// with the proof, which the delete is bound to. Anything unread, or of
/// another generation than the caller or the header cache read, is unproved:
/// those come second. A twin seen to be another message is neither.
async fn proved_copies(state: &Arc<DaemonState>, twins: Vec<Twin>) -> (Vec<Twin>, std::collections::HashSet<At>) {
    let deadline = tokio::time::Instant::now() + COPY_PROOF_BUDGET + COPY_PROOF_EACH * twins.len() as u32;
    let mut configs: HashMap<String, Option<crate::imap::ImapConfig>> = HashMap::new();
    for twin in &twins {
        if !configs.contains_key(&twin.account_id) {
            configs.insert(twin.account_id.clone(), crate::oauth_tokens::resolve(state, &twin.account_id, crate::oauth_tokens::Read::Quiet).await.ok());
        }
    }
    let ids = provider_ids(state, &twins, &configs).await;
    let mut named = std::collections::HashSet::new();
    let mut unproved = std::collections::HashSet::new();
    let mut out = Vec::new();
    for mut twin in twins {
        let at = |mailbox: &str, uid: u32| (twin.account_id.clone(), mailbox.to_owned(), uid);
        let (one, two) = (at(&twin.original.0, twin.original.1), at(&twin.member.mailbox, twin.member.uid));
        if named.contains(&two) {
            continue;
        }
        let config = configs.get(&twin.account_id).and_then(Option::as_ref);
        let verdict = match proved_by(state, &twin.account_id, config) {
            ProvedBy::Id => match (ids.get(&one), ids.get(&two)) {
                (Some(Seen { id: Some(a), generation, .. }), Some(Seen { id: Some(b), generation: copy, .. })) if a == b => Verdict::Same(*generation, *copy),
                (Some(Seen { id: Some(_), .. }), Some(Seen { id: Some(_), .. })) => Verdict::Other,
                // One of them left its folder, and its id with it.
                (Some(a), Some(b)) => tokio::time::timeout_at(deadline, compare_receipts(state, config, (&one, a), (&two, b), &twin.message_id)).await.unwrap_or(Verdict::Unknown),
                _ => Verdict::Unknown,
            },
            ProvedBy::Body => tokio::time::timeout_at(deadline, compare_bodies(state, config, &one, &two, &twin.message_id)).await.unwrap_or(Verdict::Unknown),
        };
        let identity = match verdict {
            Verdict::Same(original, copy) => Some((original, copy)),
            Verdict::Other => continue,
            Verdict::Unknown => None,
        }
            .filter(|(original, _)| twin.original_generation.is_none() || twin.original_generation == *original)
            .and_then(|(_, copy)| identity_in(state, config, &two, copy));
        let Some(identity) = identity else {
            tracing::info!("views: uid {} in {} is not proved to be a copy; left alone", two.2, two.1);
            unproved.insert(two);
            continue;
        };
        if let Some(identity) = identity {
            twin.member.native_identity = serde_json::to_value(identity).ok();
            twin.member.identity_pending = false;
        }
        twin.member.jmap_id = ids.get(&two).and_then(|seen| seen.id.as_deref()?.strip_prefix("jmap:")).map(str::to_owned);
        named.insert(two);
        out.push(twin);
    }
    unproved.retain(|at| !named.contains(at));
    (out, unproved)
}

fn proved_by(state: &Arc<DaemonState>, account_id: &str, config: Option<&crate::imap::ImapConfig>) -> ProvedBy {
    let jmap = config.is_some_and(|c| c.transport() == mailvault_core::imap::Transport::Jmap);
    if jmap || crate::handlers::vault_flags::shares_flags_across_folders(state, account_id) { ProvedBy::Id } else { ProvedBy::Body }
}

/// The identity of a proved copy's folder: the header cache's, which must be of
/// the generation the copy was proved in, else (a folder never synced here) one
/// of that generation. `Some(None)`: a Graph folder, which has none. `None`: the
/// folder is another one by now.
fn identity_in(state: &Arc<DaemonState>, config: Option<&crate::imap::ImapConfig>, at: &At, generation: Option<u32>) -> Option<Option<mailvault_core::imap::NativeHeaderIdentity>> {
    use mailvault_core::imap::{NativeHeaderIdentity, Transport};
    match crate::custody::with_conn(state, |c| mailvault_core::custody::cache::native_identity(c, &at.0, &at.1)).ok()? {
        Some(cached) => (cached.uid_validity == generation).then_some(Some(cached)),
        None if config.is_some_and(|c| c.transport() == Transport::Graph) => Some(None),
        None => Some(Some(NativeHeaderIdentity::new(config?, &at.0, &at.1, Some(generation?)))),
    }
}

/// Whether two messages are one.
enum Verdict {
    /// With the generations they were read in.
    Same(Option<u32>, Option<u32>),
    Other,
    Unknown,
}

/// Two messages by their bodies. Two empty ones say nothing.
async fn compare_bodies(state: &Arc<DaemonState>, config: Option<&crate::imap::ImapConfig>, a: &At, b: &At, message_id: &str) -> Verdict {
    use mailvault_core::maildir::{body_of, same_body};
    let Some((one, of)) = body_at(state, config, a, message_id, None).await else { return Verdict::Unknown };
    let Some((two, copy)) = body_at(state, config, b, message_id, None).await else { return Verdict::Unknown };
    match same_body(&one, &two) {
        true => Verdict::Same(of, copy),
        false if body_of(&one) == body_of(&two) => Verdict::Unknown,
        false => Verdict::Other,
    }
}

/// Two Gmail messages, one of which left its folder (archived or deleted
/// elsewhere, its row or file still here), by what the server wrote on them and
/// no sender can: the moment it received them, in the size it did, which are
/// one in every label. Where a row does not say, the whole files: the Received
/// lines are in them, so a mail sent on again is another file.
async fn compare_receipts(state: &Arc<DaemonState>, config: Option<&crate::imap::ImapConfig>, (a, seen_a): (&At, &Seen), (b, seen_b): (&At, &Seen), message_id: &str) -> Verdict {
    use mailvault_core::maildir::{body_of, same_body};
    let (of, copy) = (seen_a.generation, seen_b.generation);
    if let (Some(one), Some(two)) = (seen_a.receipt, seen_b.receipt) {
        return if one == two { Verdict::Same(of, copy) } else { Verdict::Other };
    }
    let Some((one, one_in)) = body_at(state, config, a, message_id, of).await else { return Verdict::Unknown };
    let Some((two, two_in)) = body_at(state, config, b, message_id, copy).await else { return Verdict::Unknown };
    if (one_in, two_in) != (of, copy) {
        return Verdict::Unknown;
    }
    match same_body(&one, &two) && one == two {
        true => Verdict::Same(of, copy),
        false if body_of(&one) == body_of(&two) => Verdict::Unknown,
        false => Verdict::Other,
    }
}

/// The bytes of the message `message_id` at `at`, with the generation they
/// belong to: the vault's file when its folder's stamp is the header cache's
/// generation, else the server's. A folder with no stamp is taken to be of the
/// cache's, else of `listed`, the one the server just answered in: the file says
/// which message it is, and the delete proves it again.
async fn body_at(state: &Arc<DaemonState>, config: Option<&crate::imap::ImapConfig>, at: &At, message_id: &str, listed: Option<u32>) -> Option<(Vec<u8>, Option<u32>)> {
    use mailvault_core::imap::{abd_cmds, Transport};
    use mailvault_core::maildir;
    let transport = config.map(|c| c.transport());
    let (cached, held) = blocking({
        let (state, at) = (Arc::clone(state), at.clone());
        move || {
            let cached = crate::custody::with_conn(&state, |c| mailvault_core::custody::cache::native_identity(c, &at.0, &at.1)).ok()?.and_then(|i| i.uid_validity);
            let root = crate::handlers::common::vault_root(&state).ok()?;
            let dir = mailvault_core::message_store::mailbox_dir(&root, &at.0, &at.1);
            let stamp = maildir::read_generation(&dir);
            let raw = mailvault_core::vault_files::read_message(&state.vault_registry, &root, &at.0, &at.1, at.2, false).ok()?;
            // Read on both sides of the file: a repair re-keys the folder.
            let steady = maildir::read_generation(&dir) == stamp;
            Some((cached, raw.filter(|_| steady).map(|raw| (raw, stamp))))
        }
    })
    .await
    .ok()??;
    let is_it = |raw: &[u8]| maildir::message_id_in(raw).is_some_and(|id| maildir::normalize_message_id(&id) == message_id);
    if let Some((raw, stamp)) = held.filter(|(raw, _)| is_it(raw)) {
        if transport == Some(Transport::Graph) {
            return Some((raw, None));
        }
        let stamp = stamp.or(cached).or(listed);
        if stamp.is_some() && (cached.is_none() || cached == stamp) {
            return Some((raw, stamp));
        }
    }
    if transport == Some(Transport::Graph) {
        let ids = crate::handlers::archive::graph_ids_of(state, &at.0, &at.1, &[at.2], None).await.ok()?;
        let client = mailvault_core::graph::GraphClient::new(config?.access_token.as_deref()?).for_account(&config?.email);
        let raw = client.get_mime_content(ids.get(&at.2)?).await.ok()?;
        return is_it(&raw).then_some((raw, None));
    }
    let config = config.filter(|_| transport == Some(Transport::Imap))?;
    let read = state.imap_pool.run_read(config, true, |mut session| {
        let (mailbox, uid, message_id) = (at.1.clone(), at.2, message_id.to_owned());
        async move {
            let validity = match cached {
                Some(validity) => Some(validity),
                None => abd_cmds::uid_validity(&mut session, &mailbox).await?,
            };
            let raw = match validity {
                Some(v) => abd_cmds::fetch_raw_identified(&mut session, &mailbox, uid, v, Some(&message_id)).await?.map(|m| (m.raw, validity)),
                None => None,
            };
            Ok((raw, session, Some(mailbox)))
        }
    });
    read.await.ok().flatten()
}

/// What the provider says of a message in one folder.
struct Seen {
    /// The id it has in every folder it is in. None: Gmail no longer lists it
    /// in this one.
    id: Option<String>,
    /// The generation of the folder it was read in.
    generation: Option<u32>,
    /// When Gmail received it (Unix seconds) and its size there.
    receipt: Option<(i64, u64)>,
}

/// Each message's provider id, where it has one: JMAP's email id as the header
/// cache lists it, Gmail's X-GM-MSGID read from the server now.
async fn provider_ids(state: &Arc<DaemonState>, twins: &[Twin], configs: &HashMap<String, Option<crate::imap::ImapConfig>>) -> HashMap<At, Seen> {
    let mut folders: std::collections::BTreeMap<(String, String), std::collections::BTreeSet<u32>> = std::collections::BTreeMap::new();
    for twin in twins {
        if matches!(proved_by(state, &twin.account_id, configs.get(&twin.account_id).and_then(Option::as_ref)), ProvedBy::Id) {
            folders.entry((twin.account_id.clone(), twin.original.0.clone())).or_default().insert(twin.original.1);
            folders.entry((twin.account_id.clone(), twin.member.mailbox.clone())).or_default().insert(twin.member.uid);
        }
    }
    let mut out = HashMap::new();
    for ((account_id, mailbox), uids) in folders {
        let uids: Vec<u32> = uids.into_iter().collect();
        let mut name = |uid: u32, seen: Seen| out.insert((account_id.clone(), mailbox.clone(), uid), seen);
        if crate::handlers::vault_flags::shares_flags_across_folders(state, &account_id) {
            let mut listed = listed_on_server(state, &account_id, &mailbox, &uids).await;
            if listed.is_err() {
                listed = listed_on_server(state, &account_id, &mailbox, &uids).await;
            }
            match listed {
                Ok((generation, rows)) => {
                    let mut left: std::collections::HashSet<u32> = uids.iter().copied().collect();
                    for row in rows {
                        left.remove(&row.uid);
                        let Some(id) = row.gm_msgid else { continue };
                        let receipt = row.internal_ms.filter(|_| row.size > 0).map(|ms| (ms.div_euclid(1000), u64::from(row.size)));
                        name(row.uid, Seen { id: Some(format!("gmail:{id}")), generation, receipt });
                    }
                    if !left.is_empty() && generation.is_some() {
                        let mut receipts = cached_receipts(state, &account_id, &mailbox, generation, &left.iter().copied().collect::<Vec<_>>());
                        for uid in left {
                            name(uid, Seen { id: None, generation, receipt: receipts.remove(&uid) });
                        }
                    }
                }
                Err(e) => tracing::info!("views: Gmail's ids in {mailbox} were not read: {e}"),
            }
            continue;
        }
        let read = crate::custody::with_conn(state, |c| {
            use mailvault_core::custody::cache;
            Ok((cache::native_identity(c, &account_id, &mailbox)?, cache::load_by_uids(c, &account_id, &mailbox, &uids)?))
        });
        let Ok((owner, rows)) = read else { continue };
        for row in rows {
            let uid = row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok());
            if let (Some(uid), Some(id)) = (uid, row.get("_jmapId").and_then(Value::as_str).filter(|id| !id.is_empty())) {
                name(uid, Seen { id: Some(format!("jmap:{id}")), generation: owner.as_ref().and_then(|o| o.uid_validity), receipt: None });
            }
        }
    }
    out
}

/// `Seen::receipt` of `uids` as the header cache holds it, if it read the folder
/// in `generation`.
fn cached_receipts(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, generation: Option<u32>, uids: &[u32]) -> HashMap<u32, (i64, u64)> {
    use mailvault_core::custody::cache;
    let rows = crate::custody::with_conn(state, |c| match cache::native_identity(c, account_id, mailbox)? {
        Some(owner) if owner.uid_validity == generation => cache::load_by_uids(c, account_id, mailbox, uids),
        _ => Ok(Vec::new()),
    });
    rows.unwrap_or_default()
        .iter()
        .filter_map(|row| {
            let uid = u32::try_from(row.get("uid")?.as_u64()?).ok()?;
            let at = chrono::DateTime::parse_from_rfc3339(row.get("internalDate")?.as_str()?).ok()?;
            Some((uid, (at.timestamp(), row.get("size")?.as_u64().filter(|size| *size > 0)?)))
        })
        .collect()
}

/// Which of `uids` the IMAP server lists in `mailbox` now, in which generation.
pub(crate) async fn listed_on_server(state: &Arc<DaemonState>, account_id: &str, mailbox: &str, uids: &[u32]) -> Result<(Option<u32>, Vec<crate::imap::abd_cmds::ListedRow>), String> {
    let config = crate::oauth_tokens::resolve(state, account_id, crate::oauth_tokens::Read::Quiet).await?;
    if config.transport() != mailvault_core::imap::Transport::Imap {
        return Err("not an IMAP account".into());
    }
    let gmail = crate::handlers::vault_flags::shares_flags_across_folders(state, account_id);
    // A delete waits for it: ahead of a running sync.
    let read = state.imap_pool.run_read(&config, true, |mut session| {
        let (mailbox, uids) = (mailbox.to_owned(), uids.to_vec());
        async move {
            let (mut generation, mut rows) = (None, Vec::new());
            for page in uids.chunks(500) {
                let (validity, listed) = crate::imap::abd_cmds::list_rows_in_generation(&mut session, &mailbox, page, gmail, false).await?;
                if generation.is_some() && generation != validity {
                    return Err(format!("{mailbox} changed its generation"));
                }
                generation = validity;
                rows.extend(listed);
            }
            Ok(((generation, rows), session, Some(mailbox)))
        }
    });
    tokio::time::timeout(COPY_PROOF_BUDGET, read).await.map_err(|_| "timed out".to_string())?
}

/// How long an answer waits for the proof of a deleted message's label copies.
/// One that takes longer is told by `search-index-rows-changed`.
const HIDE_PROOF_WAIT: std::time::Duration = std::time::Duration::from_millis(400);
/// When a deleted message with no proved copy is asked about again.
const HIDE_PROOF_AGAIN: std::time::Duration = std::time::Duration::from_secs(60);

/// Gmail takes a deleted message out of every label at once, while the index
/// keeps its other copies until their folders sync: they are left out with it
/// (added to `account.gone`), once proved to be it (`proved_copies`). A message
/// that only has its headers stays listed.
fn hide_label_copies(state: &Arc<DaemonState>, account: &mut Account) {
    use crate::search_index::GoneCopies;
    use std::time::Instant;
    let known = || state.search_index.gone_copies.lock().unwrap_or_else(|e| e.into_inner());
    let gone: Vec<At> = account.gone.iter().flat_map(|(mailbox, uids)| uids.iter().map(|uid| (account.account_id.clone(), mailbox.clone(), *uid))).collect();
    let ask: Vec<At> = {
        let (mut known, now) = (known(), Instant::now());
        let due = |at: &&At| match known.get(*at) {
            None => true,
            Some(GoneCopies::Asked(_)) => false,
            Some(GoneCopies::Known { until, .. }) => until.is_some_and(|until| until <= now),
        };
        let ask: Vec<At> = gone.iter().filter(due).cloned().collect();
        known.extend(ask.iter().map(|at| (at.clone(), GoneCopies::Asked(now))));
        ask
    };
    if !ask.is_empty() {
        let (state, account) = (Arc::clone(state), account.clone());
        // Called on a blocking thread (`route`), so there is a runtime.
        let runtime = tokio::runtime::Handle::current();
        runtime.clone().spawn_blocking(move || {
            let mut found: HashMap<At, Vec<(String, u32)>> = HashMap::new();
            match runtime.block_on(label_copies(&state, &account, &ask)) {
                Ok(twins) => for twin in twins {
                    found.entry((twin.account_id, twin.original.0, twin.original.1)).or_default().push((twin.member.mailbox, twin.member.uid));
                },
                Err(e) => tracing::info!("views: copies of deleted messages not looked up: {e}"),
            }
            let any = !found.is_empty();
            {
                let mut known = state.search_index.gone_copies.lock().unwrap_or_else(|e| e.into_inner());
                for at in ask {
                    let copies = found.remove(&at).unwrap_or_default();
                    let until = copies.is_empty().then(|| Instant::now() + HIDE_PROOF_AGAIN);
                    known.insert(at, GoneCopies::Known { copies, until });
                }
            }
            if any {
                state.events.emit("search-index-rows-changed", serde_json::json!({}));
            }
        });
    }
    let waits = |at: &At| matches!(known().get(at), Some(GoneCopies::Asked(since)) if since.elapsed() < HIDE_PROOF_WAIT);
    while gone.iter().any(waits) {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let known = known();
    for at in &gone {
        if let Some(GoneCopies::Known { copies, .. }) = known.get(at) {
            for (mailbox, uid) in copies {
                account.gone.entry(mailbox.clone()).or_default().push(*uid);
            }
        }
    }
}

/// The proved copies of the messages at `asked`, by what the index lists there.
async fn label_copies(state: &Arc<DaemonState>, account: &Account, asked: &[At]) -> Result<Vec<Twin>, String> {
    let mut messages = Vec::new();
    let mut folders: std::collections::BTreeMap<&str, Vec<u32>> = std::collections::BTreeMap::new();
    for (_, mailbox, uid) in asked {
        folders.entry(mailbox).or_default().push(*uid);
    }
    for (mailbox, uids) in folders {
        for row in crate::search_index::rows_reply(&state.search_index, &account.account_id, mailbox, &uids) {
            if let Some(uid) = row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()) {
                let message_id = row.get("messageId").and_then(Value::as_str).map(str::to_owned);
                messages.push(Message { account_id: account.account_id.clone(), mailbox: mailbox.to_owned(), uid, message_id, native_identity: None });
            }
        }
    }
    Ok(proved_copies(state, twins_of(state, std::slice::from_ref(account), &messages)?).await.0)
}

/// Uids per custody lock hold in `hidden_members`.
const HIDDEN_MEMBERS_UNIT: usize = 900;

/// An optional map parameter: absent or null is empty.
fn optional_param<T: serde::de::DeserializeOwned + Default>(params: &Value, key: &str) -> Result<T, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(T::default()),
        Some(value) => serde_json::from_value(value.clone()).map_err(|e| format!("{key}: {e}")),
    }
}

/// `{ available, members: { account: { mailbox: { uids, unread } } } }`: the
/// union of every view's messages, narrowed to the uids the header cache
/// lists (what the mail list shows), with `unread` counted from the cached
/// server flags. A mailbox the account does not know (a local-only folder)
/// is never hidden. An index or custody store that cannot answer is
/// `available: false` with no members, which the app reads as "hide nothing";
/// an empty `members` with `available: true` is a real "nothing to hide".
///
/// Each (view, account, mailbox) counts only where `picks` names the view.
fn hidden_members(
    state: &DaemonState,
    all: &[View],
    accounts: &[Account],
    keys: &HashMap<String, HashMap<String, Vec<String>>>,
    picks: &HidePicks,
) -> Result<Value, String> {
    use std::collections::{BTreeMap, BTreeSet};
    let unavailable = || serde_json::json!({ "available": false, "members": {} });
    let now = mailvault_core::clock::now_secs();
    let mut found: BTreeMap<String, BTreeMap<String, BTreeSet<u32>>> = BTreeMap::new();
    let empty = HashMap::new();
    for view in all {
        let per_view = keys.get(&view.id).unwrap_or(&empty);
        // A view no pick names for an account is not run there at all.
        let picked: Vec<Account> =
            accounts.iter().filter(|account| picks.runs_for(&view.id, &account.account_id)).cloned().collect();
        // Keys only, uncapped, one index lock hold per group of accounts the
        // view filters alike (`view_eval::batches`): no row JSON, no snippet,
        // no page walk, and no whole-index probe repeated per account.
        for (request, group) in mailvault_core::view_eval::batches(&view.def, &picked, per_view, now) {
            let hits = match crate::search_index::member_keys(&state.search_index, &request)? {
                Ok(hits) => hits,
                Err(_) => return Ok(unavailable()),
            };
            for (account_id, vault_dir, uid) in hits {
                let Some(account) = group.iter().find(|account| account.account_id == account_id) else { continue };
                let (mailbox, local_only, _) =
                    crate::handlers::mail_search::mailbox_for_vault_dir(&vault_dir, &account.known_mailboxes);
                // A local-only (or ambiguous) folder is not on the list it
                // would be hidden from.
                if local_only {
                    continue;
                }
                if !picks.in_mailbox(&view.id, &account.account_id, &mailbox) {
                    continue;
                }
                found.entry(account.account_id.clone()).or_default().entry(mailbox).or_default().insert(uid);
            }
        }
    }
    let mut members = serde_json::Map::new();
    for (account_id, mailboxes) in found {
        let mut per_account = serde_json::Map::new();
        for (mailbox, uids) in mailboxes {
            let wanted: Vec<u32> = uids.into_iter().collect();
            let mut kept: Vec<u32> = Vec::with_capacity(wanted.len());
            let mut unread = 0u64;
            // One custody lock hold per unit, released between units: a
            // foreground header read waits on this lock, and a broad view
            // over a large folder is tens of thousands of rows. Only each
            // row's uid and flags are read, never the whole header.
            for unit in wanted.chunks(HIDDEN_MEMBERS_UNIT) {
                let listed = match crate::custody::with_conn(state, |conn| {
                    mailvault_core::custody::cache::flags_by_uids(conn, &account_id, &mailbox, unit)
                }) {
                    Ok(listed) => listed,
                    // No cache to check against is unknown membership, not none.
                    Err(e) => {
                        tracing::warn!("[views] hidden_members: header cache unreadable for {account_id}: {e}");
                        return Ok(unavailable());
                    }
                };
                for (uid, flags) in &listed {
                    kept.push(*uid);
                    if !flags.iter().any(|flag| flag.eq_ignore_ascii_case("\\Seen")) {
                        unread += 1;
                    }
                }
            }
            if kept.is_empty() {
                continue;
            }
            kept.sort_unstable();
            per_account.insert(mailbox, serde_json::json!({ "uids": kept, "unread": unread }));
        }
        if !per_account.is_empty() {
            members.insert(account_id, Value::Object(per_account));
        }
    }
    Ok(serde_json::json!({ "available": true, "members": members }))
}

/// `{ available, members: { view: { account: { mailbox: [uid] } } } }`: each
/// view's own members, narrowed to the uids the header cache lists, as
/// `hidden_members` narrows its union. A view with nothing listed is left out.
/// An index or custody store that cannot answer is `available: false`.
fn picker_members(
    state: &DaemonState,
    all: &[View],
    accounts: &[Account],
    keys: &HashMap<String, HashMap<String, Vec<String>>>,
) -> Result<Value, String> {
    use std::collections::{BTreeMap, BTreeSet};
    let unavailable = || serde_json::json!({ "available": false, "members": {} });
    let now = mailvault_core::clock::now_secs();
    let empty = HashMap::new();
    // account -> mailbox -> view -> uids
    let mut found: BTreeMap<String, BTreeMap<String, BTreeMap<String, BTreeSet<u32>>>> = BTreeMap::new();
    for view in all {
        let per_view = keys.get(&view.id).unwrap_or(&empty);
        // One probe per group of accounts the view filters alike, as above.
        for (request, group) in mailvault_core::view_eval::batches(&view.def, accounts, per_view, now) {
            let hits = match crate::search_index::member_keys(&state.search_index, &request)? {
                Ok(hits) => hits,
                Err(_) => return Ok(unavailable()),
            };
            for (account_id, vault_dir, uid) in hits {
                let Some(account) = group.iter().find(|account| account.account_id == account_id) else { continue };
                let (mailbox, local_only, _) =
                    crate::handlers::mail_search::mailbox_for_vault_dir(&vault_dir, &account.known_mailboxes);
                if local_only {
                    continue;
                }
                found
                    .entry(account.account_id.clone())
                    .or_default()
                    .entry(mailbox)
                    .or_default()
                    .entry(view.id.clone())
                    .or_default()
                    .insert(uid);
            }
        }
    }
    let mut members: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
    for (account_id, mailboxes) in found {
        for (mailbox, per_view) in mailboxes {
            // One cache read per folder, over every view's uids at once.
            let wanted: Vec<u32> = per_view.values().flatten().copied().collect::<BTreeSet<u32>>().into_iter().collect();
            let mut listed: BTreeSet<u32> = BTreeSet::new();
            for unit in wanted.chunks(HIDDEN_MEMBERS_UNIT) {
                match crate::custody::with_conn(state, |conn| {
                    mailvault_core::custody::cache::flags_by_uids(conn, &account_id, &mailbox, unit)
                }) {
                    Ok(rows) => listed.extend(rows.iter().map(|(uid, _)| *uid)),
                    Err(e) => {
                        tracing::warn!("[views] picker_members: header cache unreadable for {account_id}: {e}");
                        return Ok(unavailable());
                    }
                }
            }
            for (view_id, uids) in per_view {
                let kept: Vec<u32> = uids.into_iter().filter(|uid| listed.contains(uid)).collect();
                if kept.is_empty() {
                    continue;
                }
                let per_account = members.entry(view_id).or_default();
                let boxes = per_account
                    .entry(account_id.clone())
                    .or_insert_with(|| Value::Object(serde_json::Map::new()));
                if let Value::Object(boxes) = boxes {
                    boxes.insert(mailbox.clone(), serde_json::json!(kept));
                }
            }
        }
    }
    let members: serde_json::Map<String, Value> =
        members.into_iter().map(|(view, accounts)| (view, Value::Object(accounts))).collect();
    Ok(serde_json::json!({ "available": true, "members": members }))
}

/// The flags of a row that holds no vault file come from the server, not from
/// the index. Such a row's file name is the only place the index keeps its
/// flags, and with no file there is nothing for a read-state change to rename,
/// so the row shows the flags it was indexed with for good. The header cache is
/// what every read-state writer (a sync, a mark read) patches, and it names the
/// same flags a file name would spell. A row with a vault copy has the flags of
/// its file, which the registry names at once and the index only after its next
/// pass; a row neither has an entry for keeps what the index says.
fn overlay_current_flags(state: &DaemonState, account_id: &str, rows: &mut [Value]) {
    let mut wanted: HashMap<String, Vec<u32>> = HashMap::new();
    let mut in_vault: HashMap<String, Vec<u32>> = HashMap::new();
    for row in rows.iter() {
        let held = row.get("isArchived").and_then(Value::as_bool) == Some(true)
            || row.get("_localOnlyFolder").and_then(Value::as_bool) == Some(true);
        let (Some(mailbox), Some(uid)) = (
            row.get("_mailbox").and_then(Value::as_str),
            row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()),
        ) else {
            continue;
        };
        let of = if held { &mut in_vault } else { &mut wanted };
        of.entry(mailbox.to_owned()).or_default().push(uid);
    }
    let mut current: HashMap<(String, u32), Vec<String>> = HashMap::new();
    for (mailbox, uids) in wanted {
        let Ok(headers) = crate::custody::with_conn(state, |conn| {
            mailvault_core::custody::cache::load_by_uids(conn, account_id, &mailbox, &uids)
        }) else {
            continue;
        };
        for header in headers {
            let Some(uid) = header.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()) else { continue };
            let imap: Vec<String> = header
                .get("flags")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            let name = mailvault_core::message_store::entry_name(uid, &mailvault_core::vault_flags::merge_flags(&[], &imap));
            current.insert((mailbox.clone(), uid), mailvault_core::message_store::flags_in_name(&name));
        }
    }
    for (mailbox, uids) in in_vault {
        let flags = state.vault_registry.known_flags(account_id, &mailbox, &uids);
        current.extend(flags.into_iter().map(|(uid, flags)| ((mailbox.clone(), uid), flags)));
    }
    for row in rows.iter_mut() {
        let key = (
            row.get("_mailbox").and_then(Value::as_str).unwrap_or("").to_owned(),
            row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()).unwrap_or(0),
        );
        if let (Some(flags), Some(object)) = (current.get(&key), row.as_object_mut()) {
            object.insert("flags".into(), serde_json::json!(flags));
        }
    }
}

/// One folder of a view: each account's own path for it.
type Folder = std::collections::BTreeMap<String, String>;

fn folder_param(params: &Value) -> Result<Option<Folder>, String> {
    match params.get("folder") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone()).map(Some).map_err(|e| format!("folder: {e}")),
    }
}

/// The view's requests (`view_eval::batches`): accounts the view filters
/// alike are one statement, and no account named is every account. Narrowed
/// to `folder`, each account reads only its own path for it (accounts that
/// share a path still share a statement), and an account it names nothing on
/// is left out. The view's own exclusions stay.
fn view_batches<'a>(
    def: &ViewDef,
    accounts: &'a [Account],
    keys: &HashMap<String, Vec<String>>,
    now: i64,
    folder: Option<&Folder>,
) -> Vec<(SearchRequest, Vec<&'a Account>)> {
    let Some(folder) = folder else { return mailvault_core::view_eval::batches(def, accounts, keys, now) };
    let mut paths: Vec<&String> = folder.values().collect();
    paths.sort();
    paths.dedup();
    let mut out = Vec::new();
    for path in paths {
        if !def.mailboxes.is_empty() && !def.mailboxes.contains(path) {
            continue;
        }
        let on_path: Vec<Account> =
            accounts.iter().filter(|account| folder.get(&account.account_id) == Some(path)).cloned().collect();
        let narrowed = ViewDef { mailboxes: vec![path.clone()], ..def.clone() };
        for (request, group) in mailvault_core::view_eval::batches(&narrowed, &on_path, keys, now) {
            let ids: Vec<&str> = group.iter().map(|account| account.account_id.as_str()).collect();
            out.push((request, accounts.iter().filter(|account| ids.contains(&account.account_id.as_str())).collect()));
        }
    }
    out
}

/// Where a folder sits in the list under a view, and the key it goes by on
/// every account: its IMAP role, else its own path.
const ROLES: [(&str, &str); 5] = [("\\Sent", "sent"), ("\\Drafts", "drafts"), ("\\Archive", "archive"), ("\\Junk", "junk"), ("\\Trash", "trash")];
const ROLE_ORDER: [&str; 6] = ["inbox", "sent", "drafts", "archive", "junk", "trash"];

fn role_of(path: &str, account: &Account) -> Option<&'static str> {
    if path.eq_ignore_ascii_case("INBOX") {
        return Some("inbox");
    }
    ROLES.iter().find(|(use_, _)| account.special_use.get(*use_).is_some_and(|p| p == path)).map(|(_, role)| *role)
}

/// `views.folders`: what the view finds per folder, grouped across accounts
/// by role (Sent is Sent whatever each account calls it), else by path.
/// A view's total and unread over every account, one statement per batch;
/// `Err` is why the index cannot answer.
fn count_with_unread(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    seen: &[mailvault_core::search_index::query::HeaderSeen],
) -> Result<Result<(u64, u64), &'static str>, String> {
    let now = mailvault_core::clock::now_secs();
    let (mut total, mut unread) = (0, 0);
    for (request, _) in view_batches(def, accounts, keys, now, None) {
        match crate::search_index::count_with_unread(&state.search_index, &request, seen)? {
            Err(reason) => return Ok(Err(reason)),
            Ok((t, u)) => {
                total += t;
                unread += u;
            }
        }
    }
    Ok(Ok((total, unread)))
}

fn folders(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    with_unread: bool,
) -> Result<Value, String> {
    let now = mailvault_core::clock::now_secs();
    // key -> (role, (first account's position, its path), count, targets)
    let mut groups: HashMap<String, (Option<&'static str>, (usize, String), u64, Folder)> = HashMap::new();
    let mut unread_of: HashMap<String, u64> = HashMap::new();
    for (request, _) in mailvault_core::view_eval::batches(def, accounts, keys, now) {
        let counted = match crate::search_index::folder_counts(&state.search_index, &request, with_unread)? {
            Err(reason) => return Ok(serde_json::json!({ "available": false, "reason": reason, "folders": [] })),
            Ok(counted) => counted,
        };
        for (account_id, vault_dir, count, unread) in counted {
            let Some((position, account)) = accounts.iter().enumerate().find(|(_, a)| a.account_id == account_id) else { continue };
            let (mailbox, local_only, ambiguous) =
                crate::handlers::mail_search::mailbox_for_vault_dir(&vault_dir, &account.known_mailboxes);
            let path = if local_only { vault_dir.clone() } else { mailbox };
            // A local folder or a name two folders share is never guessed a role.
            let role = if local_only || ambiguous { None } else { role_of(&path, account) };
            let key = role.map_or_else(|| format!("box:{path}"), str::to_owned);
            *unread_of.entry(key.clone()).or_default() += unread;
            let entry = groups.entry(key).or_insert_with(|| (role, (position, path.clone()), 0, Folder::new()));
            if position < entry.1 .0 {
                entry.1 = (position, path.clone());
            }
            entry.2 += count;
            entry.3.insert(account_id, path);
        }
    }
    let mut list: Vec<(String, (Option<&'static str>, (usize, String), u64, Folder))> =
        groups.into_iter().filter(|(_, group)| group.2 > 0).collect();
    let rank = |role: Option<&str>| role.and_then(|r| ROLE_ORDER.iter().position(|o| *o == r)).unwrap_or(ROLE_ORDER.len());
    list.sort_by(|(_, a), (_, b)| rank(a.0).cmp(&rank(b.0)).then_with(|| a.1 .1.to_lowercase().cmp(&b.1 .1.to_lowercase())));
    let folders: Vec<Value> = list
        .into_iter()
        .map(|(key, (role, (_, name), count, targets))| {
            let mut folder = serde_json::json!({ "key": key, "name": name, "count": count, "targets": targets });
            if with_unread {
                folder["unread"] = unread_of.get(&key).copied().unwrap_or(0).into();
            }
            if let Some(role) = role {
                folder["role"] = role.into();
            }
            folder
        })
        .collect();
    Ok(serde_json::json!({ "available": true, "folders": folders }))
}

/// One page of a view, newest first across its requests. `after`: where the
/// page before ended; the reply's `cursor` is where this one does, null once
/// every hit was listed.
fn evaluate(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    limit: usize,
    folder: Option<&Folder>,
    after: Option<PageKey>,
) -> Result<Value, String> {
    let now = mailvault_core::clock::now_secs();
    let batches = view_batches(def, accounts, keys, now, folder);
    // One hit more than the page is asked for, so a page knows it is the last.
    let limit = limit.min(MAX_LIMIT - 1);
    let asked = if limit == 0 { 0 } else { limit + 1 };
    let mut totals: Vec<u64> = Vec::with_capacity(batches.len());
    let mut hits: Vec<(usize, mailvault_core::search_index::query::SearchHit)> = Vec::new();
    let mut needles: Vec<Vec<String>> = Vec::with_capacity(batches.len());
    for (at, (request, _)) in batches.iter().enumerate() {
        // `views.counts` wants the totals and nothing else: no page, no row
        // JSON per view per account only to throw it away.
        let request = SearchRequest { limit: Some(asked), after, ..request.clone() };
        let page = match crate::search_index::search_page(&state.search_index, &request)? {
            // An index that cannot answer says so. An empty list would read as
            // "nothing matches this view", which is a different statement.
            Err(reason) => return Ok(serde_json::json!({ "available": false, "reason": reason, "rows": [] })),
            Ok(page) => page,
        };
        totals.push(page.total);
        needles.push(page.needles);
        hits.extend(page.hits.into_iter().map(|hit| (at, hit)));
    }
    // Newest first across every account, the way the list already reads.
    let (hits, end) = newest_page(hits, limit);
    let order: HashMap<(String, String, u32), usize> =
        hits.iter().enumerate().map(|(n, (_, hit))| ((hit.account_id.clone(), hit.vault_dir.clone(), hit.uid), n)).collect();
    let mut rows: Vec<Value> = Vec::new();
    let mut thread_rows: Vec<Value> = Vec::new();
    for (at, (_, group)) in batches.iter().enumerate() {
        for account in group {
            let hits: Vec<_> = hits.iter().filter(|(of, hit)| *of == at && hit.account_id == account.account_id).map(|(_, hit)| hit.clone()).collect();
            // The custody read below walks every entry the account holds.
            if hits.is_empty() {
                continue;
            }
            // The same custody proof search reads: an archived copy the
            // server no longer holds is "local only" here too, not a row
            // that still offers to delete itself from the server.
            let custody = crate::custody::read_account_entries(state, &account.account_id)
                .map(crate::handlers::mail_search::custody_by_vault_uid)
                .unwrap_or_default();
            let mut page = rows_of(state, account, &custody, hits, needles[at].clone());
            thread_rows.extend(rows_of(state, account, &custody, thread_mates(state, account, &mut page), Vec::new()));
            rows.append(&mut page);
        }
    }
    let text = |row: &Value, key: &str| row.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    rows.sort_by_cached_key(|row| {
        let uid = row.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()).unwrap_or(0);
        order.get(&(text(row, "_accountId"), text(row, "vaultDir"), uid)).copied().unwrap_or(usize::MAX)
    });
    let total: u64 = totals.iter().sum();
    Ok(serde_json::json!({ "available": true, "rows": rows, "threadRows": thread_rows, "total": total, "cursor": end }))
}

/// Hits of one account as the list's rows.
fn rows_of(
    state: &DaemonState,
    account: &Account,
    custody: &HashMap<(String, u32), Value>,
    hits: Vec<SearchHit>,
    needles: Vec<String>,
) -> Vec<Value> {
    let mut page = crate::search_index::assemble_rows(&SearchPage { hits, total: 0, needles });
    for row in &mut page {
        let vault_dir = row.get("vaultDir").and_then(Value::as_str).unwrap_or("").to_owned();
        crate::handlers::mail_search::stamp_local_row(row, &account.account_id, &vault_dir, &account.known_mailboxes, false, custody);
    }
    overlay_current_flags(state, &account.account_id, &mut page);
    page
}

/// The rest of the conversations `page` holds mail of (your replies, mail the
/// view does not find), one copy a message, the Inbox's or Sent's first; none
/// from the bin, junk or drafts. The rows of `page` take on the headers the list
/// threads by, which the index does not keep. Without the header cache the
/// rows stay as they are: a view lists its mail either way.
fn thread_mates(state: &DaemonState, account: &Account, page: &mut [Value]) -> Vec<SearchHit> {
    use mailvault_core::custody::cache;
    let key_of = |row: &Value| Some((row.get("_mailbox")?.as_str()?.to_owned(), u32::try_from(row.get("uid")?.as_u64()?).ok()?));
    let seeds: Vec<(String, u32, Option<String>)> = page
        .iter()
        .filter_map(|row| key_of(row).map(|(mailbox, uid)| (mailbox, uid, row.get("messageId").and_then(Value::as_str).map(str::to_owned))))
        .collect();
    let skip = ["\\Trash", "\\Junk", "\\Drafts"].iter().filter_map(|role| account.special_use.get(*role).cloned()).collect();
    let (own, mut mates) = match crate::custody::with_conn(state, |conn| cache::conversations(conn, &account.account_id, &seeds, &skip)) {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!("views: could not read the conversations of {}: {error}", account.account_id);
            return Vec::new();
        }
    };
    let own: HashMap<(String, u32), cache::Threaded> = own.into_iter().map(|row| ((row.mailbox.clone(), row.uid), row)).collect();
    for row in page.iter_mut() {
        if let (Some(headers), Some(object)) = (key_of(row).and_then(|key| own.get(&key)), row.as_object_mut()) {
            object.insert("references".into(), headers.references.clone().into());
            object.insert("inReplyTo".into(), headers.in_reply_to.clone().into());
        }
    }
    let mut listed: std::collections::HashSet<String> =
        seeds.iter().filter_map(|(_, _, id)| id.as_deref().and_then(cache::message_id_key)).collect();
    mates.sort_by_key(|mate| match role_of(&mate.mailbox, account) {
        Some("inbox") => 0,
        Some("sent") => 1,
        _ => 2,
    });
    mates.retain(|mate| account.known_mailboxes.contains(&mate.mailbox) && mate.message_id.as_ref().is_none_or(|id| listed.insert(id.clone())));
    let headers: HashMap<(String, u32), cache::Threaded> = mates
        .into_iter()
        .map(|mate| ((mailvault_core::search_index::text::vault_dir_name(&mate.mailbox), mate.uid), mate))
        .collect();
    let places: Vec<(String, u32)> = headers.keys().cloned().collect();
    let hits = crate::search_index::hits_at(&state.search_index, &account.account_id, &places).ok().and_then(Result::ok).unwrap_or_default();
    hits.into_iter()
        .filter_map(|mut hit| {
            let mate = headers.get(&(hit.vault_dir.clone(), hit.uid))?;
            // A uid the folder gave to another message since is not this one.
            if hit.message_id.as_deref().and_then(cache::message_id_key) != mate.message_id {
                return None;
            }
            let mut row: Value = serde_json::from_str(&hit.row_json).ok()?;
            let object = row.as_object_mut()?;
            object.insert("references".into(), mate.references.clone().into());
            object.insert("inReplyTo".into(), mate.in_reply_to.clone().into());
            hit.row_json = row.to_string();
            Some(hit)
        })
        .collect()
}

/// `views.senders`: the senders of what the view finds with its sender rules
/// off, merged across accounts. `own` is an address any account in scope owns.
fn senders(
    state: &DaemonState,
    def: &ViewDef,
    accounts: &[Account],
    keys: &HashMap<String, Vec<String>>,
    limit: usize,
) -> Result<Value, String> {
    let now = mailvault_core::clock::now_secs();
    let open = ViewDef { senders: Vec::new(), exclude_senders: Vec::new(), ..def.clone() };
    let batches = mailvault_core::view_eval::batches(&open, accounts, keys, now);
    let mut merged: std::collections::BTreeMap<String, (String, u64)> = std::collections::BTreeMap::new();
    let mut own: Vec<String> = Vec::new();
    for (request, group) in batches {
        own.extend(group.iter().flat_map(|account| own_addresses(account)));
        let counted = match crate::search_index::sender_counts(&state.search_index, &request, limit)? {
            Err(reason) => return Ok(serde_json::json!({ "available": false, "reason": reason, "senders": [] })),
            Ok(counted) => counted,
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
    let senders: Vec<Value> = ranked
        .into_iter()
        .map(|(address, name, count)| {
            let mine = own.contains(&address);
            serde_json::json!({ "address": address, "name": name, "count": count, "own": mine })
        })
        .collect();
    Ok(serde_json::json!({ "available": true, "senders": senders }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::search_index::{db as index_db, lock};
    use serde_json::json;

    fn st() -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-views-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = DaemonState::for_test(dir.clone(), dir, true);
        state.seed_accounts_for_test(&["a"]);
        state
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> Value {
        let resp = route(s, method, &params, json!(1)).await.expect("routed");
        resp.result.unwrap_or_else(|| panic!("{method} failed: {:?}", resp.error))
    }

    /// One indexed message. `filename` carries the flags, exactly as the vault
    /// spells them.
    fn seed(conn: &rusqlite::Connection, uid: u32, filename: &str, subject: &str, attachments: bool, message_id: &str) {
        let row = json!({ "uid": uid, "subject": subject, "messageId": message_id, "from": {"address": "ann@x.test"} });
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc,
               from_addr_lc, from_name_lc, subject_lc, addrs_lc, has_attachments, body_state, row_json, flags)
             VALUES ('a','INBOX',?1,?2,0,0,?3,1788825600,'ann@x.test','ann',?4,'me@x.test',?5,1,?6,?7)",
            rusqlite::params![
                uid,
                filename,
                message_id,
                subject.to_lowercase(),
                attachments,
                row.to_string(),
                mailvault_core::message_store::flag_letters(&mailvault_core::message_store::flags_in_name(filename)),
            ],
        )
        .unwrap();
    }

    fn index(s: &Arc<DaemonState>) {
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        seed(&conn, 1, &format!("1{p}FS.eml"), "Starred one", false, "<one@x.test>");
        seed(&conn, 2, &format!("2{p}S.eml"), "Plain two", true, "<two@x.test>");
        seed(&conn, 3, &format!("3{p}.eml"), "Unread three", false, "<three@x.test>");
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
    }

    fn accounts() -> Value {
        json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX"] }])
    }

    /// A message that holds no vault file has no file name to rename when its
    /// read state changes, so the index row keeps the flags it was indexed
    /// with. The server's flags (the header cache, patched by every read-state
    /// writer) are what such a row must show.
    /// A view's mail reads as its conversations, as All Inboxes does: the
    /// reply in Sent, which the view does not find, comes beside the rows.
    #[tokio::test]
    async fn a_view_answers_the_rest_of_its_conversations_beside_its_rows() {
        let s = st();
        index(&s);
        {
            let guard = lock(&s.search_index.db);
            let conn = guard.as_ref().unwrap();
            for (uid, dir, id, from) in [(9, "Sent", "<mine@x.test>", "me@x.test"), (8, "Trash", "<bin@x.test>", "me@x.test")] {
                conn.execute(
                    "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc,
                       from_addr_lc, from_name_lc, subject_lc, addrs_lc, has_attachments, body_state, row_json)
                     VALUES ('a',?1,?2,?2 || ':2,S',0,0,?3,1788825601,?4,'me','re','ann@x.test',0,1,?5)",
                    rusqlite::params![dir, uid, id, from, json!({ "uid": uid, "subject": "Re", "messageId": id, "from": { "address": from } }).to_string()],
                )
                .unwrap();
            }
        }
        crate::custody::with_conn(&s, |c| {
            for (mailbox, uid, header) in [
                ("INBOX", 1, json!({ "uid": 1, "messageId": "<one@x.test>" })),
                ("INBOX", 3, json!({ "uid": 3, "messageId": "<three@x.test>", "inReplyTo": "<mine@x.test>", "references": ["<one@x.test>", "<mine@x.test>"] })),
                ("Sent", 9, json!({ "uid": 9, "messageId": "<mine@x.test>", "inReplyTo": "<one@x.test>", "flags": ["\\Seen"] })),
                ("Trash", 8, json!({ "uid": 8, "messageId": "<bin@x.test>", "inReplyTo": "<one@x.test>" })),
            ] {
                c.execute("INSERT INTO header_cache VALUES ('a', ?1, ?2, 1, 1, ?3)", rusqlite::params![mailbox, uid, header.to_string()])
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .unwrap();
        let accounts = json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Sent", "Trash"], "specialUse": { "\\Sent": "Sent", "\\Trash": "Trash" } }]);
        let out = call(&s, "views.evaluate", json!({ "def": { "senders": ["ann@x.test"] }, "accounts": accounts })).await;
        assert_eq!(out["total"], 3, "the thread adds nothing to the count: {out}");
        let mates = out["threadRows"].as_array().unwrap();
        assert_eq!(mates.len(), 1, "{mates:?}");
        assert_eq!((mates[0]["_mailbox"].as_str(), mates[0]["uid"].as_u64(), mates[0]["inReplyTo"].as_str()), (Some("Sent"), Some(9), Some("<one@x.test>")));
        let three = out["rows"].as_array().unwrap().iter().find(|row| row["uid"] == 3).unwrap();
        assert_eq!(three["references"], json!(["<one@x.test>", "<mine@x.test>"]));
        // The whole view holds the reply itself: a row, not a mate.
        let all = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts })).await;
        assert!(all["threadRows"].as_array().unwrap().iter().all(|row| row["uid"] != 9), "{all}");
    }

    #[tokio::test]
    async fn a_row_with_no_vault_copy_shows_the_server_flags_not_the_indexed_ones() {
        let s = st();
        index(&s);
        crate::custody::with_conn(&s, |conn| {
            let header = |uid: u32, flags: Value| json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(
                conn, "a", "INBOX",
                &json!({ "emails": [header(3, json!(["\\Seen"])), header(1, json!(["\\Seen"]))] }).to_string(),
            )
        })
        .unwrap();
        let out = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts() })).await;
        let flags_of = |uid: u64| -> Vec<String> {
            let row = out["rows"].as_array().unwrap().iter().find(|r| r["uid"] == uid).unwrap();
            row["flags"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_owned()).collect()
        };
        assert!(flags_of(3).contains(&"\\Seen".to_owned()), "read on the server, indexed unread: {:?}", flags_of(3));
        // Nothing cached for uid 2: its own file name stays the answer.
        assert!(flags_of(2).contains(&"\\Seen".to_owned()), "{:?}", flags_of(2));
        // The other way round: indexed starred, the server has since dropped the star.
        assert!(!flags_of(1).contains(&"\\Flagged".to_owned()), "{:?}", flags_of(1));
    }

    /// A mark renames the vault file at once and the index hears of it later: a
    /// view run in between showed the message as it was before the mark.
    #[tokio::test]
    async fn a_vault_row_shows_its_file_s_flags_before_the_index_has_them() {
        let s = st();
        index(&s);
        let root = s.data_dir.clone();
        mailvault_core::vault_files::store(&s.vault_registry, &root, "a", "INBOX", 3, b"Message-ID: <three@x.test>\r\n\r\nx", &["archived".to_string()], true).unwrap();
        {
            let guard = lock(&s.search_index.db);
            let name = format!("3{}A.eml", mailvault_core::maildir::INFO_PREFIX);
            guard.as_ref().unwrap().execute("UPDATE messages SET filename = ?1, flags = 'A' WHERE uid = 3", [name]).unwrap();
        }
        s.vault_registry.files(&root, "a", "INBOX").expect("a listed folder");
        let read = mailvault_core::vault_flags::FlagChange { uid: 3, flags: vec!["\\Seen".into()], on: Some(true) };
        crate::handlers::vault_flags::apply_flags(&s, "a", "INBOX", None, None, &[read], true).unwrap();
        let out = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts() })).await;
        let row = out["rows"].as_array().unwrap().iter().find(|r| r["uid"] == 3).unwrap();
        assert_eq!(row["isArchived"], true, "{row}");
        assert!(row["flags"].as_array().unwrap().contains(&json!("\\Seen")), "{row}");
        // One the registry knows nothing of keeps what the index says.
        let row = out["rows"].as_array().unwrap().iter().find(|r| r["uid"] == 1).unwrap();
        assert!(row["flags"].as_array().unwrap().contains(&json!("\\Flagged")), "{row}");
    }

    /// "Addressed to me" and "not from me" mean every address the account
    /// owns: mail to an alias is to you, and mail sent from one is yours.
    #[test]
    fn to_me_and_not_from_me_cover_every_alias() {
        let account: Account = serde_json::from_value(json!({
            "accountId": "a", "address": "Me@x.test", "aliases": ["Desk@x.test", "me@x.test", " "]
        }))
        .unwrap();
        let def = ViewDef { to_me: true, not_from_me: true, ..Default::default() };
        let request = request_for(&def, &account, &HashMap::new(), 0);
        assert_eq!(request.to_any, vec!["me@x.test".to_string(), "desk@x.test".to_string()]);
        assert_eq!(request.from_none, request.to_any);

        // An app that sends no aliases still gets the login alone.
        let bare: Account = serde_json::from_value(json!({ "accountId": "a", "address": "me@x.test" })).unwrap();
        assert_eq!(request_for(&def, &bare, &HashMap::new(), 0).to_any, vec!["me@x.test".to_string()]);
    }

    /// "Download attachments" on a view: only the messages it finds that carry
    /// one, even when the view itself does not ask for attachments.
    #[tokio::test]
    async fn exporting_a_views_attachments_writes_only_what_it_finds() {
        let s = st();
        index(&s);
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let eml = "From: ann@x.test\r\nSubject: Plain two\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"B\"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nhi\r\n--B\r\nContent-Type: application/pdf; name=\"a.pdf\"\r\nContent-Disposition: attachment; filename=\"a.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--B--\r\n";
        std::fs::write(cur.join(format!("2{p}S.eml")), eml).unwrap();
        let dest = s.data_dir.join("out").join("View - Attachments");
        let mut events = s.events.subscribe();
        let started = call(&s, "views.export_attachments", json!({
            "def": {}, "accounts": accounts(), "destDir": dest.to_string_lossy(), "jobId": "v-1",
        })).await;
        assert_eq!(started, json!({"jobId": "v-1"}));
        let (progress, last) = crate::handlers::vault_files::finished_export(&mut events, "v-1").await;
        // Counted in messages: the one message the view found with an attachment.
        assert_eq!(progress.last().map(|f| (f["done"].clone(), f["total"].clone())), Some((json!(1), json!(1))));
        let out = &last["result"];
        assert_eq!(out["files"], 1, "{out}");
        assert_eq!(out["skipped"], 0, "{out}");
        assert!(dest.join("a.pdf").exists());
    }

    #[tokio::test]
    async fn exporting_a_searchs_rows_reads_exactly_those_messages() {
        let s = st();
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let eml = "From: ann@x.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"B\"\r\n\r\n--B\r\nContent-Type: application/pdf; name=\"b.pdf\"\r\nContent-Disposition: attachment; filename=\"b.pdf\"\r\n\r\nx\r\n--B--\r\n";
        std::fs::write(cur.join(format!("5{p}S.eml")), eml).unwrap();
        let dest = s.data_dir.join("out").join("Search - Attachments");
        let mut events = s.events.subscribe();
        call(&s, "views.export_attachments", json!({
            "messages": [{ "accountId": "a", "mailbox": "INBOX", "uid": 5 }, { "accountId": "a", "mailbox": "INBOX", "uid": 6 }],
            "destDir": dest.to_string_lossy(), "jobId": "v-2",
        })).await;
        let (_, last) = crate::handlers::vault_files::finished_export(&mut events, "v-2").await;
        let out = &last["result"];
        assert_eq!((out["files"].as_u64(), out["skipped"].as_u64()), (Some(1), Some(1)), "{out}");
        assert!(dest.join("b.pdf").exists());
    }

    /// The app knows which folder is the bin on this account; the daemon must
    /// never guess it from a name.
    #[tokio::test]
    async fn a_special_use_exclusion_is_resolved_through_the_account_that_named_it() {
        let s = st();
        {
            let conn = index_db::open(&s.data_dir).unwrap();
            let p = mailvault_core::maildir::INFO_PREFIX;
            seed(&conn, 1, &format!("1{p}S.eml"), "Kept", false, "<one@x.test>");
            conn.execute(
                "UPDATE messages SET vault_dir = 'Papierkorb' WHERE uid = 1",
                [],
            )
            .unwrap();
            seed(&conn, 2, &format!("2{p}S.eml"), "Also kept", false, "<two@x.test>");
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
        }
        let accounts = json!([{
            "accountId": "a", "address": "me@x.test",
            "knownMailboxes": ["INBOX", "Papierkorb"],
            "specialUse": { "\\Trash": "Papierkorb" }
        }]);
        let out = call(&s, "views.evaluate", json!({
            "def": { "excludeSpecial": ["\\Trash"] }, "accounts": accounts
        }))
        .await;
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![2], "the message in this account's bin is left out");
    }

    /// The editor's account buttons narrow the view. The app hands over every
    /// account it has; the definition decides which of them the view reads.
    #[tokio::test]
    async fn a_view_reads_only_the_accounts_its_definition_names() {
        let s = st();
        index(&s);
        let both = json!([
            { "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX"] },
            { "accountId": "b", "address": "you@x.test", "knownMailboxes": ["INBOX"] }
        ]);
        let total = |out: Value| out["total"].as_u64().unwrap();
        let only_b = call(&s, "views.evaluate", json!({ "def": { "accounts": ["b"] }, "accounts": both })).await;
        assert_eq!(total(only_b), 0, "account a's mail is outside a view scoped to b");
        let only_a = call(&s, "views.evaluate", json!({ "def": { "accounts": ["a"] }, "accounts": both })).await;
        assert_eq!(total(only_a), 3);
        let every = call(&s, "views.evaluate", json!({ "def": { "accounts": [] }, "accounts": both })).await;
        assert_eq!(total(every), 3, "no account named is every account");
    }

    /// A view reads the same custody proof search does. An archived copy the
    /// server has deleted used to come back as a plain server row, offering to
    /// delete itself from a server that no longer holds it.
    #[tokio::test]
    async fn an_archived_copy_deleted_on_the_server_is_local_only_in_a_view() {
        let s = st();
        {
            let conn = index_db::open(&s.data_dir).unwrap();
            let p = mailvault_core::maildir::INFO_PREFIX;
            seed(&conn, 4, &format!("4{p}AS.eml"), "Deleted upstream", false, "<four@x.test>");
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
        }
        crate::custody::open_into(&s).unwrap();
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::entries::upsert(
                conn,
                "a",
                "INBOX",
                &[json!({"uid": 4, "source": "local", "serverDeleted": true})],
            )
            .map(|_| ())
        })
        .unwrap();
        let out = evaluate(&s, json!({})).await;
        let row = &out["rows"][0];
        assert_eq!(row["uid"], 4);
        assert_eq!(row["serverDeleted"], true);
        assert_eq!(row["source"], "local-only");
    }

    /// A view over every account ran one index statement per account, each
    /// re-running the same whole-index FTS match: ~0.18s an account on a real
    /// 19-account vault, under the one index lock, for the sidebar's badges as
    /// much as for the click. Accounts the view filters the same way are one
    /// statement; only an account whose filters differ gets its own.
    #[tokio::test]
    async fn a_view_over_accounts_it_filters_alike_asks_the_index_once() {
        let s = st();
        {
            let conn = index_db::open(&s.data_dir).unwrap();
            let p = mailvault_core::maildir::INFO_PREFIX;
            seed(&conn, 1, &format!("1{p}S.eml"), "Lease one", true, "<one@x.test>");
            seed(&conn, 2, &format!("2{p}S.eml"), "Lease two", true, "<two@x.test>");
            seed(&conn, 3, &format!("3{p}S.eml"), "Other", false, "<three@x.test>");
            conn.execute("UPDATE messages SET account_id = 'b', date_utc = date_utc + 60 WHERE uid = 2", []).unwrap();
            // The merge across accounts sorts by the row's own date.
            conn.execute(
                "UPDATE messages SET row_json = json_set(row_json, '$.date',
                   CASE uid WHEN 2 THEN 'Tue, 08 Sep 2026 10:01:00 +0000' ELSE 'Tue, 08 Sep 2026 10:00:00 +0000' END)",
                [],
            )
            .unwrap();
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
        }
        let three = json!([
            { "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX"] },
            { "accountId": "b", "address": "you@x.test", "knownMailboxes": ["INBOX"] },
            { "accountId": "c", "address": "them@x.test", "knownMailboxes": ["INBOX"] }
        ]);
        let out = call(&s, "views.evaluate", json!({ "def": { "hasAttachments": true }, "accounts": three })).await;
        assert_eq!(s.search_index.search_scopes.lock().unwrap().len(), 1, "one statement for three accounts");
        let rows: Vec<(String, u64)> = out["rows"].as_array().unwrap().iter()
            .map(|r| (r["_accountId"].as_str().unwrap().to_owned(), r["uid"].as_u64().unwrap()))
            .collect();
        assert_eq!(rows, vec![("b".to_owned(), 2), ("a".to_owned(), 1)], "newest first, each row its own account");
        assert_eq!(out["total"], 2);

        // "Addressed to me" names each account's own address: no longer alike.
        s.search_index.search_scopes.lock().unwrap().clear();
        call(&s, "views.evaluate", json!({ "def": { "toMe": true }, "accounts": three })).await;
        assert_eq!(s.search_index.search_scopes.lock().unwrap().len(), 3);

        // The badges: one statement per view, and the same total the click shows.
        s.search_index.search_scopes.lock().unwrap().clear();
        let total = evaluate_def(&s, &ViewDef { has_attachments: true, ..Default::default() }, &three);
        assert_eq!(total, 2);
        assert_eq!(s.search_index.search_scopes.lock().unwrap().len(), 1);
    }

    fn evaluate_def(s: &Arc<DaemonState>, def: &ViewDef, accounts: &Value) -> u64 {
        let accounts: Vec<Account> = serde_json::from_value(accounts.clone()).unwrap();
        super::evaluate(s, def, &accounts, &HashMap::new(), 0, None, None).unwrap()["total"].as_u64().unwrap()
    }

    async fn evaluate(s: &Arc<DaemonState>, def: Value) -> Value {
        call(s, "views.evaluate", json!({ "def": def, "accounts": accounts() })).await
    }

    /// One indexed message from `from`, in the mailbox `a`/INBOX.
    fn seed_from(conn: &rusqlite::Connection, uid: u32, from: &str, name: &str, subject: &str, message_id: &str) {
        let row = json!({ "uid": uid, "subject": subject, "messageId": message_id, "from": {"address": from, "name": name} });
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc,
               from_addr_lc, from_name_lc, subject_lc, addrs_lc, has_attachments, body_state, row_json, flags)
             VALUES ('a','INBOX',?1,?2,0,0,?3,1788825600,?4,?5,?6,?4,0,1,?7,'')",
            rusqlite::params![
                uid,
                format!("{uid}{}.eml", mailvault_core::maildir::INFO_PREFIX),
                message_id,
                from,
                name.to_lowercase(),
                subject.to_lowercase(),
                row.to_string(),
            ],
        )
        .unwrap();
    }

    /// The landlord's inbox: the utility's bills, the same word in a mail the
    /// landlord sent a tenant, and a newsletter that only mentions it.
    fn bills_index(s: &Arc<DaemonState>) {
        let conn = index_db::open(&s.data_dir).unwrap();
        seed_from(&conn, 1, "bills@servico.lt", "Servico, UAB", "Saskaita Nr 1 komunaliniai", "<bill1@servico.lt>");
        seed_from(&conn, 2, "bills@servico.lt", "Servico, UAB", "Saskaita Nr 2 komunaliniai", "<bill2@servico.lt>");
        seed_from(&conn, 3, "me@x.test", "Me", "Komunaliniai", "<mine@x.test>");
        seed_from(&conn, 4, "news@shop.test", "Shop", "Komunaliniai discounts", "<news@shop.test>");
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
    }

    fn uids_of(out: &Value) -> Vec<u64> {
        let mut uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        uids.sort();
        uids
    }

    #[tokio::test]
    async fn a_view_that_names_its_senders_shows_nothing_else() {
        let s = st();
        bills_index(&s);
        let all = evaluate(&s, json!({})).await;
        assert_eq!(uids_of(&all), vec![1, 2, 3, 4], "no sender rule finds the mail sent to a tenant too");
        let only = evaluate(&s, json!({ "senders": ["servico.lt"] })).await;
        assert_eq!(uids_of(&only), vec![1, 2]);
        let none = evaluate(&s, json!({ "senders": ["ervico.lt"] })).await;
        assert_eq!(uids_of(&none), Vec::<u64>::new(), "a piece of a domain names nobody");
    }

    #[tokio::test]
    async fn a_blocked_sender_and_a_blocked_message_leave_the_view() {
        let s = st();
        bills_index(&s);
        let blocked = evaluate(&s, json!({ "excludeSenders": ["shop.test", "me@x.test"] })).await;
        assert_eq!(uids_of(&blocked), vec![1, 2]);
        let one = evaluate(&s, json!({ "senders": ["servico.lt"], "excludeMessages": ["bill2@servico.lt"] })).await;
        assert_eq!(uids_of(&one), vec![1], "one bill is kept out, its sender stays");
    }

    #[tokio::test]
    async fn mail_to_a_blocked_receiver_leaves_the_view() {
        let s = st();
        bills_index(&s);
        lock(&s.search_index.db)
            .as_ref()
            .unwrap()
            .execute("UPDATE messages SET to_lc = 'tenant <tenant@x.test>' WHERE uid = 3", [])
            .unwrap();
        let out = evaluate(&s, json!({ "excludeRecipients": ["tenant@x.test"] })).await;
        assert_eq!(uids_of(&out), vec![1, 2, 4]);
        assert_eq!(out["total"], 3, "the count leaves it out too");
    }

    #[tokio::test]
    async fn a_views_senders_are_who_would_fill_it_most_first_and_mine_are_marked() {
        let s = st();
        bills_index(&s);
        let out = call(&s, "views.senders", json!({ "def": {}, "accounts": accounts() })).await;
        assert_eq!(out["available"], true);
        let senders = out["senders"].as_array().unwrap();
        assert_eq!(senders[0], json!({ "address": "bills@servico.lt", "name": "Servico, UAB", "count": 2, "own": false }));
        let mine = senders.iter().find(|s| s["address"] == "me@x.test").unwrap();
        assert_eq!(mine["own"], true, "the account's own address is flagged");
        // The sender rules themselves are what is being chosen: they do not
        // hide the senders they would block.
        let ruled = call(&s, "views.senders", json!({ "def": { "senders": ["servico.lt"] }, "accounts": accounts() })).await;
        assert_eq!(ruled["senders"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn the_senders_say_unavailable_while_the_index_is_closed() {
        let s = st();
        let out = call(&s, "views.senders", json!({ "def": {}, "accounts": accounts() })).await;
        assert_eq!(out["available"], false);
    }

    #[tokio::test]
    async fn the_starters_are_there_the_first_time_the_app_asks() {
        let s = st();
        let listed = call(&s, "views.list", json!({})).await;
        let builtins: Vec<&str> = listed.as_array().unwrap().iter().filter_map(|v| v["builtin"].as_str()).collect();
        assert_eq!(builtins, vec!["needs-reply", "starred", "attachments"]);
    }

    /// Registration guard: the routes are reached through
    /// `server::handle_request`, and a module that is never wired in answers
    /// "Unknown method" to an app that looks entirely healthy otherwise.
    #[tokio::test]
    async fn the_routes_are_reachable_through_the_servers_dispatch() {
        let s = st();
        let resp = crate::test_support::handle_request_for_test(&s, "views.list", json!({})).await;
        assert!(resp.result.is_some(), "views.list is not routed: {:?}", resp.error);
    }

    #[tokio::test]
    async fn a_view_round_trips_and_can_be_deleted() {
        let s = st();
        let saved = call(&s, "views.save", json!({ "view": {
            "id": "v1", "name": "Receipts", "icon": "tag", "position": 0, "builtin": null,
            "def": { "query": "invoice", "hasAttachments": true }
        }})).await;
        assert_eq!(saved["name"], "Receipts");
        assert!(call(&s, "views.list", json!({})).await.as_array().unwrap().iter().any(|v| v["id"] == "v1"));
        call(&s, "views.delete", json!({ "id": "v1" })).await;
        assert!(!call(&s, "views.list", json!({})).await.as_array().unwrap().iter().any(|v| v["id"] == "v1"));
    }

    #[tokio::test]
    async fn reorder_route_persists_the_sidebar_order() {
        let s = st();
        let listed = call(&s, "views.list", json!({})).await;
        let mut ids: Vec<String> = listed.as_array().unwrap().iter()
            .map(|view| view["id"].as_str().unwrap().to_string()).collect();
        ids.reverse();
        call(&s, "views.reorder", json!({ "ids": ids })).await;
        let after = call(&s, "views.list", json!({})).await;
        let order: Vec<&str> = after.as_array().unwrap().iter().map(|view| view["id"].as_str().unwrap()).collect();
        assert_eq!(order, ids.iter().map(String::as_str).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn starred_returns_only_the_flagged_message() {
        let s = st();
        index(&s);
        let out = evaluate(&s, json!({ "starred": true })).await;
        assert_eq!(out["available"], true);
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![1]);
    }

    #[tokio::test]
    async fn a_row_carries_the_account_and_mailbox_the_list_needs() {
        let s = st();
        index(&s);
        let out = evaluate(&s, json!({ "starred": true })).await;
        let row = &out["rows"][0];
        assert_eq!(row["_accountId"], "a");
        assert_eq!(row["_mailbox"], "INBOX");
        let flags: Vec<&str> = row["flags"].as_array().unwrap().iter().filter_map(|f| f.as_str()).collect();
        assert!(flags.contains(&"\\Flagged"), "{flags:?}");
    }

    #[tokio::test]
    async fn unread_is_the_messages_with_no_seen_flag() {
        let s = st();
        index(&s);
        let out = evaluate(&s, json!({ "unread": true })).await;
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![3]);
    }

    /// The identities come from `app.db`, the rows from the index. Neither
    /// store knows about the other; the handler is what puts them together.
    #[tokio::test]
    async fn a_view_filtered_by_tag_returns_only_the_tagged_messages() {
        let s = st();
        index(&s);
        let tag = crate::handlers::tags::route(&s, "tags.ensure", &json!({"name": "Receipts"}), json!(1))
            .await
            .expect("routed")
            .result
            .expect("ensure");
        let tag_id = tag["id"].as_str().unwrap().to_string();
        crate::handlers::tags::route(
            &s,
            "tags.assign",
            &json!({"tagId": tag_id, "items": [{"accountId": "a", "mailbox": "INBOX", "uid": 2, "messageId": "<two@x.test>"}]}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("assign");

        let carried = crate::handlers::tags::route(
            &s,
            "tags.for_messages",
            &json!({"items": [{"accountId": "a", "mailbox": "INBOX", "uid": 2, "messageId": "<two@x.test>"}]}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("for_messages");
        assert_eq!(carried["tags"], json!([[tag_id]]), "the assignment landed");

        let out = evaluate(&s, json!({ "tags": [tag_id] })).await;
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![2]);
    }

    /// Custom fields narrow a view the same way tags do: the identities come
    /// from `app.db`, the rows from the index.
    #[tokio::test]
    async fn a_view_filtered_by_a_custom_field_returns_only_the_messages_holding_that_value() {
        let s = st();
        index(&s);
        crate::handlers::fields::route(
            &s,
            "fields.save",
            &json!({"field": {"id": "f1", "scope": "a", "name": "Priority", "kind": "select",
                              "options": [{"id": "hi", "label": "High"}]}}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("save");
        crate::handlers::fields::route(
            &s,
            "fields.set",
            &json!({"item": {"accountId": "a", "mailbox": "INBOX", "uid": 3, "messageId": "<three@x.test>"},
                    "fieldId": "f1", "value": "hi"}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("set");

        let out = evaluate(&s, json!({ "fields": [{"fieldId": "f1", "op": "is", "value": "hi"}] })).await;
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![3]);
    }

    /// Two filters are an AND, not a pile: a message has to satisfy both.
    #[tokio::test]
    async fn a_tag_and_a_field_together_narrow_to_what_carries_both() {
        let s = st();
        index(&s);
        let tag = crate::handlers::tags::route(&s, "tags.ensure", &json!({"name": "Clients"}), json!(1))
            .await
            .expect("routed")
            .result
            .expect("ensure")["id"]
            .as_str()
            .unwrap()
            .to_string();
        crate::handlers::tags::route(
            &s,
            "tags.assign",
            &json!({"tagId": tag, "items": [
                {"accountId": "a", "mailbox": "INBOX", "uid": 2, "messageId": "<two@x.test>"},
                {"accountId": "a", "mailbox": "INBOX", "uid": 3, "messageId": "<three@x.test>"}
            ]}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("assign");
        crate::handlers::fields::route(
            &s,
            "fields.save",
            &json!({"field": {"id": "f1", "scope": "a", "name": "Priority", "kind": "text"}}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("save");
        crate::handlers::fields::route(
            &s,
            "fields.set",
            &json!({"item": {"accountId": "a", "mailbox": "INBOX", "uid": 3, "messageId": "<three@x.test>"},
                    "fieldId": "f1", "value": "urgent"}),
            json!(1),
        )
        .await
        .expect("routed")
        .result
        .expect("set");

        let out = evaluate(&s, json!({
            "tags": [tag],
            "fields": [{"fieldId": "f1", "op": "is", "value": "urgent"}]
        }))
        .await;
        let uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        assert_eq!(uids, vec![3]);
    }

    #[tokio::test]
    async fn a_view_filtered_by_a_tag_nobody_used_returns_nothing_not_everything() {
        let s = st();
        index(&s);
        let out = evaluate(&s, json!({ "tags": ["no-such-tag"] })).await;
        assert_eq!(out["available"], true);
        assert_eq!(out["rows"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn counts_answer_per_view_without_the_rows() {
        let s = st();
        index(&s);
        call(&s, "views.list", json!({})).await;
        let counts = call(&s, "views.counts", json!({ "accounts": accounts() })).await;
        let starred_id = call(&s, "views.list", json!({})).await.as_array().unwrap().iter()
            .find(|v| v["builtin"] == "starred").unwrap()["id"].as_str().unwrap().to_string();
        assert_eq!(counts[starred_id], 1);
    }

    /// Asked for unread, each view answers its total and the unread part of
    /// it, by the header cache's read state where it has one.
    #[tokio::test]
    async fn counts_with_unread_answer_total_and_unread_per_view() {
        let s = st();
        index(&s);
        call(&s, "views.save", json!({ "view": {
            "id": "all", "name": "All", "icon": "tag", "position": 9, "builtin": null, "def": {}
        } })).await;
        let counts = call(&s, "views.counts", json!({ "accounts": accounts(), "unread": true })).await;
        assert_eq!(counts["all"], json!({ "total": 3, "unread": 1 }), "{counts}");
        let starred_id = call(&s, "views.list", json!({})).await.as_array().unwrap().iter()
            .find(|v| v["builtin"] == "starred").unwrap()["id"].as_str().unwrap().to_string();
        assert_eq!(counts[&starred_id], json!({ "total": 1, "unread": 0 }), "{counts}");

        // The server read uid 3: the cache says so, the file name does not.
        crate::custody::with_conn(&s, |conn| {
            let header = |uid: u32, flags: Value| json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(conn, "a", "INBOX", &json!({ "emails": [header(3, json!(["\\Seen"]))] }).to_string())
        })
        .unwrap();
        let counts = call(&s, "views.counts", json!({ "accounts": accounts(), "unread": true })).await;
        assert_eq!(counts["all"], json!({ "total": 3, "unread": 0 }), "{counts}");

        // Not asked for unread: the plain totals, as before.
        let plain = call(&s, "views.counts", json!({ "accounts": accounts() })).await;
        assert_eq!(plain["all"], 3, "{plain}");
    }

    /// The Unread filter over an open view is the view's own query narrowed to
    /// unread, so what it lists is what the badge counted: every folder, a
    /// message kept out of the view left out of both, and one flag change
    /// moving both.
    #[tokio::test]
    async fn the_unread_filter_lists_what_the_badge_counts() {
        let s = st();
        let accounts = index_two_accounts(&s);
        // Every file is read; the server says these are not.
        let unread = |account: &str, mailbox: &str, uids: &[u32]| {
            let emails: Vec<Value> = uids.iter().map(|uid| json!({ "uid": uid, "flags": [], "date": "Mon, 07 Sep 2026 10:00:00 +0000" })).collect();
            crate::custody::with_conn(&s, |conn| {
                mailvault_core::custody::cache::save_headers(conn, account, mailbox, &json!({ "emails": emails }).to_string())
            })
            .unwrap();
        };
        let all = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts })).await;
        let mut rows = all["rows"].as_array().unwrap().clone();
        // One date for all of them: uid 5 is not the one left read.
        rows.sort_by_key(|row| row["uid"] == 5);
        let place = |row: &Value| (row["_accountId"].as_str().unwrap().to_string(), row["_mailbox"].as_str().unwrap().to_string(), row["uid"].as_u64().unwrap() as u32);
        // All unread but the first; uid 5 is also kept out of the view.
        for row in &rows[1..] {
            let (account, mailbox, uid) = place(row);
            unread(&account, &mailbox, &[uid]);
        }
        let folders: std::collections::HashSet<_> = rows[1..].iter().map(|row| place(row).1).collect();
        assert!(folders.len() >= 2, "{folders:?}");
        call(&s, "views.save", json!({ "view": { "id": "all", "name": "All", "icon": "tag", "position": 9, "builtin": null, "def": { "excludeMessages": ["5@x.test"] } } })).await;

        let badge = || async { call(&s, "views.counts", json!({ "accounts": accounts, "unread": true })).await["all"]["unread"].clone() };
        let filtered = || async { call(&s, "views.evaluate", json!({ "viewId": "all", "accounts": accounts, "onlyUnread": true })).await };
        let agree = |badge: Value, out: Value, n: usize| {
            assert_eq!(badge, json!(n), "{out}");
            assert_eq!(out["total"], json!(n), "{out}");
            assert_eq!(out["rows"].as_array().unwrap().len(), n, "{out}");
        };
        let n = rows.len() - 2;
        agree(badge().await, filtered().await, n);

        // Read on the server: both drop it.
        let (account, mailbox, uid) = place(rows[1..].iter().find(|row| row["uid"] != 5).unwrap());
        crate::custody::with_conn(&s, |conn| {
            let header = json!({ "uid": uid, "flags": ["\\Seen"], "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(conn, &account, &mailbox, &json!({ "emails": [header] }).to_string())
        })
        .unwrap();
        agree(badge().await, filtered().await, n - 1);

        // Deleted in the app, its vault copy still indexed: neither counts it.
        let gone = filtered().await["rows"][0].clone();
        let (account, mailbox, uid) = place(&gone);
        let mut without = accounts.clone();
        for a in without.as_array_mut().unwrap().iter_mut().filter(|a| a["accountId"] == account.as_str()) {
            a["gone"] = json!({ mailbox.clone(): [uid] });
        }
        let counts = call(&s, "views.counts", json!({ "accounts": without, "unread": true })).await;
        let out = call(&s, "views.evaluate", json!({ "viewId": "all", "accounts": without, "onlyUnread": true })).await;
        agree(counts["all"]["unread"].clone(), out.clone(), n - 2);
        assert!(!out["rows"].as_array().unwrap().iter().any(|row| place(row) == place(&gone)), "{out}");

        // A view of read mail holds none that is unread.
        let read = call(&s, "views.evaluate", json!({ "def": { "unread": false }, "accounts": accounts, "onlyUnread": true })).await;
        assert_eq!((read["available"].clone(), read["total"].clone()), (json!(true), json!(0)), "{read}");
        let read = call(&s, "views.evaluate", json!({ "def": { "unread": false }, "accounts": accounts, "onlyUnread": true, "folder": { "a": "INBOX", "b": "INBOX" } })).await;
        assert_eq!(read["total"], json!(0), "{read}");
    }

    /// One message in two folders is one row of the list, so it is one in the
    /// badge, the total, the members and the Unread filter too: the copy the
    /// vault holds, the Inbox's of two. That copy says whether it is read. A
    /// folder counts its own copy, and messages with no Message-ID are each one.
    #[tokio::test]
    async fn a_message_in_two_folders_counts_once() {
        let s = st();
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let put = |uid: u32, folder: &str, flags: &str, id: &str| {
            seed(&conn, uid, &format!("{uid}{p}{flags}.eml"), &format!("Message {uid}"), false, id);
            conn.execute("UPDATE messages SET vault_dir = ?1, date_utc = date_utc + uid WHERE uid = ?2 AND vault_dir = 'INBOX'", rusqlite::params![folder, uid]).unwrap();
        };
        // The Inbox copy read, the newer Projects copy not; and the reverse.
        put(20, "Projects", "", "<one@x.test>");
        put(21, "Projects", "S", "<two@x.test>");
        put(22, "Projects", "", "");
        put(23, "Projects", "", "");
        put(1, "INBOX", "S", "<one@x.test>");
        put(2, "INBOX", "", "<two@x.test>");
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        let accounts = json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Projects"] }]);
        call(&s, "views.save", json!({ "view": { "id": "all", "name": "All", "icon": "tag", "position": 9, "builtin": null, "def": {} } })).await;
        let uids = |rows: &Value| {
            let mut uids: Vec<u64> = rows.as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
            uids.sort();
            uids
        };
        let ask = |more: Value| {
            let (s, mut params) = (s.clone(), json!({ "viewId": "all", "accounts": accounts }));
            params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            async move { call(&s, "views.evaluate", params).await }
        };

        let list = ask(json!({})).await;
        assert_eq!((uids(&list["rows"]), list["total"].clone()), (vec![1, 2, 22, 23], json!(4)), "{list}");
        let unread = ask(json!({ "onlyUnread": true })).await;
        assert_eq!((uids(&unread["rows"]), unread["total"].clone()), (vec![2, 22, 23], json!(3)), "{unread}");
        let counts = call(&s, "views.counts", json!({ "accounts": accounts, "unread": true })).await;
        assert_eq!(counts["all"], json!({ "total": 4, "unread": 3 }));
        assert_eq!(call(&s, "views.counts", json!({ "accounts": accounts })).await["all"], 4);
        let members = ask(json!({ "members": true })).await;
        assert_eq!(uids(&members["members"]), vec![1, 2, 22, 23], "{members}");

        let folder = ask(json!({ "folder": { "a": "Projects" } })).await;
        assert_eq!(uids(&folder["rows"]), vec![20, 21, 22, 23], "{folder}");
        let folders = call(&s, "views.folders", json!({ "viewId": "all", "accounts": accounts, "unread": true })).await;
        let counted: Vec<(u64, u64)> = folders["folders"].as_array().unwrap().iter().map(|f| (f["count"].as_u64().unwrap(), f["unread"].as_u64().unwrap())).collect();
        assert_eq!(counted, vec![(2, 1), (4, 3)], "{folders}");
    }

    /// A Gmail message sits in every label folder it has. A view lists it once,
    /// by a copy outside Trash, and `views.copies` names the others, so a
    /// delete everywhere takes them all. Another message that only claims the
    /// same Message-ID is no copy, and a folder no server has is left out.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn the_copies_of_a_message_are_named_in_every_folder() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        // No server answers: the vault's own files are the proof.
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new());
        let config = twins_at(&s, &server, "imap.x.test", &[]);
        let conn = lock(&s.search_index.db).take().unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let raw = |body: &str| format!("Message-ID: <one@x.test>\r\nReceived: {}\r\n\r\n{body}", uuid::Uuid::new_v4());
        let put = |uid: u32, folder: &str, subject: &str, date: &str, id: &str| {
            seed(&conn, uid, &format!("{uid}{p}S.eml"), subject, false, id);
            conn.execute(
                "UPDATE messages SET vault_dir = ?1, row_json = json_set(row_json, '$.date', ?3) WHERE uid = ?2 AND vault_dir = 'INBOX'",
                rusqlite::params![mailvault_core::vault_dir::vault_dir_name(folder), uid, date],
            )
            .unwrap();
        };
        let file = |uid: u32, folder: &str, body: &str| {
            let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", folder);
            std::fs::create_dir_all(&cur).unwrap();
            std::fs::write(cur.join(format!("{uid}{p}S.eml")), raw(body)).unwrap();
            mailvault_core::maildir::write_generation(cur.parent().unwrap(), 1).unwrap();
            synced(&s, &config, folder, 1);
        };
        let day = "Mon, 07 Sep 2026 10:00:00 +0000";
        put(4, "[Gmail]/Trash", "One", day, "<one@x.test>");
        put(5, "[Gmail]/All Mail", "One", day, "<one@x.test>");
        put(6, "[Gmail]/Important", "One", day, "<one@x.test>");
        put(7, "Forged", "Something else", day, "<one@x.test>");
        put(8, "Tampered", "One", day, "<one@x.test>");
        put(9, "Old import", "One", day, "<one@x.test>");
        put(10, "[Gmail]/All Mail", "Two", day, "<two@x.test>");
        put(1, "INBOX", "One", day, "<one@x.test>");
        file(1, "INBOX", "hello");
        file(4, "[Gmail]/Trash", "hello");
        file(5, "[Gmail]/All Mail", "hello");
        file(8, "Tampered", "not hello");
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        let accounts = json!([{ "accountId": "a", "address": "me@x.test",
            "knownMailboxes": ["INBOX", "[Gmail]/Trash", "[Gmail]/All Mail", "[Gmail]/Important", "Forged", "Tampered"],
            "specialUse": { "\\Trash": "[Gmail]/Trash" } }]);
        let out = call(&s, "views.copies", json!({ "accounts": accounts, "messages": [
            { "accountId": "a", "mailbox": "INBOX", "uid": 1, "messageId": "one@x.test" }, { "accountId": "a", "mailbox": "[Gmail]/All Mail", "uid": 10, "messageId": "<two@x.test>" }
        ] })).await;
        let mut found: Vec<(String, u64)> = out["copies"].as_array().unwrap().iter().map(|c| (c["mailbox"].as_str().unwrap().into(), c["uid"].as_u64().unwrap())).collect();
        found.sort();
        assert_eq!(found, vec![("[Gmail]/All Mail".into(), 5), ("[Gmail]/Trash".into(), 4)], "no body of uid 6 to compare: {out}");
        assert_eq!(out["unproved"], 1, "uid 6 is told as kept; uid 8 has another body: it is no copy: {out}");
        assert!(out["copies"].as_array().unwrap().iter().all(|c| c["copyOf"] == json!({ "mailbox": "INBOX", "uid": 1 })), "{out}");
        // The uid names another message than the one the caller read, or the
        // caller read none: nothing is a copy of it.
        for read in [json!("<two@x.test>"), Value::Null] {
            let out = call(&s, "views.copies", json!({ "accounts": accounts, "messages": [{ "accountId": "a", "mailbox": "INBOX", "uid": 1, "messageId": read }] })).await;
            assert_eq!(out["copies"], json!([]), "{read}");
        }
        assert!(out["copies"].as_array().unwrap().iter().all(|c| c["nativeIdentity"]["uidValidity"] == 1 && c["messageId"] == "<one@x.test>"), "{out}");
        // A copy that is in the call already is not named again.
        let both = call(&s, "views.copies", json!({ "accounts": accounts, "messages": [
            { "accountId": "a", "mailbox": "INBOX", "uid": 1, "messageId": "<one@x.test>" }, { "accountId": "a", "mailbox": "[Gmail]/Trash", "uid": 4, "messageId": "<one@x.test>" }
        ] })).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(both["copies"].as_array().unwrap().len(), 1, "{both}");

        // Listed by the Inbox's copy; with that gone, by one that is not in Trash.
        let list = |accounts: Value| { let s = s.clone(); async move { call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts })).await } };
        let mut without = accounts.clone();
        without[0]["gone"] = json!({ "INBOX": [1] });
        let one = |out: Value| {
            assert_eq!(out["total"], 2, "{out}");
            let rows = out["rows"].as_array().unwrap().clone();
            assert_eq!(rows.len(), 2, "{out}");
            rows.into_iter().find(|r| r["messageId"] == "<one@x.test>").unwrap()["_mailbox"].clone()
        };
        assert_eq!(one(list(accounts.clone()).await), "INBOX");
        assert_ne!(one(list(without).await), "[Gmail]/Trash");
    }

    /// Gmail takes a deleted message out of every label at once, while the
    /// index holds its other copies until their folders sync: no copy steps in
    /// for it, also once its own row has left the index. On another server a
    /// copy in another folder is a message of its own.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn no_label_copy_steps_in_for_a_deleted_gmail_message() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        for (host, listed) in [("imap.gmail.com", 0), ("imap.x.test", 1)] {
            let s = st();
            let server = mock_imap::MockImap::start(mock_imap::Scenario::gmail().gmail_message(mock_imap::state::GmailMsg::new(one("hello")).labels(&["\\Inbox"])));
            twins_at(&s, &server, host, &[("INBOX", 1), ("[Gmail]/All Mail", 1)]);
            let count = || async {
                let out = call(&s, "views.evaluate", json!({ "def": {}, "folder": { "a": "[Gmail]/All Mail" },
                    "accounts": [{ "accountId": "a", "address": "me@x.test", "gone": { "INBOX": [1] }, "knownMailboxes": ["INBOX", "[Gmail]/All Mail"] }] })).await;
                assert_eq!(out["total"], out["rows"].as_array().unwrap().len(), "{out}");
                out["total"].as_u64().unwrap()
            };
            let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while count().await != listed && std::time::Instant::now() < until {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            assert_eq!(count().await, listed, "{host}");
            lock(&s.search_index.db).as_ref().unwrap().execute("DELETE FROM messages WHERE vault_dir = 'INBOX'", []).unwrap();
            assert_eq!(count().await, listed, "{host}, its own row gone from the index");
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        }
    }

    /// A sender can write another message's Message-ID, sender, subject and
    /// date. What the vault does not hold is asked of the server: Gmail's own
    /// message id there, the body elsewhere. A twin the server cannot vouch for
    /// is never named.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn a_copy_the_vault_does_not_hold_is_proved_by_the_server_or_left_out() {
        use mock_imap::state::GmailMsg;
        use mock_imap::{MockImap, Scenario};
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let raw = |body: &str| format!("Message-ID: <one@x.test>\r\nFrom: ann@x.test\r\nSubject: One\r\nDate: Mon, 07 Sep 2026 10:00:00 +0000\r\n\r\n{body}");
        for gmail in [true, false] {
            let s = st();
            let server = MockImap::start(if gmail {
                Scenario::gmail().gmail_message(GmailMsg::new(raw("hello")).labels(&["\\Inbox", "Work"])).gmail_message(GmailMsg::new(raw("the real one")).labels(&["Bank"]))
            } else {
                let holding = |name: &str, body: &str| {
                    let mut mailbox = mock_imap::state::Mailbox::new(name);
                    mailbox.add(mock_imap::Message::new(1, raw(body)));
                    mailbox
                };
                Scenario::new().mailbox(holding("INBOX", "hello")).mailbox(holding("Work", "hello")).mailbox(holding("Bank", "the real one"))
            });
            std::fs::write(s.app_dir.join("accounts.json"), format!(r#"[{{"id":"a","email":"me@x.test","imapHost":"{}"}}]"#, if gmail { "imap.gmail.com" } else { "imap.x.test" })).unwrap();
            let path = s.app_dir.join("credentials.json");
            let account = json!({ "email": "me@x.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port() });
            std::fs::write(&path, json!({ "a": account.to_string() }).to_string()).unwrap();
            std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path); std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
            s.raw_messages.accounts.lock().unwrap().insert("a".into(), serde_json::from_value(account).unwrap());
            let conn = index_db::open(&s.data_dir).unwrap();
            for folder in ["Work", "Bank", "Gone", "INBOX"] {
                seed(&conn, 1, "1.eml", "One", false, "<one@x.test>");
                conn.execute(
                    "UPDATE messages SET vault_dir = ?1, row_json = json_set(row_json, '$.date', 'Mon, 07 Sep 2026 10:00:00 +0000') WHERE vault_dir = 'INBOX'",
                    [mailvault_core::vault_dir::vault_dir_name(folder)],
                )
                .unwrap();
            }
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
            let out = call(&s, "views.copies", json!({
                "accounts": [{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Work", "Bank", "Gone"] }],
                "messages": [{ "accountId": "a", "mailbox": "INBOX", "uid": 1, "messageId": "<one@x.test>" }]
            })).await;
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
            let found: Vec<&str> = out["copies"].as_array().unwrap().iter().map(|c| c["mailbox"].as_str().unwrap()).collect();
            assert_eq!(found, vec!["Work"], "gmail {gmail}: {out} {:?}", server.commands());
        }
    }

    const DAY: &str = "Mon, 07 Sep 2026 10:00:00 +0000";

    fn one(body: &str) -> String {
        format!("Message-ID: <one@x.test>\r\nFrom: ann@x.test\r\nSubject: One\r\nDate: {DAY}\r\n\r\n{body}")
    }

    /// Account `a` signs in at `server` and is hosted at `host`; the index
    /// lists `rows` (folder, uid) with one Message-ID, sender, subject and date.
    fn twins_at(s: &Arc<DaemonState>, server: &mock_imap::MockImap, host: &str, rows: &[(&str, u32)]) -> crate::imap::ImapConfig {
        std::fs::write(s.app_dir.join("accounts.json"), format!(r#"[{{"id":"a","email":"me@x.test","imapHost":"{host}"}}]"#)).unwrap();
        let account = json!({ "email": "me@x.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port() });
        let path = s.app_dir.join("credentials.json");
        std::fs::write(&path, json!({ "a": account.to_string() }).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let config: crate::imap::ImapConfig = serde_json::from_value(account).unwrap();
        let conn = index_db::open(&s.data_dir).unwrap();
        for (folder, uid) in rows {
            seed(&conn, *uid, &format!("{uid}.eml"), "One", false, "<one@x.test>");
            conn.execute(
                "UPDATE messages SET vault_dir = ?1, row_json = json_set(row_json, '$.date', ?3) WHERE uid = ?2 AND vault_dir = 'INBOX'",
                rusqlite::params![format!("held:{folder}"), uid, DAY],
            )
            .unwrap();
        }
        for (folder, _) in rows {
            conn.execute("UPDATE messages SET vault_dir = ?1 WHERE vault_dir = ?2", rusqlite::params![mailvault_core::vault_dir::vault_dir_name(folder), format!("held:{folder}")]).unwrap();
        }
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        config
    }

    /// The vault's copy of `raw`, its folder stamped with generation `stamp`.
    fn vault_copy(s: &Arc<DaemonState>, folder: &str, uid: u32, raw: &str, stamp: u32) {
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", folder);
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(mailvault_core::message_store::entry_name(uid, &["archived".into()])), raw).unwrap();
        mailvault_core::maildir::write_generation(cur.parent().unwrap(), stamp).unwrap();
    }

    /// The header cache read `folder` in generation `validity`.
    fn synced(s: &Arc<DaemonState>, config: &crate::imap::ImapConfig, folder: &str, validity: u32) {
        let identity = mailvault_core::imap::NativeHeaderIdentity::new(config, "a", folder, Some(validity));
        crate::custody::with_conn(s, |c| mailvault_core::custody::cache::save_headers(c, "a", folder, &json!({ "uidValidity": validity, "nativeIdentity": identity, "nativeExpectedIdentity": null, "emails": [] }).to_string())).unwrap();
    }

    fn holding(name: &str, uid: u32, raw: String) -> mock_imap::state::Mailbox {
        let mut mailbox = mock_imap::state::Mailbox::new(name);
        mailbox.add(mock_imap::Message::new(uid, raw));
        mailbox
    }

    async fn copies_of_one(s: &Arc<DaemonState>, folders: &[&str]) -> (Vec<String>, Value) {
        let out = call(s, "views.copies", json!({
            "accounts": [{ "accountId": "a", "address": "me@x.test", "knownMailboxes": folders }],
            "messages": [{ "accountId": "a", "mailbox": "INBOX", "uid": 1, "messageId": "<one@x.test>" }]
        })).await;
        let mut found: Vec<String> = out["copies"].as_array().unwrap().iter().map(|c| c["mailbox"].as_str().unwrap().to_owned()).collect();
        found.sort();
        (found, out)
    }

    /// SEC4. Anyone who got the mail can send it again byte for byte. Gmail
    /// gives the two different ids, and that settles it: equal bodies are not
    /// asked. A message Gmail gave no id for is no copy either.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn a_replica_with_another_gmail_id_is_no_copy() {
        use mock_imap::state::GmailMsg;
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::gmail()
                .gmail_message(GmailMsg::new(one("hello")).labels(&["\\Inbox", "Work"]))
                .gmail_message(GmailMsg::new(one("hello")).labels(&["Bank"])),
        );
        let config = twins_at(&s, &server, "imap.gmail.com", &[("INBOX", 1), ("Work", 1), ("Bank", 1), ("Gone", 1)]);
        for folder in ["INBOX", "Bank", "Gone"] {
            synced(&s, &config, folder, 1);
            vault_copy(&s, folder, 1, &one("hello"), 1);
        }
        let (found, out) = copies_of_one(&s, &["INBOX", "Work", "Bank", "Gone"]).await;
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!(found, vec!["Work"], "{out}");
        assert_eq!(out["unproved"], 1, "only the one Gmail names nowhere: {out}");
    }

    /// A copy the server no longer has is no copy that was kept: its header row,
    /// all that is left of it, goes. Not when the folder is another one by now
    /// (the uid says nothing then), and not one the vault holds.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn a_copy_the_server_no_longer_has_leaves_the_list() {
        use mock_imap::state::GmailMsg;
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        for (host, synced_in, in_vault, stays) in [
            ("imap.gmail.com", 1, false, false),
            ("imap.x.test", 1, false, false),
            ("imap.x.test", 2, false, true),
            ("imap.x.test", 1, true, true),
        ] {
            let s = st();
            let server = mock_imap::MockImap::start(if host == "imap.gmail.com" {
                mock_imap::Scenario::gmail().gmail_message(GmailMsg::new(one("another")).labels(&["\\Inbox", "Work"]))
            } else {
                mock_imap::Scenario::new().mailbox(holding("INBOX", 1, one("hello"))).mailbox(holding("Work", 1, one("another")))
            });
            let config = twins_at(&s, &server, host, &[("INBOX", 1), ("Work", 9)]);
            let identity = mailvault_core::imap::NativeHeaderIdentity::new(&config, "a", "Work", Some(synced_in));
            crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "a", "Work", &json!({ "uidValidity": synced_in,
                "nativeIdentity": identity, "nativeExpectedIdentity": null, "emails": [{ "uid": 9, "messageId": "<one@x.test>", "nativeIdentity": identity }] }).to_string())).unwrap();
            if in_vault {
                // Of a generation nothing proves.
                vault_copy(&s, "Work", 9, &one("hello"), 6);
            }
            let (found, out) = copies_of_one(&s, &["INBOX", "Work"]).await;
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
            assert!(found.is_empty(), "{out}");
            let case = format!("{host} {synced_in} {in_vault}: {out}");
            assert_eq!(out["unproved"], json!(u32::from(stays)), "{case}");
            assert_eq!(crate::search_index::rows_reply(&s.search_index, "a", "Work", &[9]).len(), usize::from(stays), "{case}");
            let held = crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::load_by_uids(c, "a", "Work", &[9])).unwrap();
            assert_eq!(held.len(), usize::from(stays), "{case}");
        }
    }

    /// Gmail cannot name a message that left a folder: archived elsewhere, its
    /// Inbox row and file are still here. The copy is the same message all the
    /// same when the two were received at one moment in one size, or are the
    /// same file byte for byte, its Received lines too (a mail sent on again has
    /// others). Deleting 50 such mails kept 42 copies.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn a_gmail_copy_of_a_message_that_left_its_folder_is_proved() {
        use mock_imap::state::GmailMsg;
        const RECEIVED: &str = "2026-01-01T12:00:00+00:00";
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let size = one("hello").len();
        let sent_on = format!("Received: elsewhere\r\n{}", one("hello"));
        // The Inbox row's moment and size, the Inbox's file and its stamp; what Work holds: copies, unproved.
        for (case, row, file, stamp, work, want, unproved) in [
            ("row alone", Some((RECEIVED, size)), None, None, one("hello"), vec!["Work"], 0),
            ("row of another size", Some((RECEIVED, size + 1)), None, None, one("hello"), vec![], 0),
            ("row of another moment", Some(("2026-01-01T12:00:01+00:00", size)), None, None, one("hello"), vec![], 0),
            ("file", None, Some(one("hello")), Some(1), one("hello"), vec!["Work"], 0),
            ("file with no stamp", None, Some(one("hello")), None, one("hello"), vec!["Work"], 0),
            ("file, another body", None, Some(one("hello")), Some(1), one("other"), vec![], 0),
            ("file, sent on again", None, Some(one("hello")), Some(1), sent_on, vec![], 1),
            ("nothing to go by", None, None, None, one("hello"), vec![], 1),
        ] {
            for original_left in [true, false] {
                let (left, live) = if original_left { ("INBOX", "Work") } else { ("Work", "INBOX") };
                let s = st();
                // The label exists, and its uid 1 is no longer in it.
                let server = mock_imap::MockImap::start(
                    mock_imap::Scenario::gmail()
                        .gmail_message(GmailMsg::new(one("unrelated")).labels(&[if original_left { "\\Inbox" } else { "Work" }]))
                        .gmail_message(GmailMsg::new(work.clone()).labels(&[if original_left { "Work" } else { "\\Inbox" }])),
                );
                server.mutate(|m| m.expunge(left, &[1]));
                let config = twins_at(&s, &server, "imap.gmail.com", &[("INBOX", 1), ("Work", 1)]);
                if let Some((at, size)) = row {
                    let identity = mailvault_core::imap::NativeHeaderIdentity::new(&config, "a", left, Some(1));
                    crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "a", left, &json!({ "uidValidity": 1, "nativeIdentity": identity, "nativeExpectedIdentity": null,
                        "emails": [{ "uid": 1, "messageId": "<one@x.test>", "internalDate": at, "size": size }] }).to_string())).unwrap();
                }
                if let Some(raw) = &file {
                    vault_copy(&s, left, 1, raw, 1);
                    if stamp.is_none() {
                        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", left);
                        std::fs::remove_file(cur.parent().unwrap().join(mailvault_core::maildir::GENERATION_FILE)).unwrap();
                    }
                }
                let (found, out) = copies_of_one(&s, &["INBOX", "Work"]).await;
                std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
                let case = format!("{case}, {left} left, {live} live: {out}");
                assert_eq!(found, want, "{case}");
                // A header row alone that the server no longer has goes (`drop_absent`).
                if original_left || file.is_some() {
                    assert_eq!(out["unproved"], unproved, "{case}");
                }
            }
        }
    }

    /// An Outlook copy the vault does not hold is read from the server to be
    /// compared, as an IMAP one is.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn an_outlook_copy_the_vault_does_not_hold_is_read_to_be_compared() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        for (body, want, unproved) in [("hello", vec!["Work"], 0), ("the real one", vec![], 0)] {
            let _graph = crate::handlers::graph::test_graph_mock_with(vec![(200, one(body))]);
            let s = st();
            let server = mock_imap::MockImap::start(mock_imap::Scenario::new());
            twins_at(&s, &server, "outlook.office365.com", &[("INBOX", 1), ("Work", 1)]);
            let account = json!({ "email": "me@x.test", "imapHost": "outlook.office365.com", "authType": "oauth2", "oauth2Transport": "graph", "oauth2AccessToken": "test-token" });
            std::fs::write(s.app_dir.join("credentials.json"), json!({ "a": account.to_string() }).to_string()).unwrap();
            vault_copy(&s, "INBOX", 1, &one("hello"), 1);
            let ledger = mailvault_core::graph_ledger::ledger_path(&mailvault_core::header_cache::sidecar_dir(&s.data_dir, "a", "Work"), false);
            std::fs::create_dir_all(ledger.parent().unwrap()).unwrap();
            std::fs::write(&ledger, json!({ "1": "graph-A" }).to_string()).unwrap();
            let (found, out) = copies_of_one(&s, &["INBOX", "Work"]).await;
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
            assert_eq!(found, want, "{out}");
            assert_eq!(out["unproved"], unproved, "{out}");
        }
    }

    /// SEC9. Two messages with nothing under their headers have equal bodies
    /// whatever they are: that proves no copy.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn two_empty_bodies_prove_no_copy() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        for body in ["", "\r\n \r\n"] {
            let s = st();
            let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(holding("INBOX", 1, one(body))).mailbox(holding("Work", 1, one(body))));
            twins_at(&s, &server, "imap.x.test", &[("INBOX", 1), ("Work", 1)]);
            let (found, out) = copies_of_one(&s, &["INBOX", "Work"]).await;
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
            assert_eq!(found, Vec::<String>::new(), "{body:?}: {out}");
        }
    }

    /// SEC8. The proof is of one generation: a vault file from another one is
    /// the body of another message, and the copy named says which generation it
    /// was proved in, so a delete in a later one is refused. A folder this app
    /// never synced has its generation from the server, with the proof.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn a_copy_is_proved_in_one_generation_and_named_with_it() {
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        for (stamp, server_body, want) in [(7, "hello", true), (6, "the real one", false), (6, "hello", true)] {
            let s = st();
            let server = mock_imap::MockImap::start(
                mock_imap::Scenario::new()
                    .mailbox(holding("INBOX", 1, one("hello")).with_uid_validity(5))
                    .mailbox(holding("Work", 1, one(server_body)).with_uid_validity(7))
                    .mailbox(holding("New", 1, one("hello")).with_uid_validity(9)),
            );
            let config = twins_at(&s, &server, "imap.x.test", &[("INBOX", 1), ("Work", 1), ("New", 1)]);
            synced(&s, &config, "INBOX", 5);
            synced(&s, &config, "Work", 7);
            vault_copy(&s, "Work", 1, &one("hello"), stamp);
            let (found, out) = copies_of_one(&s, &["INBOX", "Work", "New"]).await;
            std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
            assert_eq!(found, if want { vec!["New", "Work"] } else { vec!["New"] }, "{stamp} {server_body}: {out}");
            for copy in out["copies"].as_array().unwrap() {
                let validity = if copy["mailbox"] == "New" { 9 } else { 7 };
                assert_eq!(copy["nativeIdentity"], json!(mailvault_core::imap::NativeHeaderIdentity::new(&config, "a", copy["mailbox"].as_str().unwrap(), Some(validity))), "{out}");
            }
        }
    }

    /// SEC5. A deleted message's label copies leave the views, and only those:
    /// a message that merely has its headers stays listed, whatever its body
    /// says, because Gmail knows it by another id.
    #[tokio::test(flavor = "multi_thread")]
    #[allow(clippy::await_holding_lock)]
    async fn deleting_a_forged_twin_hides_no_other_message() {
        use mock_imap::state::GmailMsg;
        let _env = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let s = st();
        let server = mock_imap::MockImap::start(
            mock_imap::Scenario::gmail()
                .gmail_message(GmailMsg::new(one("forged")).labels(&["\\Inbox", "Work"]))
                .gmail_message(GmailMsg::new(one("the real one")).labels(&["Bank"])),
        );
        twins_at(&s, &server, "imap.gmail.com", &[("INBOX", 1), ("Work", 1), ("Bank", 1)]);
        let mut events = s.events.subscribe();
        let listed = |folder: &'static str| {
            let s = s.clone();
            async move {
                let out = call(&s, "views.evaluate", json!({ "def": {}, "folder": { "a": folder },
                    "accounts": [{ "accountId": "a", "address": "me@x.test", "gone": { "INBOX": [1] }, "knownMailboxes": ["INBOX", "Work", "Bank"] }] })).await;
                out["total"].as_u64().unwrap()
            }
        };
        assert_eq!(listed("Bank").await, 1, "the genuine message is never hidden");
        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while listed("Work").await != 0 && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
        assert_eq!((listed("Work").await, listed("Bank").await), (0, 1), "its own label copy goes, the other message stays");
        assert!(events.try_recv().is_ok_and(|line| line.contains("search-index-rows-changed")), "a list answered before the proof is told");
    }

    /// More mail than one page: the cursor walks a view over two requests to
    /// its end, each message once, newest first, as many as its badge says.
    #[tokio::test]
    async fn a_view_is_listed_page_by_page_to_its_end() {
        let s = st();
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        for uid in 1..=1234u32 {
            seed(&conn, uid, &format!("{uid}{p}S.eml"), "Bulk", false, &format!("<m{uid}@x.test>"));
            conn.execute("UPDATE messages SET date_utc = ?1, account_id = ?2 WHERE uid = ?1", rusqlite::params![uid, if uid % 3 == 0 { "b" } else { "a" }]).unwrap();
        }
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        // "Not from me" with two addresses: a request each.
        let accounts = json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX"] }, { "accountId": "b", "address": "you@x.test", "knownMailboxes": ["INBOX"] }]);
        let (mut uids, mut cursor, mut pages) = (Vec::new(), Value::Null, 0);
        loop {
            let mut params = json!({ "def": { "notFromMe": true }, "accounts": accounts });
            if !cursor.is_null() { params["cursor"] = cursor.clone(); }
            let page = call(&s, "views.evaluate", params).await;
            assert_eq!(page["total"], 1234);
            uids.extend(page["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()));
            pages += 1;
            cursor = page["cursor"].clone();
            if cursor.is_null() || pages > 5 { break; }
        }
        assert_eq!((pages, uids), (3, (1..=1234).rev().collect::<Vec<u64>>()));
    }

    /// The page after a row starts after that row, whatever left the view since:
    /// mail read under the Unread filter, or deleted. An offset skipped as many
    /// unread messages as had been read. A page that is exactly the last one
    /// points no further, and a cursor of another shape starts from the top.
    #[tokio::test]
    async fn the_next_page_skips_nothing_when_listed_mail_left_the_view() {
        let s = st();
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        for uid in 1..=30u32 {
            seed(&conn, uid, &format!("{uid}{p}.eml"), "Bulk", false, &format!("<m{uid}@x.test>"));
            // Three messages a second, so a page ends between equal dates.
            conn.execute("UPDATE messages SET date_utc = ?2 WHERE uid = ?1", rusqlite::params![uid, uid / 3]).unwrap();
        }
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        let accounts = json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX"] }]);
        let ask = |cursor: Value| {
            let mut params = json!({ "def": {}, "accounts": accounts, "onlyUnread": true, "limit": 10 });
            if !cursor.is_null() { params["cursor"] = cursor; }
            call(&s, "views.evaluate", params)
        };
        let uids = |page: &Value| page["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect::<Vec<_>>();
        let first = ask(Value::Null).await;
        assert_eq!(uids(&first), (21..=30).rev().collect::<Vec<u64>>());
        {
            let guard = lock(&s.search_index.db);
            let conn = guard.as_ref().unwrap();
            conn.execute("UPDATE messages SET flags = 'S', filename = uid || ?1 WHERE uid > 26", [format!("{p}S.eml")]).unwrap();
            conn.execute("DELETE FROM messages WHERE uid = 25", []).unwrap();
        }
        let second = ask(first["cursor"].clone()).await;
        assert_eq!(uids(&second), (11..=20).rev().collect::<Vec<u64>>());
        assert_eq!(second["total"], 25, "the whole view's, not what is left of it");
        let third = ask(second["cursor"].clone()).await;
        assert_eq!((uids(&third), &third["cursor"]), ((1..=10).rev().collect::<Vec<u64>>(), &Value::Null));
        assert_eq!(uids(&ask(json!([10])).await)[0], 26, "an offset kept by an older version");
    }

    /// A count of zero is a claim about the mail. While the index cannot
    /// answer, the honest reply is no counts at all.
    #[tokio::test]
    async fn counts_say_nothing_rather_than_zero_while_the_index_is_closed() {
        let s = st();
        call(&s, "views.list", json!({})).await;
        let counts = call(&s, "views.counts", json!({ "accounts": accounts() })).await;
        assert_eq!(counts, json!({}));
    }

    /// An index that cannot answer must say so. Returning an empty list would
    /// read as "nothing matches this view", which is a different statement.
    #[tokio::test]
    async fn a_closed_index_says_it_cannot_answer_rather_than_answering_nothing() {
        let s = st();
        let out = evaluate(&s, json!({ "starred": true })).await;
        assert_eq!(out["available"], false);
        assert_eq!(out["reason"], "unavailable");
        assert!(out["rows"].as_array().map_or(true, |rows| rows.is_empty()));
    }

    /// The view editor's sender typeahead reads the same index the view runs
    /// on: every sender it offers is one the view can find.
    #[tokio::test]
    async fn suggest_senders_offers_the_indexed_senders_with_their_counts() {
        let s = st();
        index(&s);
        let out = call(&s, "views.suggest_senders", json!({ "prefix": "An", "accounts": ["a"], "limit": 8 })).await;
        assert_eq!(out, json!([{ "address": "ann@x.test", "name": "", "count": 3 }]));
        let other = call(&s, "views.suggest_senders", json!({ "prefix": "an", "accounts": ["b"] })).await;
        assert_eq!(other, json!([]), "another account's senders are not offered");
    }

    /// A suggestion list is a convenience: while the index is closed there is
    /// nothing to offer, which is not a failure the editor should show.
    #[tokio::test]
    async fn suggest_senders_offers_nothing_while_the_index_is_closed() {
        let s = st();
        let out = call(&s, "views.suggest_senders", json!({ "prefix": "ann", "accounts": ["a"] })).await;
        assert_eq!(out, json!([]));
    }

    /// The view editor's query-field typeahead reads the same index the view
    /// runs on: every term it offers is one that index's subjects carry.
    #[tokio::test]
    async fn suggest_terms_offers_indexed_terms_with_counts() {
        let s = st();
        index(&s);
        let out = call(&s, "views.suggest_terms", json!({ "prefix": "sta", "accounts": ["a"] })).await;
        assert_eq!(out, json!([{ "term": "starred", "count": 1 }]));
        let other = call(&s, "views.suggest_terms", json!({ "prefix": "sta", "accounts": ["b"] })).await;
        assert_eq!(other, json!([]), "another account's terms are not offered");
    }

    /// Every saved view's members, unioned per account and mailbox, narrowed
    /// to what the header cache still lists, with the unread count taken from
    /// the cached (server) flags.
    #[tokio::test]
    async fn hidden_members_unions_every_view_and_keeps_only_cached_uids() {
        let s = st();
        index(&s); // uids 1 (starred, Seen), 2 (attachments, Seen), 3 (unread)
        crate::custody::with_conn(&s, |conn| {
            let h = |uid: u32, flags: Value| json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(
                conn, "a", "INBOX",
                &json!({ "emails": [h(1, json!(["\\Seen", "\\Flagged"])), h(2, json!(["\\Seen"])), h(3, json!([]))] }).to_string(),
            )
        })
        .unwrap();
        // Seed the starters first, then drop them, so only v1 and v2 count:
        // a first `ensure_starters` after the deletes would bring them back.
        call(&s, "views.list", json!({})).await;
        for id in ["builtin-needs-reply", "builtin-starred", "builtin-attachments"] {
            call(&s, "views.delete", json!({ "id": id })).await;
        }
        call(&s, "views.save", json!({ "view": { "id": "v1", "name": "S", "icon": "star", "position": 0, "builtin": null, "def": { "starred": true } } })).await;
        call(&s, "views.save", json!({ "view": { "id": "v2", "name": "U", "icon": "mail", "position": 1, "builtin": null, "def": { "unread": true } } })).await;
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(out["available"], true, "{out}");
        let mut uids: Vec<u64> =
            out["members"]["a"]["INBOX"]["uids"].as_array().unwrap().iter().map(|u| u.as_u64().unwrap()).collect();
        uids.sort();
        assert_eq!(uids, vec![1, 3], "uid 2 is in no view: {out}");
        assert_eq!(out["members"]["a"]["INBOX"]["unread"], 1, "{out}");

        // `viewIds` narrows the union to the views the person picked; an
        // empty pick hides nothing.
        let only_v1 = call(&s, "views.hidden_members", json!({ "accounts": accounts(), "viewIds": ["v1"] })).await;
        assert_eq!(only_v1["members"]["a"]["INBOX"]["uids"], json!([1]), "{only_v1}");
        let none = call(&s, "views.hidden_members", json!({ "accounts": accounts(), "viewIds": [] })).await;
        assert_eq!(none["available"], true, "{none}");
        assert_eq!(none["members"], json!({}), "{none}");
    }

    /// INBOX: uids 1 (starred, read), 2 (read), 3 (unread); Work: uid 4
    /// (starred, read); all cached. Views v1 (starred) and v2 (unread) only.
    async fn two_folders(s: &Arc<DaemonState>) -> Value {
        index(s); // INBOX: uids 1 (starred, Seen), 2 (Seen), 3 (unread)
        let conn_guard = lock(&s.search_index.db);
        let conn = conn_guard.as_ref().unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        // Work: uid 4, starred and read.
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc,
               from_addr_lc, from_name_lc, subject_lc, addrs_lc, has_attachments, body_state, row_json, flags)
             VALUES ('a','Work',4,?1,0,0,'<four@x.test>',1788825600,'ann@x.test','ann','work four','me@x.test',0,1,?2,?3)",
            rusqlite::params![
                format!("4{p}FS.eml"),
                json!({ "uid": 4, "subject": "Work four", "messageId": "<four@x.test>", "from": {"address": "ann@x.test"} }).to_string(),
                mailvault_core::message_store::flag_letters(&mailvault_core::message_store::flags_in_name(&format!("4{p}FS.eml"))),
            ],
        )
        .unwrap();
        drop(conn_guard);
        crate::custody::with_conn(s, |conn| {
            let h = |uid: u32, flags: Value| json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(
                conn, "a", "INBOX",
                &json!({ "emails": [h(1, json!(["\\Seen", "\\Flagged"])), h(2, json!(["\\Seen"])), h(3, json!([]))] }).to_string(),
            )?;
            mailvault_core::custody::cache::save_headers(
                conn, "a", "Work",
                &json!({ "emails": [h(4, json!(["\\Seen", "\\Flagged"]))] }).to_string(),
            )
        })
        .unwrap();
        call(s, "views.list", json!({})).await;
        for id in ["builtin-needs-reply", "builtin-starred", "builtin-attachments"] {
            call(s, "views.delete", json!({ "id": id })).await;
        }
        call(s, "views.save", json!({ "view": { "id": "v1", "name": "S", "icon": "star", "position": 0, "builtin": null, "def": { "starred": true } } })).await;
        call(s, "views.save", json!({ "view": { "id": "v2", "name": "U", "icon": "mail", "position": 1, "builtin": null, "def": { "unread": true } } })).await;
        json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Work"] }])
    }

    /// A folder can keep its own pick of views. `viewIdsByMailbox` names it per
    /// account and mailbox; a folder it does not name follows `viewIds`, and
    /// an empty pick there hides nothing in that folder alone.
    #[tokio::test]
    async fn hidden_members_follows_each_folders_own_pick() {
        let s = st();
        let accounts = two_folders(&s).await;
        let uids = |out: &Value, mailbox: &str| out["members"]["a"][mailbox]["uids"].clone();

        // INBOX follows the default (unread), Work picked starred for itself.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": ["v2"], "viewIdsByMailbox": { "a": { "Work": ["v1"] } } })).await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(uids(&out, "INBOX"), json!([3]), "{out}");
        assert_eq!(uids(&out, "Work"), json!([4]), "{out}");

        // An empty pick for INBOX hides nothing there, Work keeps the default.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": ["v1", "v2"], "viewIdsByMailbox": { "a": { "INBOX": [] } } })).await;
        assert!(out["members"]["a"].get("INBOX").is_none(), "{out}");
        assert_eq!(uids(&out, "Work"), json!([4]), "{out}");

        // A view only one folder picked still runs, for that folder alone.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": [], "viewIdsByMailbox": { "a": { "Work": ["v1"] } } })).await;
        assert!(out["members"]["a"].get("INBOX").is_none(), "{out}");
        assert_eq!(uids(&out, "Work"), json!([4]), "{out}");

        // Another account's folder pick does not leak into this one.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": ["v1"], "viewIdsByMailbox": { "b": { "INBOX": [] } } })).await;
        assert_eq!(uids(&out, "INBOX"), json!([1]), "{out}");
    }

    /// An account's own pick replaces the all-folders pick in every folder
    /// of that account; a folder's own pick still wins over it.
    #[tokio::test]
    async fn hidden_members_follows_an_accounts_own_pick_under_a_folders() {
        let s = st();
        let accounts = two_folders(&s).await;
        let uids = |out: &Value, mailbox: &str| out["members"]["a"][mailbox]["uids"].clone();

        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": ["v2"], "viewIdsByAccount": { "a": ["v1"] } })).await;
        assert_eq!(uids(&out, "INBOX"), json!([1]), "{out}");
        assert_eq!(uids(&out, "Work"), json!([4]), "{out}");

        // A view only the account picked still runs, under an empty default.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": [], "viewIdsByAccount": { "a": ["v1"] } })).await;
        assert_eq!(uids(&out, "INBOX"), json!([1]), "{out}");

        // The folder's own pick beats the account's.
        let out = call(&s, "views.hidden_members", json!({
            "accounts": accounts, "viewIds": [], "viewIdsByAccount": { "a": ["v1"] },
            "viewIdsByMailbox": { "a": { "Work": [], "INBOX": ["v2"] } },
        })).await;
        assert_eq!(uids(&out, "INBOX"), json!([3]), "{out}");
        assert!(out["members"]["a"].get("Work").is_none(), "{out}");

        // Another account's pick does not reach this one.
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts, "viewIds": ["v2"], "viewIdsByAccount": { "b": [] } })).await;
        assert_eq!(uids(&out, "INBOX"), json!([3]), "{out}");
    }

    /// The hide picker's numbers: every view's own members, per account and
    /// mailbox, narrowed to what the header cache lists. A view that holds
    /// nothing listed is left out.
    #[tokio::test]
    async fn picker_members_lists_each_views_mail_per_folder() {
        let s = st();
        let accounts = two_folders(&s).await;
        call(&s, "views.save", json!({ "view": { "id": "v3", "name": "None", "icon": "mail", "position": 2, "builtin": null, "def": { "query": "nothing-matches-this" } } })).await;
        let out = call(&s, "views.picker_members", json!({ "accounts": accounts })).await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(out["members"]["v1"], json!({ "a": { "INBOX": [1], "Work": [4] } }), "{out}");
        assert_eq!(out["members"]["v2"], json!({ "a": { "INBOX": [3] } }), "{out}");
        assert!(out["members"].get("v3").is_none(), "{out}");
    }

    /// A clicked notification asks which views hold its message, in sidebar order.
    #[tokio::test]
    async fn holding_names_the_views_of_one_message_in_sidebar_order() {
        let s = st();
        let accounts = two_folders(&s).await;
        let view = |id: &str, def: Value| json!({ "view": { "id": id, "name": id, "icon": "mail", "position": 9, "builtin": null, "def": def } });
        call(&s, "views.save", view("ann", json!({ "senders": ["ann@x.test"], "mailboxes": ["Work"] }))).await;
        call(&s, "views.save", view("else", json!({ "accounts": ["b"] }))).await;
        let holding = |mailbox: &str, uid: u32| json!({ "accounts": accounts, "accountId": "a", "mailbox": mailbox, "uid": uid });
        let out = call(&s, "views.holding", holding("Work", 4)).await;
        assert_eq!(out, json!({ "available": true, "viewIds": ["v1", "ann"], "messageId": "<four@x.test>" }));
        call(&s, "views.reorder", json!({ "ids": ["ann", "v2", "v1", "else"] })).await;
        assert_eq!(call(&s, "views.holding", holding("Work", 4)).await["viewIds"], json!(["ann", "v1"]));
        assert_eq!(call(&s, "views.holding", holding("INBOX", 3)).await["viewIds"], json!(["v2"]));
        assert_eq!(call(&s, "views.holding", holding("INBOX", 2)).await["viewIds"], json!([]), "in no view");
        // Uid 1 is INBOX's, not Work's: one uid never answers for another folder's.
        let gone = call(&s, "views.holding", holding("Work", 1)).await;
        assert_eq!((&gone["available"], &gone["reason"], &gone["viewIds"]), (&json!(false), &json!("notIndexed"), &json!([])), "{gone}");
    }

    #[tokio::test]
    async fn holding_is_unavailable_without_an_index() {
        let s = st();
        let out = call(&s, "views.holding", json!({ "accounts": accounts(), "accountId": "a", "mailbox": "INBOX", "uid": 1 })).await;
        assert_eq!(out["available"], false, "{out}");
        assert_eq!(out["reason"], "unavailable", "{out}");
    }

    /// The app sends an account's folders only once it has shown them (its
    /// folder cache holds eight). An account it sends none for still has its
    /// mail counted and hidden, by the daemon's own cached folder list.
    #[tokio::test]
    async fn picker_and_hide_name_folders_from_the_cached_list_when_the_app_sends_none() {
        let s = st();
        two_folders(&s).await;
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::cache::save_mailboxes(
                conn, "a",
                &json!({ "mailboxes": [{ "path": "INBOX", "specialUse": "\\Inbox" }, { "path": "Work" }] }).to_string(),
            )
        })
        .unwrap();
        let bare = json!([{ "accountId": "a", "address": "me@x.test" }]);
        let out = call(&s, "views.picker_members", json!({ "accounts": bare })).await;
        assert_eq!(out["members"]["v1"], json!({ "a": { "INBOX": [1], "Work": [4] } }), "{out}");
        let out = call(&s, "views.hidden_members", json!({ "accounts": bare, "viewIds": ["v1"] })).await;
        assert_eq!(out["members"]["a"]["INBOX"]["uids"], json!([1]), "{out}");
        assert_eq!(out["members"]["a"]["Work"]["uids"], json!([4]), "{out}");
    }

    /// Every index probe is a scan the next click waits behind: accounts a
    /// view filters alike share one, as `views.counts` does, instead of one
    /// per account (19 accounts made the picker take seconds).
    #[tokio::test]
    async fn picker_and_hide_probe_the_index_once_per_view_not_per_account() {
        let s = st();
        two_folders(&s).await;
        let many = json!([
            { "accountId": "a", "knownMailboxes": ["INBOX", "Work"] },
            { "accountId": "b", "knownMailboxes": ["INBOX"] },
            { "accountId": "c", "knownMailboxes": ["INBOX"] },
        ]);
        let probes = || s.search_index.search_scopes.lock().unwrap().len();
        let before = probes();
        let out = call(&s, "views.picker_members", json!({ "accounts": many })).await;
        assert_eq!(out["members"]["v1"], json!({ "a": { "INBOX": [1], "Work": [4] } }), "{out}");
        assert_eq!(probes() - before, 2, "two views, one probe each");
        let before = probes();
        let out = call(&s, "views.hidden_members", json!({ "accounts": many })).await;
        assert_eq!(out["members"]["a"]["INBOX"]["uids"], json!([1, 3]), "{out}");
        assert_eq!(probes() - before, 2, "two views, one probe each");
    }

    #[tokio::test]
    async fn picker_members_is_unavailable_without_an_index() {
        let s = st();
        let out = call(&s, "views.picker_members", json!({ "accounts": accounts() })).await;
        assert_eq!(out["available"], false, "{out}");
    }

    /// A message the header cache no longer lists is not on the list to hide.
    #[tokio::test]
    async fn hidden_members_drops_uids_the_header_cache_no_longer_holds() {
        let s = st();
        index(&s);
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::cache::save_headers(
                conn, "a", "INBOX",
                &json!({ "emails": [json!({ "uid": 2, "flags": ["\\Seen"], "date": "Mon, 07 Sep 2026 10:00:00 +0000" })] }).to_string(),
            )
        })
        .unwrap();
        call(&s, "views.save", json!({ "view": { "id": "all", "name": "All", "icon": "inbox", "position": 0, "builtin": null, "def": {} } })).await;
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(out["members"]["a"]["INBOX"]["uids"], json!([2]), "{out}");
        assert_eq!(out["members"]["a"]["INBOX"]["unread"], 0, "{out}");
    }

    /// A folder past one custody unit (900 uids) is read in several lock
    /// holds; every unit's uids and unread count add up.
    #[tokio::test]
    async fn hidden_members_accumulates_across_custody_units() {
        let s = st();
        let total = HIDDEN_MEMBERS_UNIT as u32 + 150;
        {
            let conn = index_db::open(&s.data_dir).unwrap();
            let p = mailvault_core::maildir::INFO_PREFIX;
            conn.execute_batch("BEGIN").unwrap();
            for uid in 1..=total {
                seed(&conn, uid, &format!("{uid}{p}S.eml"), "Bulk", false, &format!("<b{uid}@x.test>"));
            }
            conn.execute_batch("COMMIT").unwrap();
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
        }
        // Every uid cached, plus one the index does not hold; every tenth is
        // unread on the server.
        let emails: Vec<Value> = (1..=total + 1)
            .map(|uid| {
                let flags = if uid % 10 == 0 { json!([]) } else { json!(["\\Seen"]) };
                json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" })
            })
            .collect();
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::cache::save_headers(conn, "a", "INBOX", &json!({ "emails": emails }).to_string())
        })
        .unwrap();
        call(&s, "views.save", json!({ "view": { "id": "all", "name": "All", "icon": "inbox", "position": 0, "builtin": null, "def": {} } })).await;
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        let uids: Vec<u64> =
            out["members"]["a"]["INBOX"]["uids"].as_array().unwrap().iter().map(|u| u.as_u64().unwrap()).collect();
        assert_eq!(uids, (1..=u64::from(total)).collect::<Vec<_>>());
        assert_eq!(out["members"]["a"]["INBOX"]["unread"], u64::from(total / 10));
    }

    /// A folder only the vault holds is never hidden: the list it would be
    /// hidden from does not show it.
    /// The reported case: a view's mail that arrived after the index was built
    /// and is only on the server stayed in the inbox with the view picked.
    #[tokio::test]
    async fn hidden_members_holds_server_only_mail_that_arrived_later() {
        use std::sync::atomic::Ordering::SeqCst;
        let s = st();
        let maildir = s.data_dir.join("Maildir");
        std::fs::create_dir_all(maildir.join("a/INBOX/cur")).unwrap();
        *lock(&s.search_index.db) = Some(index_db::open(&s.data_dir).unwrap());
        let sweep = |only| {
            let config = mailvault_core::search_index::reconcile::IndexConfig { bodies: true, attachments: false, image_text: false };
            let generation = s.search_index.operation_generation.load(SeqCst);
            assert!(crate::search_index::sweep(&s.search_index, &maildir, config, only, generation).success);
        };
        sweep(None);
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::cache::save_headers(conn, "a", "INBOX", &json!({ "emails": [
                { "uid": 7, "messageId": "<7@x.test>", "subject": "Nauji skelbimai", "from": { "address": "info@aruodas.test" }, "flags": [], "date": "Wed, 02 Dec 2026 07:03:56 +0000" },
                { "uid": 8, "messageId": "<8@x.test>", "subject": "Other", "from": { "address": "ann@x.test" }, "flags": [], "date": "Wed, 02 Dec 2026 07:04:56 +0000" },
            ] }).to_string())
        })
        .unwrap();
        sweep(Some(vec![("a".to_string(), "INBOX".to_string())]));
        call(&s, "views.save", json!({ "view": { "id": "v1", "name": "Aruodas", "icon": "star", "position": 0, "builtin": null,
            "def": { "accounts": ["a"], "senders": ["info@aruodas.test", "aruodas.test"] } } })).await;

        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts(), "viewIds": ["v1"] })).await;
        assert_eq!(out["members"], json!({ "a": { "INBOX": { "uids": [7], "unread": 1 } } }), "{out}");
        let shown = call(&s, "views.evaluate", json!({ "viewId": "v1", "accounts": accounts() })).await;
        assert_eq!(shown["total"], 1, "what the inbox hides, the view shows: {shown}");
        assert_eq!(shown["rows"][0]["uid"], 7, "{shown}");
    }

    /// Mail deleted from the inbox and never downloaded is only a header in
    /// Bin: it must not come back in the view it was deleted from. The same
    /// for Spam. A downloaded message in Bin stays, and search still finds all.
    #[tokio::test]
    async fn a_view_leaves_out_server_only_mail_in_trash_and_spam() {
        use std::sync::atomic::Ordering::SeqCst;
        let s = st();
        let maildir = s.data_dir.join("Maildir");
        for dir in ["INBOX", "Bin", "Spam"] {
            std::fs::create_dir_all(maildir.join("a").join(dir).join("cur")).unwrap();
        }
        let p = mailvault_core::maildir::INFO_PREFIX;
        std::fs::write(maildir.join(format!("a/Bin/cur/4{p}S.eml")),
            "From: info@aruodas.test\r\nSubject: Downloaded\r\nMessage-ID: <4@x.test>\r\nDate: Wed, 02 Dec 2026 07:00:00 +0000\r\n\r\nbody\r\n").unwrap();
        *lock(&s.search_index.db) = Some(index_db::open(&s.data_dir).unwrap());
        crate::custody::with_conn(&s, |conn| {
            for (mailbox, uid) in [("INBOX", 1), ("Bin", 2), ("Spam", 3)] {
                mailvault_core::custody::cache::save_headers(conn, "a", mailbox, &json!({ "emails": [
                    { "uid": uid, "messageId": format!("<{uid}@x.test>"), "subject": "Nauji", "from": { "address": "info@aruodas.test" }, "flags": [], "date": "Wed, 02 Dec 2026 07:03:56 +0000" },
                ] }).to_string())?;
            }
            Ok(())
        })
        .unwrap();
        let config = mailvault_core::search_index::reconcile::IndexConfig { bodies: true, attachments: false, image_text: false };
        assert!(crate::search_index::sweep(&s.search_index, &maildir, config, None, s.search_index.operation_generation.load(SeqCst)).success);

        let accounts = json!([{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Bin", "Spam"],
            "specialUse": { "\\Trash": "Bin", "\\Junk": "Spam" } }]);
        let def = json!({ "senders": ["aruodas.test"] });
        let out = call(&s, "views.evaluate", json!({ "def": def, "accounts": accounts })).await;
        let mut uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        uids.sort_unstable();
        assert_eq!(uids, vec![1, 4], "{out}");
        let members = call(&s, "views.evaluate", json!({ "def": def, "accounts": accounts, "members": true })).await;
        assert_eq!(members["total"], 2, "select-all takes the same mail: {members}");
        let search = mailvault_core::search_index::query::SearchRequest { account_id: "a".into(), from_any: vec!["aruodas.test".into()], ..Default::default() };
        let found = mailvault_core::search_index::query::member_keys(lock(&s.search_index.db).as_ref().unwrap(), &search).unwrap();
        assert_eq!(found.len(), 4, "search still finds every one: {found:?}");
    }

    #[tokio::test]
    async fn hidden_members_skips_local_only_folders() {
        let s = st();
        index(&s);
        let out = call(&s, "views.hidden_members", json!({
            "accounts": [{ "accountId": "a", "address": "me@x.test", "knownMailboxes": ["Sent"] }]
        }))
        .await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(out["members"], json!({}), "{out}");
    }

    /// Unknown membership is not "nothing to hide": the app shows everything.
    #[tokio::test]
    async fn hidden_members_is_unavailable_without_an_index() {
        let s = st(); // no index()
        let out = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(out["available"], false);
        assert_eq!(out["members"], json!({}));
    }

    /// One indexed message with its words in the full-text tables, the way a
    /// sweep writes it: the `messages` row, then `msg_fts` under its id.
    fn seed_text(conn: &rusqlite::Connection, uid: u32, name: &str, address: &str, subject: &str, body: &str) {
        seed_text_in(conn, "a", uid, name, address, subject, body);
    }

    fn seed_text_in(conn: &rusqlite::Connection, account: &str, uid: u32, name: &str, address: &str, subject: &str, body: &str) {
        let p = mailvault_core::maildir::INFO_PREFIX;
        let row = json!({ "uid": uid, "subject": subject, "from": {"name": name, "address": address} });
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc,
               from_addr_lc, from_name_lc, subject_lc, addrs_lc, has_attachments, body_state, row_json, flags)
             VALUES (?8,'INBOX',?1,?2,0,0,?3,1788825600,?4,?5,?6,'me@x.test',0,1,?7,'S')",
            rusqlite::params![
                uid,
                format!("{uid}{p}S.eml"),
                format!("<{uid}@x.test>"),
                address.to_lowercase(),
                name.to_lowercase(),
                subject.to_lowercase(),
                row.to_string(),
                account,
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO msg_fts(rowid, subject, addrs, body, attach) VALUES (?1, ?2, '', ?3, '')",
            rusqlite::params![conn.last_insert_rowid(), subject, body],
        )
        .unwrap();
    }

    fn open_index(s: &Arc<DaemonState>, fill: impl FnOnce(&rusqlite::Connection)) {
        let conn = index_db::open(&s.data_dir).unwrap();
        fill(&conn);
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
    }

    /// Hovering a word: who sends it and what it is about, most first.
    #[tokio::test]
    async fn keyword_detail_groups_senders_by_address_and_subjects_without_reply_prefixes() {
        let s = st();
        open_index(&s, |conn| {
            seed_text(conn, 1, "Ann", "ann@x.test", "Fondue night", "bring fondue");
            seed_text(conn, 2, "Ann", "ANN@x.test", "Re: Fondue night", "more fondue");
            seed_text(conn, 3, "Bob", "bob@x.test", "Fondue recipe", "the fondue");
            seed_text(conn, 4, "Cat", "cat@x.test", "Other", "nothing here");
        });
        let out = call(&s, "views.keyword_detail", json!({ "term": "fondue", "accounts": ["a"] })).await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(out["total"], 3, "{out}");
        assert_eq!(
            out["senders"],
            json!([
                { "name": "Ann", "address": "ann@x.test", "count": 2 },
                { "name": "Bob", "address": "bob@x.test", "count": 1 },
            ])
        );
        assert_eq!(
            out["subjects"],
            json!([
                { "subject": "Fondue night", "sender": "Ann", "count": 2 },
                { "subject": "Fondue recipe", "sender": "Bob", "count": 1 },
            ])
        );
        // The `views.evaluate` account shape reads the same.
        let objects = call(&s, "views.keyword_detail", json!({ "term": "fondue", "accounts": accounts() })).await;
        assert_eq!(objects, out);
    }

    /// The accounts named are the accounts read; none named is every one.
    /// `total` is every match, not just the rows aggregated.
    #[tokio::test]
    async fn keyword_detail_reads_only_the_accounts_it_names() {
        let s = st();
        open_index(&s, |conn| {
            seed_text_in(conn, "a", 1, "Ann", "ann@x.test", "Fondue night", "fondue");
            seed_text_in(conn, "b", 1, "Bob", "bob@x.test", "Fondue recipe", "fondue");
            seed_text_in(conn, "b", 2, "Bob", "bob@x.test", "Fondue again", "fondue");
        });
        let only_a = call(&s, "views.keyword_detail", json!({ "term": "fondue", "accounts": ["a"] })).await;
        assert_eq!(only_a["total"], 1, "{only_a}");
        assert_eq!(only_a["senders"], json!([{ "name": "Ann", "address": "ann@x.test", "count": 1 }]));
        let every = call(&s, "views.keyword_detail", json!({ "term": "fondue" })).await;
        assert_eq!(every["total"], 3, "{every}");
        assert_eq!(every["senders"][0], json!({ "name": "Bob", "address": "bob@x.test", "count": 2 }));
        let empty = call(&s, "views.keyword_detail", json!({ "term": "fondue", "accounts": [] })).await;
        assert_eq!(empty, every);
    }

    #[tokio::test]
    async fn keyword_detail_is_unavailable_without_an_index() {
        let s = st();
        let out = call(&s, "views.keyword_detail", json!({ "term": "fondue", "accounts": ["a"] })).await;
        assert_eq!(out["available"], false);
        assert_eq!(out["senders"], json!([]));
        assert_eq!(out["subjects"], json!([]));
    }

    /// 61 indexed messages: uid 1 is the one opened, "meeting" is in half the
    /// mail, "budget" in exactly a fifth of the first 60, uid 61 is listed but
    /// its body not read yet.
    fn keyword_index(s: &Arc<DaemonState>) {
        open_index(s, |conn| {
            seed_text(conn, 1, "Ann", "ann@x.test", "Quokka fondue", "quokka fondue meeting budget");
            seed_text(conn, 2, "Ann", "ann@x.test", "", "fondue meeting");
            for uid in 3..=30 {
                seed_text(conn, uid, "Bob", "bob@x.test", "", "meeting agenda");
            }
            for uid in 31..=41 {
                seed_text(conn, uid, "Cat", "cat@x.test", "", "lunch budget");
            }
            for uid in 42..=60 {
                seed_text(conn, uid, "Cat", "cat@x.test", "", "lunch plans");
            }
            seed_text(conn, 61, "Dan", "dan@x.test", "", "");
            conn.execute("UPDATE messages SET body_state = 0 WHERE uid = 61", []).unwrap();
        });
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        for uid in [1, 61, 99] {
            std::fs::write(cur.join(format!("{uid}{p}S.eml")), keyword_eml("quokka fondue meeting budget")).unwrap();
        }
    }

    fn keyword_eml(first_line: &str) -> String {
        format!(
            "From: ann@x.test\r\nSubject: Quokka fondue\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\n{first_line}\r\nunseenword here\r\n> quotedword\r\n"
        )
    }

    fn terms_of(out: &Value) -> Vec<String> {
        out["keywords"].as_array().unwrap().iter().map(|k| k["term"].as_str().unwrap().to_owned()).collect()
    }

    /// The open message's distinctive words: its own rare words, never a word
    /// a fifth of the mailbox uses, never a quoted line, and (once the index
    /// holds the message's body) never a word the index has not seen.
    #[tokio::test]
    async fn keywords_rank_the_messages_rare_words_against_the_index() {
        let s = st();
        keyword_index(&s);
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 1 });
        let out = call(&s, "views.keywords", params.clone()).await;
        assert_eq!(
            out,
            json!({ "available": true, "keywords": [
                { "term": "quokka", "tf": 4, "df": 1, "kind": "word", "source": "body" },
                { "term": "fondue", "tf": 4, "df": 2, "kind": "word", "source": "body" },
                // Right at the cut: kept, with its exact count.
                { "term": "budget", "tf": 1, "df": 12, "kind": "word", "source": "body" },
            ] })
        );
        assert_eq!(call(&s, "views.keywords", params).await, out, "asked again, same answer");

        let fresh = call(&s, "views.keywords", json!({ "accountId": "a", "mailbox": "INBOX", "uid": 99 })).await;
        let terms = terms_of(&fresh);
        assert!(terms.contains(&"unseenword".to_owned()), "not in the index at all: {fresh}");
        assert!(!terms.contains(&"meeting".to_owned()), "a fifth of the mail is not distinctive: {fresh}");
        assert!(!terms.contains(&"quotedword".to_owned()), "{fresh}");
    }

    fn kinds_of(out: &Value, kind: &str) -> Vec<(String, String)> {
        out["keywords"].as_array().unwrap().iter()
            .filter(|k| k["kind"] == kind)
            .map(|k| (k["term"].as_str().unwrap().to_owned(), k["source"].as_str().unwrap().to_owned()))
            .collect()
    }

    /// A utility bill: the address is in the body, the reference number only
    /// in the attached text. The attachment is read only when asked for.
    #[tokio::test]
    async fn keywords_offer_an_address_and_an_attached_reference_number() {
        let s = st();
        keyword_index(&s);
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        let p = mailvault_core::maildir::INFO_PREFIX;
        let eml = "From: ann@x.test\r\nSubject: Vandens mokejimas\r\nMIME-Version: 1.0\r\n\
            Content-Type: multipart/mixed; boundary=\"B\"\r\n\r\n\
            --B\r\nContent-Type: text/plain\r\n\r\nPaslaugos vieta: Mindaugo g. 30-49, Vilnius\r\n\
            --B\r\nContent-Type: text/plain; name=\"bill.txt\"\r\n\
            Content-Disposition: attachment; filename=\"bill.txt\"\r\n\r\nSaskaita faktura BV530133\r\n--B--\r\n";
        std::fs::write(cur.join(format!("98{p}S.eml")), eml).unwrap();
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 98 });

        let first = call(&s, "views.keywords", params.clone()).await;
        assert_eq!(kinds_of(&first, "phrase"), vec![("Mindaugo g. 30-49".to_owned(), "body".to_owned())], "{first}");
        assert!(kinds_of(&first, "identifier").is_empty(), "the attachment is not read yet: {first}");

        let mut with = params;
        with["withAttachments"] = json!(true);
        let full = call(&s, "views.keywords", with).await;
        assert_eq!(kinds_of(&full, "identifier"), vec![("BV530133".to_owned(), "attachment".to_owned())], "{full}");
        assert_eq!(kinds_of(&full, "phrase"), vec![("Mindaugo g. 30-49".to_owned(), "body".to_owned())], "{full}");
    }

    /// A listed message whose body the index has not read yet has words the
    /// index never saw; they are its words, not noise.
    #[tokio::test]
    async fn keywords_keep_unseen_words_while_the_body_is_not_indexed() {
        let s = st();
        keyword_index(&s);
        let out = call(&s, "views.keywords", json!({ "accountId": "a", "mailbox": "INBOX", "uid": 61 })).await;
        let terms = terms_of(&out);
        assert!(terms.contains(&"unseenword".to_owned()), "{out}");
        assert!(terms.contains(&"here".to_owned()), "{out}");
    }

    /// Each probe stops counting where the "too common" cut drops the word
    /// anyway; under the cap the count is exact.
    #[tokio::test]
    async fn a_df_probe_stops_at_the_cap() {
        let s = st();
        keyword_index(&s);
        let index = &s.search_index;
        let count = |term: &str, cap: Option<u64>| crate::search_index::term_doc_count(index, term, cap).unwrap().unwrap();
        assert_eq!(count("meeting", None), 30);
        assert_eq!(count("meeting", Some(13)), 13, "capped above the cut");
        assert_eq!(count("budget", Some(13)), 12, "exact below it");
        assert_eq!(count("fondue", Some(13)), 2);
    }

    /// A remembered answer still goes through the readiness gate: an index
    /// switched off, or rebuilding, answers nothing.
    #[tokio::test]
    async fn a_cached_answer_is_not_served_by_an_index_that_cannot_answer() {
        let s = st();
        keyword_index(&s);
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 1 });
        assert_eq!(call(&s, "views.keywords", params.clone()).await["available"], true);
        *crate::search_index::g(&s.search_index.enabled) = Some(false);
        assert_eq!(call(&s, "views.keywords", params.clone()).await, json!({ "available": false, "keywords": [] }));
        *crate::search_index::g(&s.search_index.enabled) = None;
        lock(&s.search_index.db)
            .as_ref()
            .unwrap()
            .execute("DELETE FROM meta WHERE key = ?1", [index_db::FIRST_PASS_DONE])
            .unwrap();
        assert_eq!(call(&s, "views.keywords", params).await, json!({ "available": false, "keywords": [] }));
    }

    /// A uid reused after a mailbox reset names a different message: the
    /// answer cached for the old one is not its answer.
    #[tokio::test]
    async fn a_reused_uid_is_not_answered_from_the_old_messages_cache() {
        let s = st();
        keyword_index(&s);
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 1 });
        assert!(terms_of(&call(&s, "views.keywords", params.clone()).await).contains(&"quokka".to_owned()));
        {
            let guard = lock(&s.search_index.db);
            let conn = guard.as_ref().unwrap();
            let id: i64 = conn.query_row("SELECT id FROM messages WHERE uid = 1", [], |r| r.get(0)).unwrap();
            conn.execute("UPDATE messages SET message_id = '<new-1@x.test>' WHERE id = ?1", [id]).unwrap();
            conn.execute("DELETE FROM msg_fts WHERE rowid = ?1", [id]).unwrap();
            conn.execute(
                "INSERT INTO msg_fts(rowid, subject, addrs, body, attach) VALUES (?1, 'Quokka fondue', '', 'zebra crossing', '')",
                [id],
            )
            .unwrap();
        }
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        let p = mailvault_core::maildir::INFO_PREFIX;
        std::fs::write(cur.join(format!("1{p}S.eml")), keyword_eml("zebra crossing")).unwrap();
        let out = call(&s, "views.keywords", params).await;
        assert!(terms_of(&out).contains(&"zebra".to_owned()), "{out}");
    }

    /// A message whose body the index has not read yet (a folder still being
    /// indexed, an On Demand one) is answered from the cache too: stepping
    /// through such a folder with the builder open must not re-read (or
    /// fetch) the message and re-probe the index on every keypress. The body
    /// reaching the index changes the key, so the answer is worked out again.
    #[tokio::test]
    async fn a_not_yet_indexed_bodys_answer_is_cached_until_the_body_is_indexed() {
        let s = st();
        keyword_index(&s);
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 61 });
        let first = call(&s, "views.keywords", params.clone()).await;
        assert!(terms_of(&first).contains(&"unseenword".to_owned()), "{first}");
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        let eml = cur.join(format!("61{}S.eml", mailvault_core::maildir::INFO_PREFIX));
        std::fs::remove_file(&eml).unwrap();
        let resp = route(&s, "views.keywords", &params, json!(1)).await.expect("routed");
        assert_eq!(resp.result, Some(first.clone()), "served from the cache, the message not read again: {:?}", resp.error);
        std::fs::write(&eml, keyword_eml("quokka fondue meeting budget")).unwrap();
        lock(&s.search_index.db).as_ref().unwrap().execute("UPDATE messages SET body_state = 1 WHERE uid = 61", []).unwrap();
        let after = call(&s, "views.keywords", params).await;
        assert!(!terms_of(&after).contains(&"unseenword".to_owned()), "worked out again once indexed: {after}");
        assert!(terms_of(&after).contains(&"quokka".to_owned()), "{after}");
    }

    /// A message the index has no row for yet (no vault copy: On Demand) is
    /// cached too, keyed on the Message-ID the header cache lists for it: a
    /// uid reused after a mailbox reset names another message and is worked
    /// out again.
    #[tokio::test]
    async fn an_unindexed_uids_answer_is_keyed_on_the_listed_message_id() {
        let s = st();
        keyword_index(&s); // uid 99: an .eml, no index row
        let list = |message_id: &str| {
            crate::custody::with_conn(&s, |conn| {
                mailvault_core::custody::cache::save_headers(
                    conn, "a", "INBOX",
                    &json!({ "emails": [{ "uid": 99, "messageId": message_id, "flags": ["\\Seen"], "date": "Mon, 07 Sep 2026 10:00:00 +0000" }] }).to_string(),
                )
            })
            .unwrap();
        };
        list("<old@x.test>");
        let params = json!({ "accountId": "a", "mailbox": "INBOX", "uid": 99 });
        let first = call(&s, "views.keywords", params.clone()).await;
        assert!(terms_of(&first).contains(&"quokka".to_owned()), "{first}");
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "a", "INBOX");
        let eml = cur.join(format!("99{}S.eml", mailvault_core::maildir::INFO_PREFIX));
        std::fs::remove_file(&eml).unwrap();
        let resp = route(&s, "views.keywords", &params, json!(1)).await.expect("routed");
        assert_eq!(resp.result, Some(first.clone()), "served from the cache: {:?}", resp.error);
        list("<new@x.test>");
        std::fs::write(&eml, keyword_eml("zebra crossing")).unwrap();
        let after = call(&s, "views.keywords", params).await;
        assert!(terms_of(&after).contains(&"zebra".to_owned()), "another message under the old uid: {after}");
    }

    /// Unknown, not "no keywords": the app shows nothing rather than a guess.
    #[tokio::test]
    async fn keywords_are_unavailable_without_an_index() {
        let s = st();
        let out = call(&s, "views.keywords", json!({ "accountId": "a", "mailbox": "INBOX", "uid": 1 })).await;
        assert_eq!(out, json!({ "available": false, "keywords": [] }));
    }

    /// Same convenience rule as `suggest_senders`: nothing to offer while the
    /// index is closed is not a failure.
    #[tokio::test]
    async fn suggest_terms_offers_nothing_while_the_index_is_closed() {
        let s = st();
        let out = call(&s, "views.suggest_terms", json!({ "prefix": "sta", "accounts": ["a"] })).await;
        assert_eq!(out, json!([]));
    }

    /// Select-all in a view selects what its badge counts, not the 500 rows
    /// the list renders: `members` walks every page past the index's cap and
    /// names each message the way the rendered rows do, Message-ID included.
    #[tokio::test]
    async fn a_views_members_are_every_message_its_badge_counts() {
        let s = st();
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let n = mailvault_core::search_index::query::MAX_LIMIT as u32 + 600;
        for uid in 1..=n {
            seed(&conn, uid, &format!("{uid}{p}S.eml"), "Bulk", false, &format!("<m{uid}@x.test>"));
        }
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);

        let shown = evaluate(&s, json!({})).await;
        assert_eq!(shown["total"], n, "the badge");
        assert_eq!(shown["rows"].as_array().unwrap().len(), 500, "rendering stays capped");

        let out = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts(), "members": true })).await;
        assert_eq!(out["available"], true, "{out}");
        let members = out["members"].as_array().unwrap_or_else(|| panic!("no members: {out}"));
        assert_eq!(members.len() as u32, n);
        assert_eq!(out["total"], n);
        let named: std::collections::HashSet<(String, String, u64)> = members
            .iter()
            .map(|m| (m["accountId"].as_str().unwrap().to_owned(), m["mailbox"].as_str().unwrap().to_owned(), m["uid"].as_u64().unwrap()))
            .collect();
        assert_eq!(named.len() as u32, n, "no message twice");
        for row in shown["rows"].as_array().unwrap() {
            let key = (row["_accountId"].as_str().unwrap().to_owned(), row["_mailbox"].as_str().unwrap().to_owned(), row["uid"].as_u64().unwrap());
            assert!(named.contains(&key), "a rendered row the members miss: {key:?}");
        }
        let seventh = members.iter().find(|m| m["uid"] == 7).unwrap();
        assert_eq!(seventh["messageId"], "<m7@x.test>");
    }

    /// A member past the rendered rows carries the same custody stamp its row
    /// would: an archived copy the server lost is `local-only`, so "Delete
    /// from server" over a select-all does not read it as server mail.
    #[tokio::test]
    async fn a_member_past_the_render_window_carries_its_custody_stamp() {
        let s = st();
        {
            let conn = index_db::open(&s.data_dir).unwrap();
            let p = mailvault_core::maildir::INFO_PREFIX;
            seed(&conn, 4, &format!("4{p}AS.eml"), "Deleted upstream", false, "<four@x.test>");
            seed(&conn, 5, &format!("5{p}S.eml"), "On the server", false, "<five@x.test>");
            conn.execute("UPDATE messages SET date_utc = date_utc + 60 WHERE uid = 5", []).unwrap();
            index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
            *lock(&s.search_index.db) = Some(conn);
        }
        crate::custody::open_into(&s).unwrap();
        crate::custody::with_conn(&s, |conn| {
            mailvault_core::custody::entries::upsert(conn, "a", "INBOX", &[json!({"uid": 4, "source": "local", "serverDeleted": true})]).map(|_| ())
        })
        .unwrap();
        let shown = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts(), "limit": 1 })).await;
        assert_eq!(shown["rows"].as_array().unwrap().len(), 1);
        assert_eq!(shown["rows"][0]["uid"], 5, "uid 4 is past the render window");

        let out = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts(), "members": true })).await;
        let members = out["members"].as_array().unwrap_or_else(|| panic!("no members: {out}"));
        let of = |uid: u64| members.iter().find(|m| m["uid"] == uid).unwrap_or_else(|| panic!("no member {uid}: {out}"));
        assert_eq!(of(4)["source"], "local-only", "{out}");
        assert_eq!(of(4)["serverDeleted"], true, "{out}");
        assert_eq!(of(4)["isArchived"], true, "{out}");
        assert_eq!(of(5)["source"], "local", "{out}");
        assert!(of(5).get("serverDeleted").is_none(), "{out}");
        // Each member names its message the way its rendered row does.
        assert!(of(4)["localIdentity"].is_object() && of(4).get("nativeIdentity").is_none(), "{out}");
        assert!(of(5)["nativeIdentity"].is_null() && of(5)["identityPending"] == true, "{out}");
        assert_eq!(of(5)["messageId"], "<five@x.test>", "{out}");
        assert!(mailvault_core::row_identity::is_complete(&shown["rows"][0]), "{shown}");
    }

    /// Two accounts, each with an inbox, its own sent folder under its own
    /// name, and one custom folder on b. `INBOX` mail on both, sent mail on
    /// both, and nothing in a's Drafts.
    fn index_two_accounts(s: &Arc<DaemonState>) -> Value {
        let conn = index_db::open(&s.data_dir).unwrap();
        let p = mailvault_core::maildir::INFO_PREFIX;
        let put = |uid: u32, account: &str, mailbox: &str| {
            seed(&conn, uid, &format!("{uid}{p}S.eml"), &format!("Message {uid}"), false, &format!("<{uid}@x.test>"));
            conn.execute(
                "UPDATE messages SET account_id = ?1, vault_dir = ?2 WHERE uid = ?3 AND account_id = 'a' AND vault_dir = 'INBOX'",
                rusqlite::params![account, mailvault_core::vault_dir::vault_dir_name(mailbox), uid],
            )
            .unwrap();
        };
        put(1, "a", "INBOX");
        put(2, "a", "Sent Items");
        put(3, "b", "INBOX");
        put(4, "b", "[Gmail]/Sent Mail");
        put(5, "b", "Projects");
        index_db::meta_set(&conn, index_db::FIRST_PASS_DONE, "1").unwrap();
        *lock(&s.search_index.db) = Some(conn);
        json!([
            { "accountId": "a", "address": "me@x.test", "knownMailboxes": ["INBOX", "Sent Items", "Drafts"],
              "specialUse": { "\\Sent": "Sent Items", "\\Drafts": "Drafts" } },
            { "accountId": "b", "address": "you@x.test", "knownMailboxes": ["INBOX", "[Gmail]/Sent Mail", "Projects"],
              "specialUse": { "\\Sent": "[Gmail]/Sent Mail" } }
        ])
    }

    /// The folders under an open view: one entry per role across accounts,
    /// each naming the folder it is on every account, and a folder the view
    /// finds nothing in is not there at all.
    #[tokio::test]
    async fn a_views_folders_are_grouped_by_role_and_an_empty_one_is_left_out() {
        let s = st();
        let accounts = index_two_accounts(&s);
        let out = call(&s, "views.folders", json!({ "def": {}, "accounts": accounts })).await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(
            out["folders"],
            json!([
                { "key": "inbox", "role": "inbox", "name": "INBOX", "count": 2, "targets": { "a": "INBOX", "b": "INBOX" } },
                { "key": "sent", "role": "sent", "name": "Sent Items", "count": 2,
                  "targets": { "a": "Sent Items", "b": "[Gmail]/Sent Mail" } },
                { "key": "box:Projects", "name": "Projects", "count": 1, "targets": { "b": "Projects" } }
            ]),
            "no Drafts: a has the folder, the view finds nothing in it"
        );

        // A view that finds no sent mail shows no Sent folder.
        let received = call(&s, "views.folders", json!({ "def": { "excludeSpecial": ["\\Sent"] }, "accounts": accounts })).await;
        let keys: Vec<&str> = received["folders"].as_array().unwrap().iter().map(|f| f["key"].as_str().unwrap()).collect();
        assert_eq!(keys, vec!["inbox", "box:Projects"], "{received}");
    }

    /// Asked for unread, each folder under a view says how much of it is
    /// unread, by the header cache's read state where it has one.
    #[tokio::test]
    async fn a_views_folders_carry_their_unread_when_asked() {
        let s = st();
        let accounts = index_two_accounts(&s);
        // Every file is read; the server says b's INBOX uid 3 is not.
        crate::custody::with_conn(&s, |conn| {
            let header = json!({ "uid": 3, "flags": [], "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(conn, "b", "INBOX", &json!({ "emails": [header] }).to_string())
        })
        .unwrap();
        let out = call(&s, "views.folders", json!({ "def": {}, "accounts": accounts, "unread": true })).await;
        let unread: Vec<(String, u64, u64)> = out["folders"].as_array().unwrap().iter()
            .map(|f| (f["key"].as_str().unwrap().to_string(), f["count"].as_u64().unwrap(), f["unread"].as_u64().unwrap()))
            .collect();
        assert_eq!(unread, vec![("inbox".into(), 2, 1), ("sent".into(), 2, 0), ("box:Projects".into(), 1, 0)], "{out}");
        let plain = call(&s, "views.folders", json!({ "def": {}, "accounts": accounts })).await;
        assert!(plain["folders"][0].get("unread").is_none(), "{plain}");
    }

    /// A folder picked under a view narrows the view to it, on each account
    /// by that account's own name for it, for the rows and for select-all.
    #[tokio::test]
    async fn a_view_narrowed_to_a_folder_finds_only_what_is_in_it() {
        let s = st();
        let accounts = index_two_accounts(&s);
        let folder = json!({ "a": "Sent Items", "b": "[Gmail]/Sent Mail" });
        let out = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts, "folder": folder })).await;
        let mut uids: Vec<u64> = out["rows"].as_array().unwrap().iter().map(|r| r["uid"].as_u64().unwrap()).collect();
        uids.sort();
        assert_eq!(uids, vec![2, 4], "{out}");
        assert_eq!(out["total"], 2, "{out}");

        let members = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts, "folder": folder, "members": true })).await;
        let mut uids: Vec<u64> = members["members"].as_array().unwrap().iter().map(|m| m["uid"].as_u64().unwrap()).collect();
        uids.sort();
        assert_eq!(uids, vec![2, 4], "{members}");

        // An account the folder names nothing on is left out, and the view's
        // own exclusions still hold inside the folder.
        let only_b = call(&s, "views.evaluate", json!({ "def": {}, "accounts": accounts, "folder": { "b": "Projects" } })).await;
        assert_eq!(only_b["total"], 1, "{only_b}");
        let kept_out = call(&s, "views.evaluate", json!({
            "def": { "excludeSpecial": ["\\Sent"] }, "accounts": accounts, "folder": folder
        })).await;
        assert_eq!(kept_out["total"], 0, "{kept_out}");

        // A saved inbox search cannot expose Sent via a second folder choice,
        // in either its displayed rows or its bulk action membership.
        let inbox = json!({ "mailboxes": ["INBOX"] });
        let other = call(&s, "views.evaluate", json!({ "def": inbox, "accounts": accounts, "folder": folder })).await;
        assert_eq!(other["total"], 0, "{other}");
        let other_members = call(&s, "views.evaluate", json!({
            "def": inbox, "accounts": accounts, "folder": folder, "members": true
        })).await;
        assert_eq!(other_members["members"], json!([]), "{other_members}");
    }

    /// The app relaunched and asks before the index opens: the views show
    /// what they held last time, said to be stale, rather than nothing.
    fn close_index(s: &Arc<DaemonState>) {
        *lock(&s.search_index.db) = None;
    }

    async fn saved(s: &Arc<DaemonState>, view_id: &str) -> Value {
        call(s, "views.evaluate", json!({ "viewId": view_id, "accounts": accounts() })).await
    }

    #[tokio::test]
    async fn a_closed_index_answers_a_view_with_its_last_rows_marked_stale() {
        let s = st();
        index(&s);
        call(&s, "views.list", json!({})).await;
        let fresh = saved(&s, "builtin-starred").await;
        assert_eq!(fresh["available"], true, "{fresh}");
        assert!(fresh.get("stale").is_none(), "{fresh}");
        // The editor's preview is a new question per keystroke: never kept.
        evaluate(&s, json!({ "unread": true })).await;
        close_index(&s);
        let out = saved(&s, "builtin-starred").await;
        assert_eq!(out["available"], true, "{out}");
        assert_eq!(out["stale"], true, "{out}");
        assert_eq!(out["rows"], fresh["rows"]);
        assert_eq!(out["total"], fresh["total"]);
        // Another view never answered: nothing to fall back on.
        let other = saved(&s, "builtin-attachments").await;
        assert_eq!(other["available"], false, "{other}");
        let preview = evaluate(&s, json!({ "unread": true })).await;
        assert_eq!(preview["available"], false, "{preview}");
    }

    /// Turned off, the index answers nothing, and nothing old stands in.
    #[tokio::test]
    async fn an_index_turned_off_never_answers_with_old_rows() {
        let s = st();
        index(&s);
        call(&s, "views.list", json!({})).await;
        saved(&s, "builtin-starred").await;
        call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        close_index(&s);
        *s.search_index.enabled.lock().unwrap() = Some(false);
        let out = saved(&s, "builtin-starred").await;
        assert_eq!(out["available"], false, "{out}");
        assert_eq!(out["reason"], "off");
        let hidden = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(hidden["available"], false, "{hidden}");
    }

    #[tokio::test]
    async fn a_closed_index_keeps_the_last_hidden_members_counts_and_folders() {
        let s = st();
        index(&s);
        crate::custody::with_conn(&s, |conn| {
            let h = |uid: u32, flags: Value| json!({ "uid": uid, "flags": flags, "date": "Mon, 07 Sep 2026 10:00:00 +0000" });
            mailvault_core::custody::cache::save_headers(
                conn, "a", "INBOX",
                &json!({ "emails": [h(1, json!(["\\Seen", "\\Flagged"])), h(2, json!(["\\Seen"])), h(3, json!([]))] }).to_string(),
            )
        })
        .unwrap();
        call(&s, "views.list", json!({})).await;
        let hidden = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(hidden["available"], true, "{hidden}");
        let counts = call(&s, "views.counts", json!({ "accounts": accounts(), "unread": true })).await;
        assert!(counts.as_object().is_some_and(|c| !c.is_empty()), "{counts}");
        let folders = call(&s, "views.folders", json!({ "viewId": "builtin-starred", "accounts": accounts() })).await;
        assert_eq!(folders["available"], true, "{folders}");

        close_index(&s);
        let stale_hidden = call(&s, "views.hidden_members", json!({ "accounts": accounts() })).await;
        assert_eq!(stale_hidden["stale"], true, "{stale_hidden}");
        assert_eq!(stale_hidden["members"], hidden["members"]);
        // Another pick is another answer, never one made for a different pick.
        let other = call(&s, "views.hidden_members", json!({ "accounts": accounts(), "viewIds": ["builtin-starred"] })).await;
        assert_eq!(other["available"], false, "{other}");
        let stale_counts = call(&s, "views.counts", json!({ "accounts": accounts(), "unread": true })).await;
        assert_eq!(stale_counts, counts);
        let stale_folders = call(&s, "views.folders", json!({ "viewId": "builtin-starred", "accounts": accounts() })).await;
        assert_eq!(stale_folders["stale"], true, "{stale_folders}");
        assert_eq!(stale_folders["folders"], folders["folders"]);
    }

    /// Select-all acts on what it selects: it never runs on an old answer.
    #[tokio::test]
    async fn select_all_never_answers_from_an_old_answer() {
        let s = st();
        index(&s);
        call(&s, "views.list", json!({})).await;
        let params = json!({ "viewId": "builtin-starred", "accounts": accounts(), "members": true });
        let fresh = call(&s, "views.evaluate", params.clone()).await;
        assert_eq!(fresh["available"], true, "{fresh}");
        close_index(&s);
        let out = call(&s, "views.evaluate", params).await;
        assert_eq!(out["available"], false, "{out}");
    }
}
