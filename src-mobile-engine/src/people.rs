//! `mobile.people.*`: desktop's Contacts workspace (components/contacts/, daemon `people.*`) on the
//! phone. The people store is core's (`people::store`, the `person`,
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
//! which desktop keeps from its vault; the phone keeps `message_addr` in mobile.db, beside its mail
//! (written with each message row, `contacts::v10_to_v11`), and reads it here ([`MAIL`]).
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::people::store::{self, NewPerson, Patch, Sort};
use mailvault_core::people::{correspondence as corr, dedupe, journal, merge, message_addr, review, senders, vcard};
use rusqlite::Connection;
use serde::Deserialize;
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

/// The people store, per engine: its connection (core opens its file in exclusive mode, so a
/// second connection would be refused rather than wait), kept open, with mobile.db attached; the
/// lock is one people call at a time.
#[derive(Default)]
pub(crate) struct People {
    conn: std::sync::Mutex<Option<Connection>>,
}

/// The phone's mail as core's people queries read it, on the people connection: `message_addr` is
/// mobile.db's, and `header_cache` is the list rows (core reads only a message's subject and
/// whether it is list mail, which sync's `automated` stands for). TEMP views shadow custody's own
/// tables of those names (empty on the phone).
const MAIL: &str = "
CREATE TEMP VIEW message_addr AS SELECT * FROM mail.message_addr;
CREATE TEMP VIEW header_cache AS
  SELECT account_id, folder AS mailbox_path, uid, date_ms AS sort_ms, 0 AS updated_ms,
         json_object('subject', subject,
                     'listUnsubscribe', CASE WHEN json_valid(thread_json) AND json_extract(thread_json, '$.automated') = 1 THEN 1 END) AS header_json
    FROM mail.messages WHERE COALESCE(local_deleted, 0) = 0;";

fn open_conn(engine: &Engine) -> Result<Connection, RpcError> {
    let dir = engine.shared().data_dir().ok_or_else(|| internal("no data directory"))?;
    let conn = mailvault_core::custody::db::open(dir).map_err(internal)?;
    // A read of the mail waits out a checkpoint rather than fail.
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(internal)?;
    // mobile.db is attached without custody's exclusive lock (core sets it for the connection),
    // so the engine's own connections keep writing it. Custody keeps its own: it entered WAL in
    // exclusive mode, which a later NORMAL does not undo.
    conn.execute_batch("PRAGMA locking_mode = NORMAL;").map_err(internal)?;
    conn.execute("ATTACH DATABASE ?1 AS mail", [dir.join(crate::db::DB_FILE).to_string_lossy()]).map_err(internal)?;
    conn.execute_batch(MAIL).map_err(internal)?;
    Ok(conn)
}

fn with<T>(engine: &Engine, f: impl FnOnce(&Connection) -> Result<T, RpcError>) -> Result<T, RpcError> {
    let mut conn = crate::db::lock(&engine.shared().people.conn);
    if conn.is_none() {
        *conn = Some(open_conn(engine)?);
    }
    f(conn.as_ref().expect("opened above"))
}

/// The address book's addresses for the compose pickers (`contacts::offered`).
pub(crate) fn book(engine: &Engine) -> Result<Vec<mailvault_core::people::seen::Entry>, RpcError> {
    with(engine, |c| mailvault_core::people::seen::book(c).map_err(internal))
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
    /// `name` (none), `total` or `last`, as the daemon's.
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

pub(crate) fn list(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ListParams = parse(params)?;
    with(engine, |c| {
        let sort = Sort::parse(p.sort.as_deref().unwrap_or_default());
        let (people, total) =
            store::list(c, p.query.as_deref(), p.vip_only, sort, p.limit.unwrap_or(200).min(500), p.offset).map_err(refused)?;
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

/// `f` over the people store with the phone's mail ([`MAIL`]), and the user's own addresses.
fn with_mail<T>(engine: &Engine, f: impl FnOnce(&Connection, &[String]) -> Result<T, RpcError>) -> Result<T, RpcError> {
    let own = engine.shared().read(own_in).map_err(internal)?;
    with(engine, |c| f(c, &own))
}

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

/// Every saved contact as one vCard text, empty with none.
pub(crate) fn export_text(engine: &Engine) -> Result<String, RpcError> {
    with(engine, |c| vcard::export(c, None).map_err(refused))
}

/// The desktop's saved contacts from a set-up code: a card already here is linked, never doubled.
pub(crate) fn import_text(engine: &Engine, text: &str) -> Result<(), RpcError> {
    with(engine, |c| vcard::import(c, text).map(drop).map_err(refused))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// The people connection keeps custody exclusive and reads mobile.db shared.
    #[test]
    fn custody_stays_exclusive_and_the_mail_is_attached_shared() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let mode = |schema: &str| with(&e, |c| c.query_row(&format!("PRAGMA {schema}.locking_mode"), [], |r| r.get::<_, String>(0)).map_err(internal)).unwrap();
        assert_eq!(mode("main").to_lowercase(), "exclusive");
        assert_eq!(mode("mail").to_lowercase(), "normal");
        e.rpc("mobile.people.senders", json!({})).unwrap();
        e.set_setting("probe", "1").unwrap();
    }
}
