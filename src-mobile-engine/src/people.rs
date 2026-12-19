//! `mobile.people.*`: desktop's Contacts workspace (components/contacts/, daemon `people.*`) on the
//! phone (src/mobile/Contacts.jsx). The people store is core's (`people::store`, the `person`,
//! `source_record`, `person_link` and `record_address` tables of core's custody store), kept in
//! `<data_dir>/custody/custody.db`, so a person, their addresses, VIP and notes follow desktop's
//! rules and journal as desktop's do. The phone's senders come from its own mail
//! (`mobile.contacts.top`).
//!
//! - `mobile.people.list {query?, vipOnly?, limit?, offset?}` -> `{people: [summary], total}`, by
//!   name (`summary`: core's `{id, displayName, primaryEmail, vip, pinned, blocked, addressCount}`).
//! - `mobile.people.get {id}` -> `{person: card}` (core's card: emails, phones, org, notes, vip).
//! - `mobile.people.create {displayName, emails}` -> `{id, person}`; an address another person
//!   has is fine (desktop allows it too; merging is desktop's).
//! - `mobile.people.update {id, patch}` -> `{person}`: core's patch (`displayName`, `notes`,
//!   `org`, `vip`, `pinned`, `blocked`, `emails`, `phones`).
//! - `mobile.people.delete {id}` -> `{ok: true}`.
//!
//! The rest of the daemon's `people.*` answer here in the daemon's own params (less
//! `ownAddresses`: the user's own addresses are the engine's, [`own_in`]) and reply shapes,
//! through the same core functions: `stats`, `messages`, `senders`, `owners`, `review.list`,
//! `review.accept`, `review.dismiss`, `proposals`, `mergePreview`, `merge`, `split`, `undo`,
//! `journal`, `importVcf`. The counts and lists read core's `message_addr` (and `header_cache`),
//! which desktop keeps from its vault; the phone builds them from its own mail ([`with_mail`]).
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::people::store::{self, NewPerson, Patch, Sort};
use mailvault_core::people::{correspondence as corr, dedupe, journal, merge, message_addr, review, senders, vcard};
use rusqlite::Connection;
use serde::Deserialize;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use serde_json::{json, Value};

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// A store error: `E_NOT_FOUND: ...` is the caller's, anything else ours.
fn refused(e: String) -> RpcError {
    if e.starts_with("E_NOT_FOUND") {
        RpcError::Invalid("no such person".into())
    } else if e.starts_with("E_INVALID") {
        RpcError::Invalid(e)
    } else {
        RpcError::Internal(e)
    }
}

/// The people store, per engine.
#[derive(Default)]
pub(crate) struct People {
    /// Its connection and index; the lock is one people call at a time.
    index: std::sync::Mutex<Index>,
    /// One index update at a time ([`update_index`]). Held across the update, which takes `index`
    /// only batch by batch: a call that needs no update never waits for one.
    update: std::sync::Mutex<()>,
}

/// The people store's connection, kept open (core opens its file in exclusive mode, so a second
/// connection would be refused rather than wait), with the phone's mail indexed into its TEMP
/// `message_addr` and `header_cache` ([`with_mail`]).
#[derive(Default)]
struct Index {
    conn: Option<Connection>,
    /// Each indexed message, `(account, folder, uid)`, and a hash of what was indexed of it.
    rows: HashMap<(String, String, u32), u64>,
    /// [`crate::db::Shared::writes`] the index was last brought up to date at.
    at: Option<u64>,
}

impl Index {
    fn conn(&mut self, engine: &Engine) -> Result<&Connection, RpcError> {
        if self.conn.is_none() {
            let dir = engine.shared().data_dir().ok_or_else(|| internal("no data directory"))?;
            let conn = mailvault_core::custody::db::open(dir).map_err(internal)?;
            conn.execute_batch(MAIL_INDEX).map_err(internal)?;
            self.conn = Some(conn);
        }
        Ok(self.conn.as_ref().expect("opened above"))
    }
}

fn with<T>(engine: &Engine, f: impl FnOnce(&Connection) -> Result<T, RpcError>) -> Result<T, RpcError> {
    let mut index = crate::db::lock(&engine.shared().people.index);
    f(index.conn(engine)?)
}

