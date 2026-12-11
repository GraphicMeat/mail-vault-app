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
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::people::store::{self, NewPerson, Patch, Sort};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// A store error: `E_NOT_FOUND: ...` is the caller's, anything else ours.
fn refused(e: String) -> RpcError {
    if e.starts_with("E_NOT_FOUND") { RpcError::Invalid("no such person".into()) } else { RpcError::Internal(e) }
}

/// One people call at a time: core's store opens its file in exclusive mode, so a second
/// connection would be refused rather than wait.
static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn with<T>(engine: &Engine, f: impl FnOnce(&Connection) -> Result<T, RpcError>) -> Result<T, RpcError> {
    let _turn = crate::db::lock(&ONE_AT_A_TIME);
    let dir = engine.shared().data_dir().ok_or_else(|| internal("no data directory"))?;
    let conn = mailvault_core::custody::db::open(dir).map_err(internal)?;
    f(&conn)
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
