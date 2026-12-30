//! `mobile.notes.*`: desktop's Notes to Self board (components/notes/, daemon `handlers/notes.rs`)
//! on the phone. A note is mail the user sent to their own addresses
//! only (core `notes_to_self::is_note_to_self`: from one of their accounts' addresses, every To
//! recipient one of them; the phone keeps To, not Cc or Bcc); its column is core's `classify`
//! (`#tag` in the subject, Photos, Files, Links, Notes). Copies of one note (Sent and Inbox) are
//! one card, keyed as desktop keys it (the Message-ID, else sender, subject and second).
//!
//! - `mobile.notes.list {includeDone?}` -> `{cards: [{key, copies: [{accountId, folder, uid}],
//!   subject, snippet, dateMs, accountId, column, links, starred, done, row}]}`, newest first (`row`:
//!   the first copy's list row with its `accountId` and `folder`, for the viewer). A card
//!   carrying the app tag `Done` (desktop's mark, the same tag store `mobile.tags.*` uses) is left
//!   out unless `includeDone`.
//! - `mobile.notes.setDone {items: [{accountId, folder, uid}], done}` -> `{ok: true}`: tags (or
//!   untags) every copy `Done`, making the tag the first time.
use crate::db::Engine;
use crate::rpc::{parse, RpcError, LISTED, ROW_COLUMNS};
use crate::tags::{for_items, Item};
use mailvault_core::app_db::tags as store;
use mailvault_core::notes_to_self::{classify, is_note_to_self, links, normalize_identity, Column};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