fn card(c: &Connection, id: &str) -> Result<Value, RpcError> {
    let card = store::get_card(c, id).map_err(refused)?.ok_or_else(|| RpcError::Invalid("no such person".into()))?;
    serde_json::to_value(card).map_err(internal)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListParams {
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    vip_only: bool,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

pub(crate) fn list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ListParams = parse(params)?;
    with(engine, |c| {
        let (people, total) =
            store::list(c, p.query.as_deref(), p.vip_only, Sort::Name, p.limit.unwrap_or(200).min(500), p.offset).map_err(refused)?;
        Ok(json!({ "people": people, "total": total }))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdParams {
    id: String,
}

pub(crate) fn get(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: IdParams = parse(params)?;
    with(engine, |c| Ok(json!({ "person": card(c, &p.id)? })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateParams {
    display_name: String,
    #[serde(default)]
    emails: Vec<String>,
}

pub(crate) fn create(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CreateParams = parse(params)?;
    if p.display_name.trim().is_empty() && p.emails.iter().all(|e| e.trim().is_empty()) {
        return Err(RpcError::Invalid("a person needs a name or an address".into()));
    }
    with(engine, |c| {
        let np = NewPerson { display_name: p.display_name, emails: p.emails, ..Default::default() };
        let id = store::create_person(c, &np).map_err(refused)?;
        Ok(json!({ "id": id, "person": card(c, &id)? }))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateParams {
    id: String,
    patch: Patch,
}

pub(crate) fn update(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: UpdateParams = parse(params)?;
    with(engine, |c| {
        store::update_person(c, &p.id, &p.patch).map_err(refused)?;
        Ok(json!({ "person": card(c, &p.id)? }))
    })
}

pub(crate) fn delete(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: IdParams = parse(params)?;
    with(engine, |c| {
        store::delete_person(c, &p.id).map_err(refused)?;
        Ok(json!({ "ok": true }))
    })
}

/// The user's own addresses, normalized as core's `message_addr` holds them: every account's
/// login, `sendAs` and aliases (desktop's `ownAddresses`).
pub(crate) fn own_in(c: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut st = c.prepare_cached("SELECT id, email FROM accounts ORDER BY id")?;
    let accounts = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::new();
    for (id, email) in accounts {
        out.push(email);
        let sending = crate::account_settings::own_addresses(c, std::slice::from_ref(&id));
        out.extend(sending["sendAsAddresses"][&id].as_str().map(str::to_string));
        out.extend(sending["aliases"][&id].as_array().into_iter().flatten().filter_map(|a| a["address"].as_str().map(str::to_string)));
    }
    let mut out: Vec<String> = out.iter().filter_map(|a| message_addr::normalize(a)).collect();
    out.sort();
    out.dedup();
    Ok(out)
}

/// One list row of the phone's mail, as `message_addr` indexes it.
struct Mail {
    account: String,
    folder: String,
    uid: u32,
    date_ms: i64,
    header: Value,
    /// A hash of the date and header: a change re-indexes the row.
    hash: u64,
}

const MAIL_INDEX: &str = "
CREATE TEMP TABLE message_addr (
    account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, uid INTEGER NOT NULL, address TEXT NOT NULL,
    role TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', sort_ms INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1,
    msg_key TEXT NOT NULL DEFAULT '', PRIMARY KEY (account_id, mailbox_path, uid, role, address)
) WITHOUT ROWID;
CREATE INDEX temp.message_addr_addr ON message_addr(address, sort_ms DESC);
CREATE TEMP TABLE header_cache (
    account_id TEXT NOT NULL, mailbox_path TEXT NOT NULL, uid INTEGER NOT NULL,
    sort_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, header_json TEXT NOT NULL,
    PRIMARY KEY (account_id, mailbox_path, uid)
);";

/// The phone's mail as `message_addr` indexes it. A message's `cc` is its `thread_json`'s;
/// `listUnsubscribe` (the review queue's bulk test) stands for sync's `automated` (a list,
/// `Precedence` or auto-reply header).
fn read_mail(c: &Connection) -> rusqlite::Result<Vec<Mail>> {
    let mut st = c.prepare_cached(
        "SELECT account_id, folder, uid, subject, from_name, from_address, to_json, thread_json, message_id, date_ms
         FROM messages WHERE COALESCE(local_deleted, 0) = 0",
    )?;
    let rows = st.query_map([], |r| {
        let thread: Value = serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(Value::Null);
        let mut header = json!({
            "subject": r.get::<_, String>(3)?,
            "from": { "name": r.get::<_, String>(4)?, "address": r.get::<_, String>(5)? },
            "to": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(Value::Null),
            "cc": thread["cc"],
            "messageId": r.get::<_, String>(8)?,
        });
        if thread["automated"] == true {
            header["listUnsubscribe"] = json!(true);
        }
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(9)?, header))
    })?;
    let mut mail = Vec::new();
    for row in rows {
        let (account, folder, uid, date_ms, header) = row?;
        // core's index keys a message by a 32-bit uid, as desktop's vault does
        if let Ok(uid) = u32::try_from(uid) {
            let mut h = std::collections::hash_map::DefaultHasher::new();
            (date_ms, header.to_string()).hash(&mut h);
            mail.push(Mail { account, folder, uid, date_ms, header, hash: h.finish() });
        }
    }
    Ok(mail)
}

/// Messages re-indexed (or dropped) per turn on the people lock: a people call waiting on an
/// update waits for one batch at most.
const BATCH: usize = 500;

/// Brings the index up to the mail as of `at` ([`crate::db::Shared::writes`]), one update at a
/// time: the mail is read and compared off the index's lock, and only the messages that changed
/// are dropped or indexed, in batches, each on a turn of its own, so `people.get` and the like
/// interleave with a first build. An update that finds the index as new as `at` does nothing.
fn update_index(engine: &Engine, at: u64) -> Result<(), RpcError> {
    let shared = engine.shared();
    let _one = crate::db::lock(&shared.people.update);
    if crate::db::lock(&shared.people.index).at.is_some_and(|a| a >= at) {
        return Ok(());
    }
    let mail = shared.read(read_mail).map_err(internal)?;
    let (gone, changed) = {
        let index = crate::db::lock(&shared.people.index);
        let seen: std::collections::HashSet<(&str, &str, u32)> = mail.iter().map(|m| (m.account.as_str(), m.folder.as_str(), m.uid)).collect();
        let gone: Vec<(String, String, u32)> = index.rows.keys().filter(|(a, f, u)| !seen.contains(&(a.as_str(), f.as_str(), *u))).cloned().collect();
        let changed: Vec<&Mail> = mail.iter().filter(|m| index.rows.get(&(m.account.clone(), m.folder.clone(), m.uid)) != Some(&m.hash)).collect();
        (gone, changed)
    };
    for batch in gone.chunks(BATCH) {
        let mut index = crate::db::lock(&shared.people.index);
        let c = index.conn(engine)?;
        let tx = c.unchecked_transaction().map_err(internal)?;
        for (account, folder, uid) in batch {
            message_addr::forget_row(&tx, account, folder, *uid).map_err(internal)?;
            tx.execute("DELETE FROM temp.header_cache WHERE account_id = ?1 AND mailbox_path = ?2 AND uid = ?3", rusqlite::params![account, folder, uid])
                .map_err(internal)?;
        }
        tx.commit().map_err(internal)?;
        for key in batch {
            index.rows.remove(key);
        }
    }
    for batch in changed.chunks(BATCH) {
        let mut index = crate::db::lock(&shared.people.index);
        let c = index.conn(engine)?;
        let tx = c.unchecked_transaction().map_err(internal)?;
        {
            let mut put = tx
                .prepare_cached("INSERT OR REPLACE INTO temp.header_cache (account_id, mailbox_path, uid, sort_ms, updated_ms, header_json) VALUES (?1, ?2, ?3, ?4, 0, ?5)")
                .map_err(internal)?;
            for m in batch {
                #[cfg(test)]
                INDEXED.with(|n| n.set(n.get() + 1));
                message_addr::index_row(&tx, &m.account, &m.folder, m.uid, m.date_ms, &m.header).map_err(internal)?;
                put.execute(rusqlite::params![m.account, m.folder, m.uid, m.date_ms, m.header.to_string()]).map_err(internal)?;
            }
        }
        tx.commit().map_err(internal)?;
        for m in batch {
            index.rows.insert((m.account.clone(), m.folder.clone(), m.uid), m.hash);
        }
    }
    crate::db::lock(&shared.people.index).at = Some(at);
    Ok(())
}

/// `f` over the people store with core's per-message address index (`message_addr`) and header
/// cache of the phone's mail, as TEMP tables that shadow custody's (empty on the phone) on the
/// people connection, through core's own indexer (`message_addr::index_row`: the same addresses,
/// roles, counted folders and message keys as desktop). Kept between calls: a call after no write
/// indexes nothing, and after one only what changed ([`update_index`]). Also hands `f` the user's
/// own addresses.
// ponytail: keyed on every engine write, so during a sync each call re-reads (not re-indexes) all mail; key it on the mail's own changes if that shows.
fn with_mail<T>(engine: &Engine, f: impl FnOnce(&Connection, &[String]) -> Result<T, RpcError>) -> Result<T, RpcError> {
    let shared = engine.shared();
    let at = shared.writes();
    if crate::db::lock(&shared.people.index).at != Some(at) {
        update_index(engine, at)?;
    }
    let own = shared.read(own_in).map_err(internal)?;
    with(engine, |c| f(c, &own))
}

// Rows `with_mail` indexed on this thread: a test's measure of how much each call rebuilds.
#[cfg(test)]
thread_local! { static INDEXED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

fn to_json(v: impl serde::Serialize) -> Result<Value, RpcError> {
    serde_json::to_value(v).map_err(internal)
}

/// Empty text is no filter, as the daemon's `opt_str` reads it.
fn some(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.is_empty())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatsParams {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    addresses: Vec<String>,
}

/// `mobile.people.stats {ids?, addresses?}` -> `{<id or address>: stats}` (daemon `people.stats`).
pub(crate) fn stats(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: StatsParams = parse(params)?;
    with_mail(engine, |c, own| {
        let mut out = serde_json::Map::new();
        for id in p.ids {
            if let Some(card) = store::get_card(c, &id).map_err(refused)? {
                out.insert(id, to_json(corr::stats(c, &store::card_addresses(&card), own, None).map_err(refused)?)?);
            }
        }
        for address in p.addresses.iter().filter_map(|a| message_addr::normalize(a)) {
            out.insert(address.clone(), to_json(corr::stats(c, std::slice::from_ref(&address), own, None).map_err(refused)?)?);
        }
        Ok(Value::Object(out))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessagesParams {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    address: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    after: Option<Value>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    from_ms: Option<i64>,
    #[serde(default)]
    to_ms: Option<i64>,
}

/// `mobile.people.messages {id | address, limit?, after?, accountId?, direction?, text?, fromMs?,
/// toMs?}` -> `{items, next}` (daemon `people.messages`).
pub(crate) fn messages(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: MessagesParams = parse(params)?;
    let limit = p.limit.unwrap_or(50).min(200);
    let after: Option<corr::Cursor> = p.after.and_then(|v| serde_json::from_value(v).ok());
    let (id, address, account, direction, text) = (some(p.id), some(p.address), some(p.account_id), some(p.direction), some(p.text));
    with_mail(engine, |c, own| {
        let addresses = match (id, address) {
            (Some(id), _) => store::card_addresses(&store::get_card(c, &id).map_err(refused)?.ok_or_else(|| refused("E_NOT_FOUND: person".into()))?),
            (None, Some(a)) => vec![message_addr::normalize(&a).ok_or_else(|| RpcError::Invalid("not an email address".into()))?],
            (None, None) => return Err(RpcError::Invalid("missing id or address".into())),
        };
        let f = corr::MsgFilter { account: account.as_deref(), direction: direction.as_deref(), from_ms: p.from_ms, to_ms: p.to_ms, text: text.as_deref() };
        let items = corr::messages(c, &addresses, own, &f, after.as_ref(), limit).map_err(refused)?;
        let next = (items.len() == limit).then(|| items.last()).flatten().map(|r| corr::Cursor {
            sort_ms: r.sort_ms,
            account_id: r.account_id.clone(),
            mailbox_path: r.mailbox_path.clone(),
            uid: r.uid,
        });
        Ok(json!({ "items": items, "next": next }))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SendersParams {
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: Option<usize>,
}

/// `mobile.people.senders {query?, sort?, limit?, offset?}` -> `{items, total}` (daemon `people.senders`).
pub(crate) fn senders(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SendersParams = parse(params)?;
    let sort = Sort::parse(p.sort.as_deref().unwrap_or(""));
    let (limit, offset, query) = (p.limit.unwrap_or(50).min(200), p.offset.unwrap_or(0), some(p.query));
    with_mail(engine, |c, own| {
        let (mut pool, mut cursor) = (Vec::new(), String::new());
        loop {
            let (page, next) = senders::page(c, own, &cursor, 2000).map_err(refused)?;
            pool.extend(page);
            match next {
                Some(n) => cursor = n,
                None => break,
            }
        }
        let (items, total) = senders::pick(pool, query.as_deref(), sort, offset, limit);
        Ok(json!({ "items": items, "total": total }))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddressesParams {
    #[serde(default)]
    addresses: Vec<String>,
}

/// `mobile.people.owners {addresses}` -> `{<address>: {personId, favorite}}` (daemon `people.owners`).
pub(crate) fn owners(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: AddressesParams = parse(params)?;
    let addresses: Vec<String> = p.addresses.iter().filter_map(|a| message_addr::normalize(a)).collect();
    with(engine, |c| {
        let owned = senders::owners(c, &addresses).map_err(refused)?;
        Ok(owned.into_iter().map(|(a, (id, vip))| (a, json!({ "personId": id, "favorite": vip }))).collect::<serde_json::Map<_, _>>().into())
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitParams {
    #[serde(default)]
    limit: Option<usize>,
}

/// `mobile.people.review.list {limit?}` -> `[candidate]` (daemon `people.review.list`).
pub(crate) fn review_list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: LimitParams = parse(params)?;
    let limit = p.limit.unwrap_or(100).min(500);
    with_mail(engine, |c, own| to_json(review::candidates(c, own, limit).map_err(refused)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcceptItem {
    #[serde(default)]
    address: String,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcceptParams {
    #[serde(default)]
    items: Vec<AcceptItem>,
}

/// `mobile.people.review.accept {items: [{address, name}]}` -> `{ids}` (daemon `people.review.accept`).
pub(crate) fn review_accept(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: AcceptParams = parse(params)?;
    with(engine, |c| {
        let ids = p.items.iter().map(|i| review::accept(c, &i.address, &i.name).map_err(refused)).collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "ids": ids }))
    })
}

/// `mobile.people.review.dismiss {addresses}` -> `{ok: true}` (daemon `people.review.dismiss`).
pub(crate) fn review_dismiss(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: AddressesParams = parse(params)?;
    with(engine, |c| {
        review::dismiss(c, &p.addresses).map_err(refused)?;
        Ok(json!({ "ok": true }))
    })
}

/// `mobile.people.proposals {}` -> `[{a, b, reason}]` (daemon `people.proposals`).
pub(crate) fn proposals(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    with(engine, |c| to_json(dedupe::propose(c).map_err(refused)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MergeParams {
    #[serde(default)]
    ids: Vec<String>,
    keep_id: String,
}

/// `mobile.people.mergePreview {ids, keepId}` -> the merged card, nothing written (daemon `people.merge_preview`).
pub(crate) fn merge_preview(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: MergeParams = parse(params)?;
    with(engine, |c| to_json(merge::preview(c, &p.ids, &p.keep_id).map_err(refused)?))
}

/// `mobile.people.merge {ids, keepId}` -> the merged card (daemon `people.merge`).
pub(crate) fn merge(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: MergeParams = parse(params)?;
    with(engine, |c| to_json(merge::merge(c, &p.ids, &p.keep_id).map_err(refused)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SplitParams {
    id: String,
    #[serde(default)]
    record_ids: Vec<String>,
}

/// `mobile.people.split {id, recordIds}` -> `{newId}` (daemon `people.split`).
pub(crate) fn split(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SplitParams = parse(params)?;
    with(engine, |c| Ok(json!({ "newId": merge::split(c, &p.id, &p.record_ids).map_err(refused)? })))
}

/// `mobile.people.undo {}` -> the undone journal entry (a whole import group is one), or `null`
/// (daemon `people.undo`).
pub(crate) fn undo(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    with(engine, |c| to_json(journal::undo_last(c).map_err(refused)?))
}

/// `mobile.people.journal {limit?}` -> `[entry]`, newest first (daemon `people.journal`).
pub(crate) fn journal(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: LimitParams = parse(params)?;
    with(engine, |c| to_json(journal::recent(c, p.limit.unwrap_or(30)).map_err(refused)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportParams {
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportParams {
    #[serde(default)]
    ids: Option<Vec<String>>,
}

/// `mobile.people.exportVcf {ids?}` -> `{path, name, mime, count}` (daemon `people.export_vcf`):
/// every card (or `ids`') in one vCard file, written into the attachment cache, the one place the
/// share sheet takes a file from (`mobile_share_file`), where its LRU ages it out.
pub(crate) fn export_vcf(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ExportParams = parse(if params.is_null() { json!({}) } else { params })?;
    let text = with(engine, |c| vcard::export(c, p.ids.as_deref()).map_err(refused))?;
    let count = text.lines().filter(|l| l.trim_end() == "BEGIN:VCARD").count();
    let path = crate::export_file::write(engine.attachments().dir(), text.as_bytes()).map_err(internal)?;
    Ok(json!({ "path": path.to_string_lossy(), "name": "contacts.vcf", "mime": "text/vcard", "count": count }))
}

/// `mobile.people.importVcf {text}` -> `{created, linked, skipped}`, one undo (daemon `people.import_vcf`).
pub(crate) fn import_vcf(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ImportParams = parse(params)?;
    with(engine, |c| to_json(vcard::import(c, &p.text).map_err(refused)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn indexed() -> usize {
        INDEXED.with(|n| n.get())
    }

    fn add(e: &Engine, uid: i64, from: &str) {
        e.write(|c| {
            c.execute(
                "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged,
                   has_attachments, message_id, to_json, thread_json)
                 VALUES ('a1', 'INBOX', ?1, 's', '', ?2, ?1, '', 1, 0, 0, ?3, '[{\"name\":\"\",\"address\":\"me@h.io\"}]', '{}')",
                rusqlite::params![uid, from, format!("<m{uid}@x>")],
            )
        })
        .unwrap();
    }

    /// The index of the phone's mail is built once and kept: a repeat call indexes nothing, and
    /// new mail joins it by itself, row by row.
    #[test]
    fn a_repeat_call_reuses_the_index_and_new_mail_joins_it() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        e.write(|c| {
            c.execute(
                "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms) VALUES ('a1', 'me@h.io', 'Me', 'h', 993, 'ssl', 1)",
                [],
            )
        })
        .unwrap();
        add(&e, 1, "anna@x.io");
        add(&e, 2, "bo@b.io");
        let count = |e: &Engine| e.rpc("mobile.people.messages", json!({ "address": "anna@x.io" })).unwrap()["items"].as_array().unwrap().len();
        let start = indexed();
        assert_eq!(count(&e), 1);
        assert_eq!(indexed() - start, 2, "the first call indexes every message");
        assert_eq!(count(&e), 1);
        assert_eq!(e.rpc("mobile.people.senders", json!({})).unwrap()["total"], 2);
        assert_eq!(indexed() - start, 2, "a repeat call indexes nothing");
        add(&e, 3, "anna@x.io");
        assert_eq!(count(&e), 2, "new mail is found");
        assert_eq!(indexed() - start, 3, "only the new message is indexed");
        e.write(|c| c.execute("DELETE FROM messages WHERE uid = 1", [])).unwrap();
        assert_eq!(count(&e), 1, "a removed message leaves the index");
    }
}