const DONE_TAG: &str = "Done";

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn column_name(c: &Column) -> String {
    match c {
        Column::Tag(name) => name.clone(),
        Column::Links => "Links".into(),
        Column::Files => "Files".into(),
        Column::Photos => "Photos".into(),
        Column::Notes => "Notes".into(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListParams {
    #[serde(default)]
    include_done: bool,
}

struct Card {
    copies: Vec<Item>,
    subject: String,
    snippet: String,
    date_ms: i64,
    account_id: String,
    column: String,
    links: Vec<String>,
    starred: bool,
}

pub(crate) fn list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ListParams = parse(params)?;
    let shared = engine.shared();
    let mut order: Vec<String> = Vec::new();
    let mut cards: HashMap<String, Card> = HashMap::new();
    shared
        .read(|c| {
            let accounts: Vec<String> = c.prepare("SELECT id FROM accounts")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
            let mut rows = Vec::new();
            // Of every account, as desktop: mail from one own account to another is a note too.
            let mut own = std::collections::HashSet::new();
            for account in &accounts {
                own.extend(crate::chat::own_addresses(c, account)?);
            }
            for account in &accounts {
                let folders: Vec<String> =
                    c.prepare("SELECT path FROM folders WHERE account_id = ?1")?.query_map([account], |r| r.get(0))?.collect::<Result<_, _>>()?;
                let mut st = c.prepare_cached(&format!(
                    "SELECT uid, subject, from_address, date_ms, snippet, COALESCE(local_flagged, flagged), has_attachments, to_json, message_id
                     FROM messages WHERE {LISTED}"
                ))?;
                let mut att = c.prepare_cached("SELECT filename, mime FROM attachments WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
                for folder in &folders {
                    let found = st.query_map((account, folder), |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, i64>(5)? != 0,
                            r.get::<_, i64>(6)? != 0,
                            r.get::<_, String>(7)?,
                            r.get::<_, Option<String>>(8)?,
                        ))
                    })?;
                    for row in found {
                        let (uid, subject, from, date_ms, snippet, flagged, has_att, to_json, message_id) = row?;
                        if !own.contains(&normalize_identity(&from)) {
                            continue;
                        }
                        let to: Vec<String> = serde_json::from_str::<Value>(&to_json)
                            .ok()
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default()
                            .iter()
                            .filter_map(|p| p["address"].as_str().map(str::to_string))
                            .collect();
                        if !is_note_to_self(&from, &to, &own) {
                            continue;
                        }
                        let mut parts: Vec<(String, String)> =
                            att.query_map((account, folder, uid), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
                        if parts.is_empty() && has_att {
                            parts.push((String::new(), "application/octet-stream".into()));
                        }
                        rows.push((account.clone(), folder.clone(), uid, subject, from, date_ms, snippet, flagged, parts, message_id));
                    }
                }
            }
            Ok::<_, rusqlite::Error>(rows)
        })
        .map_err(internal)?
        .into_iter()
        .for_each(|(account, folder, uid, subject, from, date_ms, snippet, flagged, parts, message_id)| {
            let (column, shown) = classify(&subject, &snippet, &parts);
            let id = message_id.as_deref().unwrap_or("").trim().trim_start_matches('<').trim_end_matches('>').trim().to_string();
            let key = if id.is_empty() { format!("f:{}:{}:{}", normalize_identity(&from), shown.to_lowercase(), date_ms / 1000) } else { format!("id:{id}") };
            let item = Item { account_id: account.clone(), folder, uid: uid as u32 };
            match cards.get_mut(&key) {
                Some(card) => {
                    card.starred |= flagged;
                    card.copies.push(item);
                }
                None => {
                    order.push(key.clone());
                    cards.insert(
                        key,
                        Card {
                            copies: vec![item],
                            links: links(&subject, &snippet),
                            subject: shown,
                            snippet,
                            date_ms,
                            account_id: account,
                            column: column_name(&column),
                            starred: flagged,
                        },
                    );
                }
            }
        });

    // Done: any copy carrying the tag.
    let done_id = shared.app_db.with(store::list).map_err(internal)?.into_iter().find(|t| t.name.eq_ignore_ascii_case(DONE_TAG)).map(|t| t.id);
    let mut out: Vec<(i64, Value)> = Vec::new();
    for key in order {
        let card = cards.remove(&key).expect("listed");
        let done = match &done_id {
            Some(id) => for_items(shared, &card.copies)?.iter().any(|ids| ids.contains(id)),
            None => false,
        };
        if done && !p.include_done {
            continue;
        }
        let copies: Vec<Value> = card.copies.iter().map(|i| json!({ "accountId": i.account_id, "folder": i.folder, "uid": i.uid })).collect();
        // The first copy's list row, for the viewer (with where it lives).
        let first = &card.copies[0];
        let mut row = shared
            .read(|c| {
                c.query_row(
                    &format!("SELECT {ROW_COLUMNS} FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3"),
                    (&first.account_id, &first.folder, first.uid as i64),
                    crate::rpc::row_json,
                )
            })
            .map_err(internal)?;
        row["accountId"] = json!(first.account_id);
        row["folder"] = json!(first.folder);
        out.push((
            card.date_ms,
            json!({
                "key": key, "copies": copies, "subject": card.subject, "snippet": card.snippet, "dateMs": card.date_ms,
                "accountId": card.account_id, "column": card.column, "links": card.links, "starred": card.starred, "done": done, "row": row,
            }),
        ));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(json!({ "cards": out.into_iter().map(|(_, v)| v).collect::<Vec<_>>() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DoneParams {
    items: Vec<ItemParam>,
    done: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ItemParam {
    account_id: String,
    folder: String,
    uid: u32,
}

pub(crate) fn set_done(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DoneParams = parse(params)?;
    let items: Vec<Item> = p.items.into_iter().map(|i| Item { account_id: i.account_id, folder: i.folder, uid: i.uid }).collect();
    let targets: Vec<_> = crate::tags::keys_of(engine.shared(), &items)?.into_iter().flatten().collect();
    if targets.is_empty() {
        return Err(RpcError::Invalid("no such message".into()));
    }
    engine
        .shared()
        .app_db
        .with(|c| {
            let existing = store::list(c)?.into_iter().find(|t| t.name.eq_ignore_ascii_case(DONE_TAG));
            let tag = match (existing, p.done) {
                (Some(t), _) => t,
                (None, true) => store::ensure(c, DONE_TAG, "")?,
                (None, false) => return Ok(()),
            };
            if p.done {
                store::assign(c, &tag.id, &targets).map(|_| ())
            } else {
                store::unassign(c, &tag.id, &targets).map(|_| ())
            }
        })
        .map_err(internal)?;
    Ok(json!({ "ok": true }))
}
