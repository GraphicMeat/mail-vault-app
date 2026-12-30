//! `mobile.transfer.import`: the phone's half of "Set up the mobile app". The page collects the
//! QR frames the desktop shows (it reads only their headers, for progress); here core assembles
//! them, opens the sealed bundle with the user's password ([`decode_phone_bundle`], argon2: the
//! shell already runs every RPC on a blocking thread) and each account becomes a row and a secret
//! through [`accounts::insert_new`], like every other add. No sign-in test: the first sync says
//! whether an account works, through the usual banners (a refused OAuth grant parks it as
//! `needsAuth`, a refused password holds it). Every account of the code that is here afterwards,
//! new or already present, takes the desktop's list position and color; the phone's other
//! accounts follow them.
//!
//! The desktop's settings come along, 1:1 on every import that carries them: the phone is made
//! the desktop as it is now. Its global ones (theme, palette with the Custom colours, swipes, mark
//! as read, ..., and any desktop setting the phone has under the same name, `prefs`) and each
//! account's own (display name, hidden, signature, aliases, picture, notifications, offline window), for
//! every account of the code, added or already here; `desktopSettingsAppliedAt` is when an import
//! last applied them. Every value is checked key by key: one the phone does not take (from a newer
//! desktop, say) is left out, never a failed import. Notifications are never turned on: that needs
//! the system's permission, asked on the phone.
//!
//! The choices the phone keeps only in its shared settings store (`sharedSettings`: keyboard
//! shortcuts, pinned folders, compose, ...) come as `shared` (`apply_shared`).
//!
//! The desktop's account groups come along too (`apply_groups`), as the `accountGroups`
//! preference: the desktop's list in its order, each account of the code in its group.
//!
//! The desktop's tags come along too (`apply_tags`): every tag, and the assignments the code had
//! room for (the newest of each tag and account in turn, core `transfer::phone::tags`), on the
//! accounts of the code that are on the phone afterwards, keyed as desktop keys them (`tags.rs`).
//!
//! The desktop's custom fields, saved views and Auto Tag rules come too (`apply_fields`,
//! `apply_views`, `apply_auto_tags`), each as far as the phone can follow it.
//!
//! Reply: `{ok: true, imported: [email], existing: [email], skipped: [{email, reason}],
//! settingsApplied: bool, tags: null | {tags, assigned}, fields, views, autoTags, groups}` (`settingsApplied`: this import applied
//! the desktop's global settings; `groups`: null when the code carried none, else `{groups, members}`; `tags`: null when the code carried none), or
//! `{ok: false, code}` with `PASSWORD_SHORT` (under 12 characters, nothing tried), `BAD_PASSWORD`
//! (wrong password or a modified code, indistinguishable) or `INVALID` (not a whole MailVault
//! code, or bad params). A skip `reason` is `invalid` (settings the phone cannot use),
//! `no-secret` or `internal` (the secret store refused it).
//!
//! Never logged or put in a reply or error: the password, a frame, the bundle or a secret.

use mailvault_core::app_db::db::in_txn;
use crate::accounts::{self, AccountRow, InsertError};
use crate::db::Engine;
use crate::rpc::RpcError;
use crate::secrets::Credential;
use crate::settings::{self as prefs, put_in};
use mailvault_core::app_db::fields::{self as field_store, Field, GLOBAL};
use mailvault_core::app_db::tags::{self as tag_store, Target};
use mailvault_core::app_db::views::{self as view_store, View};
use mailvault_core::transfer::phone::{
    auto_tags as phone_auto_tags, decode_phone_bundle, hex_color, tags as phone_tags, PhoneAccount, PhoneAiEndpoint, PhoneAuth, PhoneAutoTags, PhoneError, PhoneFields, PhoneGroups, PhoneKind, PhoneSettings, PhoneTags,
    PhoneViews, MAX_FRAMES, MAX_FRAME_CHARS, MIN_PASSWORD_CHARS,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use zeroize::Zeroizing;

/// The camera reads every frame many times; the page sends each once, but a few repeats are fine.
const MAX_FRAME_TEXTS: usize = MAX_FRAMES * 4;

fn refused(code: &str, message: &str) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

/// The params, read by hand: serde's errors quote the offending value, which here is the password
/// or a piece of the sealed bundle. Every error names the field only.
fn read_params(params: &mut Value) -> Result<(Vec<String>, Zeroizing<String>), &'static str> {
    let obj = params.as_object_mut().ok_or("params must be an object")?;
    // Taken, not cloned: no second copy of the password stays in `params`.
    let password = match obj.get_mut("password") {
        Some(Value::String(s)) => Zeroizing::new(std::mem::take(s)),
        _ => return Err("password must be a string"),
    };
    let Some(Value::Array(items)) = obj.get("frames") else {
        return Err("frames must be a list of strings");
    };
    if items.len() > MAX_FRAME_TEXTS {
        return Err("too many frames");
    }
    let mut frames = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::String(s) if s.len() <= MAX_FRAME_CHARS => frames.push(s.clone()),
            _ => return Err("frames must be a list of strings"),
        }
    }
    Ok((frames, password))
}

pub(crate) fn import(engine: &Engine, mut params: Value) -> Result<Value, RpcError> {
    let (frames, password) = match read_params(&mut params) {
        Ok(p) => p,
        Err(m) => return Ok(refused("INVALID", m)),
    };
    // Core enforces the floor on sealing only; a short password never reaches argon2 here either.
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Ok(refused("PASSWORD_SHORT", "the password has fewer than 12 characters"));
    }
    let mut bundle = match decode_phone_bundle(&password, &frames) {
        Ok(b) => b,
        Err(PhoneError::Password) => return Ok(refused("PASSWORD_SHORT", "the password has fewer than 12 characters")),
        Err(PhoneError::BadPassword) => return Ok(refused("BAD_PASSWORD", "the password does not open this code")),
        // Core's text names the problem, never the data.
        Err(e @ (PhoneError::Invalid(_) | PhoneError::Frame(_))) => return Ok(refused("INVALID", &e.to_string())),
    };
    drop(password);
    // Lessons off on a computer that never started them: it is older than they are, nobody stopped
    // them. The phone's own switch stays.
    if bundle.lessons.as_ref().and_then(|l| l.started_at).is_none() {
        if let Some(shared) = bundle.settings.as_mut().and_then(|s| s.shared.as_mut()) {
            shared.remove("tipMessages");
        }
    }

    let mut imported = Vec::new();
    let mut existing = Vec::new();
    let mut skipped = Vec::new();
    // The same address twice in one code: once one copy is here (imported or already present),
    // a later copy is "existing". A skipped copy does not count, so a later usable one still gets
    // in; a skipped address is named once.
    let mut here = HashSet::new();
    let mut named_skipped = HashSet::new();
    // Each bundle account now here (new or already present): its desktop position, account id
    // and color. By id: SQLite's NOCASE folds ASCII only, so an address with a non-ASCII capital
    // would not match its lowercase key.
    let mut placed: Vec<(u64, String, Option<String>)> = Vec::new();
    // Every account of the code on the phone now (its id), added or already here: each takes the
    // desktop's own settings.
    let mut ours: Vec<(String, &PhoneAccount)> = Vec::new();
    for (i, acct) in bundle.accounts.iter().enumerate() {
        let desktop = (acct.order.map_or(i as u64, u64::from), acct.color.as_deref().and_then(hex_color));
        let email = acct.email.trim().to_string();
        let key = email.to_lowercase();
        if here.contains(&key) {
            existing.push(email);
            continue;
        }
        let skip = |skipped: &mut Vec<Value>, named: &mut HashSet<String>, email: String, reason: &str| {
            if named.insert(email.to_lowercase()) {
                skipped.push(json!({ "email": email, "reason": reason }));
            }
        };
        let (row, cred) = match to_row(acct, &email) {
            Ok(r) => r,
            Err(reason) => {
                skip(&mut skipped, &mut named_skipped, email, reason);
                continue;
            }
        };
        if let Some(id) = account_with(engine, &email)? {
            here.insert(key.clone());
            ours.push((id.clone(), acct));
            placed.push((desktop.0, id, desktop.1));
            existing.push(email);
            continue;
        }
        match accounts::insert_new(engine, &row, &cred, |_, _| Ok(())) {
            Ok(id) => {
                here.insert(key.clone());
                ours.push((id.clone(), acct));
                placed.push((desktop.0, id, desktop.1));
                imported.push(email);
            }
            Err(InsertError::Duplicate) => {
                here.insert(key.clone());
                if let Some(id) = account_with(engine, &email)? {
                    ours.push((id.clone(), acct));
                    placed.push((desktop.0, id, desktop.1));
                }
                existing.push(email);
            }
            Err(InsertError::Secret(_)) => skip(&mut skipped, &mut named_skipped, email, "internal"),
            Err(InsertError::Db(e)) => return Err(RpcError::Internal(e)),
        }
    }
    // A skipped copy whose address a later copy brought in is not skipped after all.
    skipped.retain(|s| !s["email"].as_str().is_some_and(|e| here.contains(&e.to_lowercase())));
    if !placed.is_empty() {
        place(engine, placed)?;
    }
    let settings_applied = apply_settings(engine, &ours, bundle.settings.as_ref())?;
    if let Some(s) = &bundle.settings {
        apply_stores(engine, s);
    }
    if settings_applied {
        // The search index settings may have come with them.
        crate::search::wake(engine.shared());
    }
    let tags = bundle.tags.as_ref().map(|t| apply_tags(engine, &here, t));
    let (fields, field_ids) = match bundle.fields.as_ref().map(|f| apply_fields(engine, &here, f)) {
        Some((reply, ids)) => (Some(reply), ids),
        None => (None, HashMap::new()),
    };
    let views = bundle.views.as_ref().map(|v| apply_views(engine, &here, v, &field_ids));
    let auto_tags = bundle.auto_tags.as_ref().map(|a| apply_auto_tags(engine, a));
    let groups = bundle.groups.as_ref().map(|g| apply_groups(engine, &ours, g));
    // The desktop's website Premium: `{adopted}` (and the address when not taken), never the id.
    let billing = bundle.billing.as_ref().map(|b| crate::premium::adopt_from_desktop(engine, b));
    // Its lessons, after the settings (both write the shared settings). Never fails the import.
    if let Some(Err(e)) = bundle.lessons.as_ref().map(|l| crate::lifecycle::import_lessons(engine, l)) {
        engine.shared().log(&format!("[transfer] lessons not imported: {e:?}"));
    }
    Ok(json!({
        "ok": true, "imported": imported, "existing": existing, "skipped": skipped, "settingsApplied": settings_applied,
        "tags": tags, "fields": fields, "views": views, "autoTags": auto_tags, "groups": groups, "billing": billing,
    }))
}

/// The desktop's tags (`tags.rs`): every tag (one already here by name, case ignored, is kept
/// as it is), and each assignment of an account of this code that is on the phone now (`here`:
/// lowercased addresses), by the desktop's key. A desktop uid key goes to IMAP accounts only.
/// Never fails the import: a store that cannot be written is logged and answers `null` counts.
/// Answers `{tags, assigned}`: tags in the code, assignments it applied (already there included).
fn apply_tags(engine: &Engine, here: &HashSet<String>, block: &PhoneTags) -> Value {
    let shared = engine.shared();
    let mut targets: Vec<(u32, Vec<Target>)> = Vec::new();
    for tagged in &block.assigned {
        if !here.contains(&tagged.email.trim().to_lowercase()) {
            continue;
        }
        let account = engine
            .read(|c| {
                c.query_row("SELECT id, kind FROM accounts WHERE email = ?1 COLLATE NOCASE", [tagged.email.trim()], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()
            })
            .ok()
            .flatten();
        let Some((id, kind)) = account else { continue };
        let kind = match kind.as_str() {
            "graph" => PhoneKind::Graph,
            "jmap" => PhoneKind::Jmap,
            _ => PhoneKind::Imap,
        };
        let keys = phone_tags::keys_for(kind, tagged);
        targets.push((tagged.tag, keys.into_iter().map(|msg_key| Target { account_id: id.clone(), msg_key }).collect()));
    }
    let applied = shared.app_db.with(|c| {
        let mut ids = Vec::with_capacity(block.list.len());
        for tag in &block.list {
            let name: String = tag.name.trim().chars().take(crate::tags::MAX_NAME_CHARS).collect();
            if name.is_empty() {
                ids.push(None);
                continue;
            }
            ids.push(Some(tag_store::ensure(c, &name, &hex_color(&tag.color).unwrap_or_default())?.id));
        }
        let mut assigned = 0;
        for (index, list) in &targets {
            if let Some(Some(tag_id)) = ids.get(*index as usize) {
                assigned += tag_store::assign(c, tag_id, list)?;
            }
        }
        Ok(json!({ "tags": ids.iter().flatten().count(), "assigned": assigned }))
    });
    applied.unwrap_or_else(|e| {
        shared.log(&format!("[transfer] tags not imported: {e}"));
        json!({ "tags": null, "assigned": null })
    })
}

/// The phone account (`id`, kind) of an address of this code that is on the phone now (`here`).
fn phone_account(engine: &Engine, here: &HashSet<String>, email: &str) -> Option<(String, PhoneKind)> {
    if !here.contains(&email.trim().to_lowercase()) {
        return None;
    }
    let (id, kind) = engine
        .read(|c| {
            c.query_row("SELECT id, kind FROM accounts WHERE email = ?1 COLLATE NOCASE", [email.trim()], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()
        })
        .ok()
        .flatten()?;
    let kind = match kind.as_str() {
        "graph" => PhoneKind::Graph,
        "jmap" => PhoneKind::Jmap,
        _ => PhoneKind::Imap,
    };
    Some((id, kind))
}

/// The desktop's custom fields (`fields.rs`): every shared field and every field of an account of
/// this code that is on the phone now, under the desktop's id (a saved view names it); a field
/// the phone already has under that id is updated, one its scope already has by name is kept as
/// it is (the desktop's is mapped onto it). Then each value that fits its field, by the desktop's
/// key (a desktop uid key on IMAP accounts only). A field or value the phone would refuse is left
/// out. Never fails the import: a store that cannot be written is logged and answers `null`
/// counts. Answers `({fields, values}, desktop field id -> phone field id)`.
fn apply_fields(engine: &Engine, here: &HashSet<String>, block: &PhoneFields) -> (Value, HashMap<String, String>) {
    let shared = engine.shared();
    let mut wanted: Vec<Option<Field>> = Vec::with_capacity(block.list.len());
    let mut accounts: HashMap<String, Option<(String, PhoneKind)>> = HashMap::new();
    let mut account_of = |email: &str| accounts.entry(email.trim().to_lowercase()).or_insert_with(|| phone_account(engine, here, email)).clone();
    for f in &block.list {
        let scope = match &f.email {
            None => Some(GLOBAL.to_string()),
            Some(email) => account_of(email).map(|(id, _)| id),
        };
        let field = scope.and_then(|scope| {
            crate::fields::sanitized(Field { id: f.id.clone(), scope, name: f.name.clone(), kind: f.kind.clone(), options: f.options.clone(), position: 0 })
        });
        wanted.push(field);
    }
    let mut values: Vec<(usize, String, Vec<(String, Value)>)> = Vec::new();
    for group in &block.values {
        let Some((id, kind)) = account_of(&group.email) else { continue };
        let keyed = group
            .values
            .iter()
            .filter(|(k, _)| !k.trim().is_empty() && (kind == PhoneKind::Imap || !mailvault_core::app_db::identity::is_uid_fallback(k.trim())))
            .map(|(k, v)| (k.trim().to_string(), v.clone()))
            .collect();
        values.push((group.field as usize, id, keyed));
    }
    let mut mapped: HashMap<String, String> = HashMap::new();
    let applied = shared.app_db.with(|c| in_txn(c, || {
        // Index in the block -> the phone's field.
        let mut placed: Vec<Option<Field>> = Vec::with_capacity(wanted.len());
        for field in &wanted {
            let Some(field) = field else {
                placed.push(None);
                continue;
            };
            let same_name = field_store::list_all(c)?
                .into_iter()
                .find(|f| f.scope == field.scope && f.name.to_lowercase() == field.name.to_lowercase() && f.id != field.id);
            // The phone has a field of that name in that scope already: the desktop's maps onto it.
            // Else the desktop's is made, or updated when the phone has it by id.
            let kept = match same_name {
                Some(existing) => Some(existing),
                None => field_store::save(c, field).ok(),
            };
            if let Some(kept) = &kept {
                mapped.insert(field.id.clone(), kept.id.clone());
            }
            placed.push(kept);
        }
        let mut count = 0;
        for (index, account, list) in &values {
            let Some(Some(field)) = placed.get(*index) else { continue };
            if field.scope != GLOBAL && &field.scope != account {
                continue;
            }
            for (key, value) in list {
                if let Ok(Some(value)) = crate::fields::value_for(field, value) {
                    field_store::set_value(c, account, key, &field.id, Some(&value))?;
                    count += 1;
                }
            }
        }
        Ok(json!({ "fields": placed.iter().flatten().count(), "values": count }))
    }));
    let reply = applied.unwrap_or_else(|e| {
        shared.log(&format!("[transfer] fields not imported: {e}"));
        mapped.clear();
        json!({ "fields": null, "values": null })
    });
    (reply, mapped)
}

/// The desktop's saved views (`views.rs`), under the desktop's ids (one the phone has by id is
/// replaced): each whose accounts (by address) are all on the phone now from this code (`here`),
/// whose tags (by name) the phone has, and whose field conditions name a field the phone has
/// (`field_ids`: desktop id -> phone id, from [`apply_fields`]). Any other is left out whole:
/// dropping a condition would widen the view. A desktop whose starters were seeded makes the
/// phone's list the desktop's (the phone never seeds them after). No Premium cap: an import
/// brings every view. Never fails the import. Answers `{views}`: views applied.
fn apply_views(engine: &Engine, here: &HashSet<String>, block: &PhoneViews, field_ids: &HashMap<String, String>) -> Value {
    let shared = engine.shared();
    let mut accounts: HashMap<String, Option<String>> = HashMap::new();
    let mut wanted: Vec<(View, Vec<String>)> = Vec::new();
    'views: for v in &block.list {
        let mut ids = Vec::with_capacity(v.def.accounts.len());
        for email in &v.def.accounts {
            let id = accounts.entry(email.trim().to_lowercase()).or_insert_with(|| phone_account(engine, here, email).map(|(id, _)| id)).clone();
            match id {
                Some(id) => ids.push(id),
                None => continue 'views,
            }
        }
        let mut def = v.def.clone();
        def.accounts = ids;
        let view = View { id: v.id.clone(), name: v.name.clone(), icon: v.icon.clone(), position: 0, builtin: v.builtin.clone(), def };
        let Ok(view) = crate::views::checked(view) else { continue };
        wanted.push((view, v.def.tags.clone()));
    }
    let applied = shared.app_db.with(|c| in_txn(c, || {
        if block.seeded && !view_store::seeded(c) {
            view_store::mark_seeded(c)?;
        }
        let mut count = 0;
        let mut saved: Vec<String> = Vec::new();
        'each: for (mut view, tag_names) in wanted {
            let Some(tag_ids) = tag_store::ids_by_names(c, &tag_names)?.into_iter().collect::<Option<Vec<_>>>() else { continue };
            view.def.tags = tag_ids;
            for filter in &mut view.def.fields {
                match field_ids.get(&filter.field_id) {
                    Some(id) => filter.field_id = id.clone(),
                    None if field_store::get(c, &filter.field_id)?.is_some() => {}
                    None => continue 'each,
                }
            }
            if view_store::save(c, &view).is_ok() {
                saved.push(view.id.clone());
                count += 1;
            }
        }
        // The desktop's list, 1:1: a starter it does not have (it deleted it) goes, and its views
        // take its order; a view the phone has that the code lacks follows them as it was.
        let code_ids: HashSet<&str> = block.list.iter().map(|v| v.id.as_str()).collect();
        let now = view_store::list(c)?;
        if block.seeded {
            for v in now.iter().filter(|v| v.builtin.is_some() && !code_ids.contains(v.id.as_str())) {
                view_store::delete(c, &v.id)?;
            }
        }
        let rest = view_store::list(c)?.into_iter().map(|v| v.id).filter(|id| !saved.contains(id));
        let order: Vec<String> = saved.iter().cloned().chain(rest).collect();
        view_store::reorder(c, &order)?;
        Ok(json!({ "views": count }))
    }));
    applied.unwrap_or_else(|e| {
        shared.log(&format!("[transfer] views not imported: {e}"));
        json!({ "views": null })
    })
}

/// The desktop's Auto Tag rules (`auto_tags.rs`), under the desktop's ids (one the phone has by id
/// is updated): each whose tag (by name) the phone has. An enabled rule is turned on as of now on
/// a phone that did not have it, so it never reaches back over mail already here; the endpoint it
/// was allowed to use comes as its provider (the phone runs it only when that is the phone's
/// endpoint too), but never the permission to send mail there (`allowRemote` arrives off unless
/// the phone gave it for that endpoint already): nothing leaves the phone until its owner says so
/// on the phone. Never fails the import. Answers `{autoTags}`: rules applied.
pub(crate) fn apply_auto_tags(engine: &Engine, block: &PhoneAutoTags) -> Value {
    let shared = engine.shared();
    let applied = shared.app_db.with(|c| in_txn(c, || {
        let mut count = 0;
        for r in &block.list {
            let Some(Some(tag_id)) = tag_store::ids_by_names(c, std::slice::from_ref(&r.tag))?.into_iter().next() else { continue };
            let provider = phone_auto_tags::provider_of(r.endpoint.as_ref());
            // Sending mail to an endpoint is the phone owner's yes, given on the phone: a code
            // (anyone's QR) never grants it. A rule the phone has already keeps the phone's own
            // answer while it names the same endpoint; any other arrives with it off, the
            // endpoint kept as its provider so the phone's toggle confirms exactly that one.
            let allow_remote = r.allow_remote
                && mailvault_core::app_db::auto_tags::get(c, &r.id)?.is_some_and(|had| had.allow_remote && had.provider == provider);
            let draft = mailvault_core::app_db::auto_tags::RuleDraft {
                name: r.name.clone(),
                instruction: r.instruction.clone(),
                constraints: r.constraints.clone(),
                tag_id,
                inbox_action: r.inbox_action,
                min_confidence: r.min_confidence.clamp(0.0, 1.0),
                allow_remote,
                provider,
                enabled: r.enabled,
            };
            if mailvault_core::app_db::auto_tags::put(c, &r.id, draft).is_ok() {
                count += 1;
            }
        }
        Ok(json!({ "autoTags": count }))
    }));
    crate::auto_tags::wake(shared);
    applied.unwrap_or_else(|e| {
        shared.log(&format!("[transfer] auto-tag rules not imported: {e}"));
        json!({ "autoTags": null })
    })
}

/// The desktop's account groups (`groups.rs`) into the phone's `accountGroups` preference, 1:1:
/// the desktop's list replaces the phone's (order, colour, icon, fold), each account of the code
/// (`ours`) goes to the group the code names or out of every group, and an account the code does
/// not carry keeps its group while the list still has one of that name (any case). Never fails
/// the import. Answers `{groups, members}`: groups in the list, members of the code applied.
fn apply_groups(engine: &Engine, ours: &[(String, &PhoneAccount)], block: &PhoneGroups) -> Value {
    let list: Vec<Value> = block.list.iter().map(|g| serde_json::to_value(g).unwrap_or(Value::Null)).filter(Value::is_object).collect();
    let by_key: HashMap<String, &str> = block.list.iter().map(|g| (g.name.to_lowercase(), g.name.as_str())).collect();
    let code_ids: HashSet<&str> = ours.iter().map(|(id, _)| id.as_str()).collect();
    let applied = engine.write(|c| {
        let kept = match prefs::get_in(c, "accountGroups")?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) {
            Some(Value::Object(mut o)) => match o.remove("members") {
                Some(Value::Object(m)) => m,
                _ => serde_json::Map::new(),
            },
            _ => serde_json::Map::new(),
        };
        let mut members = serde_json::Map::new();
        for (id, name) in kept {
            if code_ids.contains(id.as_str()) {
                continue;
            }
            if let Some(name) = name.as_str().and_then(|n| by_key.get(&n.to_lowercase())) {
                members.insert(id, json!(name));
            }
        }
        let mut applied = 0;
        for m in &block.members {
            let Some(name) = block.list.get(m.group as usize).map(|g| g.name.as_str()) else { continue };
            let Some((id, _)) = ours.iter().find(|(_, a)| a.email.trim().eq_ignore_ascii_case(m.email.trim())) else { continue };
            members.insert(id.clone(), json!(name));
            applied += 1;
        }
        let value = json!({ "list": list, "members": members });
        if let Some(stored) = prefs::pref("accountGroups").and_then(|(kind, _)| prefs::encode(kind, &value)) {
            put_in(c, "accountGroups", &stored)?;
        }
        Ok(json!({ "groups": list.len(), "members": applied }))
    });
    applied.unwrap_or_else(|e| {
        engine.shared().log(&format!("[transfer] groups not imported: {e}"));
        json!({ "groups": null, "members": null })
    })
}

/// One write: each account's own settings (every account of the code, `ours`), and the desktop's
/// global ones, on every import that carries them: the phone is made the desktop as it is now.
/// Answers whether the global ones were applied.
fn apply_settings(engine: &Engine, ours: &[(String, &PhoneAccount)], global: Option<&PhoneSettings>) -> Result<bool, RpcError> {
    engine
        .write(|c| {
            for (id, acct) in ours {
                crate::account_settings::apply_import(c, id, &acct.display_name, acct.hidden, acct.settings.as_ref())?;
            }
            let Some(global) = global else { return Ok(false) };
            apply_global(c, global)?;
            if let Some(shared) = &global.shared {
                apply_shared(c, ours, shared)?;
            }
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
            put_in(c, prefs::DESKTOP_SETTINGS_APPLIED_AT, &now.to_string())?;
            Ok(true)
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

/// What the settings carry for stores outside mobile.db: the AI endpoint's key, with an endpoint the
/// phone takes, and the saved contacts. A store that refuses is logged, never the import's failure.
fn apply_stores(engine: &Engine, s: &PhoneSettings) {
    if let Some(ai) = &s.ai_endpoint {
        let key = ai.key.as_deref().map(str::trim).filter(|k| !k.is_empty());
        if let (Some(key), Some(_)) = (key, phone_endpoint(ai)) {
            if engine.secrets().set(crate::ai::KEY_ID, key).is_err() {
                engine.shared().log("[transfer] the secret store refused the AI key");
            }
        }
    }
    if let Some(text) = &s.contacts {
        if let Err(e) = crate::people::import_text(engine, text) {
            engine.shared().log(&format!("[transfer] contacts not imported: {e}"));
        }
    }
}

/// The endpoint's URL, or none for a loopback one: that is the desktop's own computer.
fn phone_endpoint(ai: &PhoneAiEndpoint) -> Option<&str> {
    ai.endpoint_url.as_deref().map(str::trim).filter(|url| !url.is_empty() && !mailvault_core::ai::endpoint_is_on_device(url))
}

/// The desktop's folder colour picks (`{ "<address>|<path>": "#rrggbb" }`) as the phone keeps them
/// (`{ "<account id>|<path>": "#rrggbb" }`), for every account on the phone `accounts` lists as
/// `(id, email)`, those this import added and those already here: only a six digit hex colour,
/// kept lowercase. `kept` are the picks the phone already holds; they stay unless the desktop
/// picked the same folder. The map is cut to what the phone stores ([`FOLDER_COLORS_MAX_BYTES`]),
/// the desktop's picks first, so a big map keeps the picks that fit instead of none.
fn phone_folder_colors(picks: &Value, accounts: &[(String, String)], kept: serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    let mut mapped = serde_json::Map::new();
    let Some(picks) = picks.as_object() else { return kept };
    for (key, color) in picks {
        let Some((address, path)) = key.split_once('|') else { continue };
        let Some(color) = color.as_str().filter(|c| c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())) else { continue };
        if path.is_empty() {
            continue;
        }
        if let Some((id, _)) = accounts.iter().find(|(_, email)| email.eq_ignore_ascii_case(address)) {
            mapped.insert(format!("{id}|{path}"), json!(color.to_ascii_lowercase()));
        }
    }
    let mut out = serde_json::Map::new();
    let mut bytes = 2; // the braces
    for (key, color) in mapped {
        let add = Value::String(key.clone()).to_string().len() + color.to_string().len() + 2; // `"key":"color",`, escapes counted
        if bytes + add > crate::settings::FOLDER_COLORS_MAX_BYTES {
            break;
        }
        bytes += add;
        out.insert(key, color);
    }
    for (key, color) in kept {
        if out.contains_key(&key) {
            continue;
        }
        let add = Value::String(key.clone()).to_string().len() + color.to_string().len() + 2;
        if bytes + add > crate::settings::FOLDER_COLORS_MAX_BYTES {
            break;
        }
        bytes += add;
        out.insert(key, color);
    }
    out
}

/// A desktop swipe as the phone has it ([`crate::settings::SWIPES`]).
pub(crate) fn phone_swipe(desktop: &str) -> &'static str {
    match desktop {
        "toggleRead" => "toggleRead",
        "delete" => "delete",
        "flag" => "flag",
        "star" => "star",
        "archive" => "archive",
        "move" => "move",
        "snooze" => "snooze",
        _ => "none",
    }
}

/// The viewer bar the phone takes from the desktop's reader quick actions: each desktop action as
/// the phone has it (star is flag, the read pair its toggle, every delete delete), once, in the
/// desktop's order, at most the four the bar holds. The page's `fromDesktop` (quickActions.js)
/// maps the desktop presets the same way.
pub(crate) fn phone_reader_actions(desktop: &[String]) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    for a in desktop {
        let phone = match a.as_str() {
            "toggleRead" | "markRead" | "markUnread" => "toggleRead",
            "star" | "unstar" => "flag",
            "move" => "move",
            "delete" | "deleteServer" | "deleteEverywhere" => "delete",
            "spam" => "spam",
            "snooze" => "snooze",
            "reply" => "reply",
            "replyAll" => "replyAll",
            "forward" => "forward",
            _ => continue,
        };
        if !out.contains(&phone) {
            out.push(phone);
        }
    }
    out.truncate(4);
    out
}

/// Desktop settings the generic `prefs` map never sets: each has its own mapping here (account
/// ids, the phone's vocabulary, the loopback check), or is the phone's own (`fetchMode`: its
/// Premium check and clean-up are `mobile.prefs.set`'s).
const PREFS_NOT_PASSED: &[&str] = &[
    "folderIconColors", "quickActions", "quickActionsReader", "templates", "importantSenders", "accountGroups", "customPalette", "notificationSound", "logVerbosity",
    "fetchMode",
];

/// What a shared choice holds, so a value of another shape never reaches the page.
#[derive(Clone, Copy, PartialEq)]
enum Shape {
    Bool,
    Number,
    Text,
    List,
    Object,
    /// An object by account: the desktop's address, here the phone's id.
    ByAccount,
}

/// The shared choices (`sharedSettings`, src/preview/storage.js `SHARED_SETTINGS`) a desktop import
/// sets. The rest are the phone's own: pane sizes, open folders, what was seen or dismissed.
const SHARED_FROM_DESKTOP: &[(&str, Shape)] = &[
    ("customCategories", Shape::List),
    ("defaultSignatureEnabled", Shape::Bool),
    ("undoSendEnabled", Shape::Bool),
    ("undoSendDelay", Shape::Number),
    ("autoSaveDrafts", Shape::Bool),
    ("autoSaveInterval", Shape::Number),
    ("spellcheckEnabled", Shape::Bool),
    ("composeContextVisible", Shape::Bool),
    ("socialExport", Shape::Object),
    ("listTimelineVisible", Shape::Bool),
    ("viewOverrides", Shape::Object),
    ("viewNotifications", Shape::Object),
    ("insightsPreferences", Shape::Object),
    ("threadReaderLayout", Shape::Text),
    ("emailRowHighlight", Shape::Text),
    ("viewsSectionCollapsed", Shape::Bool),
    ("keyboardShortcuts", Shape::Object),
    ("keyboardShortcutsEnabled", Shape::Bool),
    ("tipMessages", Shape::Bool),
    ("transferHoverEnabled", Shape::Bool),
    ("viewFoldersOpen", Shape::Object),
    ("recentSearchesCollapsed", Shape::Bool),
    ("searchOperatorsHintSeen", Shape::Bool),
    ("notesHiddenAccounts", Shape::ByAccount),
    ("foldedAccounts", Shape::ByAccount),
    ("pinnedFolders", Shape::ByAccount),
    ("hideViewMailByMailbox", Shape::ByAccount),
    ("hideViewMailByAccount", Shape::ByAccount),
    ("expandedFolders", Shape::ByAccount),
];

/// All Inboxes' key in `foldedAccounts`, beside the account ids.
const UNIFIED: &str = "__unified";

/// The desktop's shared choices over the phone's: each it names is set, or cleared when null (the
/// desktop's default). In a map by account the code's accounts (`ours`) take the desktop's entries
/// and the phone's other accounts keep theirs. Everything else in the store stays.
fn apply_shared(c: &Connection, ours: &[(String, &PhoneAccount)], shared: &serde_json::Map<String, Value>) -> rusqlite::Result<()> {
    let mut store = match prefs::get_in(c, prefs::SHARED_SETTINGS)?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) {
        Some(Value::Object(o)) => o,
        _ => serde_json::Map::new(),
    };
    for (key, shape) in SHARED_FROM_DESKTOP {
        let Some(value) = shared.get(*key) else { continue };
        let fits = match shape {
            _ if value.is_null() => true,
            Shape::Bool => value.is_boolean(),
            Shape::Number => value.is_number(),
            Shape::Text => value.is_string(),
            Shape::List => value.is_array(),
            Shape::Object | Shape::ByAccount => value.is_object(),
        };
        if !fits {
            continue;
        }
        let value = if *shape == Shape::ByAccount {
            let mut map = match store.remove(*key) {
                Some(Value::Object(o)) => o,
                _ => serde_json::Map::new(),
            };
            map.retain(|id, _| id != UNIFIED && !ours.iter().any(|(o, _)| o == id));
            for (address, v) in value.as_object().into_iter().flatten() {
                let id = if address == UNIFIED { Some(UNIFIED) } else { id_by_address(ours.iter().map(|(id, a)| (id.as_str(), a.email.as_str())), address) };
                if let Some(id) = id {
                    map.insert(id.to_string(), v.clone());
                }
            }
            if map.is_empty() { Value::Null } else { Value::Object(map) }
        } else {
            value.clone()
        };
        if value.is_null() {
            store.remove(*key);
        } else {
            store.insert((*key).to_string(), value);
        }
    }
    apply_own_data(c, ours, shared, &mut store)?;
    put_in(c, prefs::SHARED_SETTINGS, &Value::Object(store).to_string())
}

/// The most bookmarks the page keeps (src/shared/keep.js `MAX_KEPT`).
const MAX_BOOKMARKS: usize = 20;
/// Where the stand-in uids of bookmarks from another device start: past every uid mail here gets.
const ELSEWHERE_UID: u64 = 4_000_000_000;

/// The desktop's bookmarks and histories beside the phone's own, which stay; its From last used,
/// its last Focus length and scene (a session running here goes on) and privacy mode, which a code
/// turns on and never off. Each page store is kept whole as the page writes it, `{state, version}`.
fn apply_own_data(c: &Connection, ours: &[(String, &PhoneAccount)], shared: &serde_json::Map<String, Value>, store: &mut serde_json::Map<String, Value>) -> rusqlite::Result<()> {
    let id_of = |v: &Value| v["email"].as_str().and_then(|email| id_by_address(ours.iter().map(|(id, a)| (id.as_str(), a.email.as_str())), email)).map(str::to_string);
    fn state<'a>(store: &'a mut serde_json::Map<String, Value>, name: &str) -> &'a mut Value {
        let slot = store.entry(name).or_insert(Value::Null);
        if !slot["state"].is_object() {
            *slot = json!({ "state": {}, "version": 0 });
        }
        &mut slot["state"]
    }

    if let Some(marks) = shared.get("bookmarks").and_then(Value::as_array).filter(|m| !m.is_empty()) {
        let state = state(store, "mailvault-keep");
        let mut items = state["items"].as_array().cloned().unwrap_or_default();
        let mut marks: Vec<&Value> = marks.iter().filter(|m| m["mailbox"].is_string() && m["uid"].is_u64() && m["keptAt"].is_number()).collect();
        marks.sort_by(|a, b| b["keptAt"].as_f64().partial_cmp(&a["keptAt"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
        for mark in marks {
            if items.len() >= MAX_BOOKMARKS {
                break;
            }
            let Some(id) = id_of(mark) else { continue };
            let message_id = mark["messageId"].as_str().filter(|m| !m.trim().is_empty());
            // A uid is the server's on IMAP at both ends, else each device's own: the page finds
            // that message by its Message-ID.
            let same_uids = ours.iter().any(|(o, a)| *o == id && a.kind == PhoneKind::Imap)
                && c.query_row("SELECT kind FROM accounts WHERE id = ?1", [&id], |r| r.get::<_, String>(0)).optional()?.as_deref() == Some("imap");
            let here = |i: &Value| {
                i["accountId"] == json!(id)
                    && ((message_id.is_some() && i["messageId"].as_str() == message_id) || (same_uids && i["mailbox"] == mark["mailbox"] && i["uid"] == mark["uid"]))
            };
            if items.iter().any(here) || (!same_uids && message_id.is_none()) {
                continue;
            }
            let mut item = json!({
                "accountId": id, "mailbox": mark["mailbox"], "uid": mark["uid"], "keptAt": mark["keptAt"], "messageId": message_id,
                "subject": mark["subject"], "sender": mark["sender"],
            });
            if !same_uids {
                let next = items.iter().filter_map(|i| i["uid"].as_u64()).filter(|u| *u >= ELSEWHERE_UID).max().map_or(ELSEWHERE_UID, |u| u + 1);
                item["uid"] = json!(next);
                item["elsewhere"] = json!(true);
            }
            items.push(item);
        }
        state["items"] = json!(items);
    }
    if let Some(focus) = shared.get("focus").filter(|f| f.is_object()) {
        let state = state(store, "mailvault-focus");
        if let Some(min) = focus["durationMin"].as_u64().filter(|m| (1..=480).contains(m)) {
            state["durationMin"] = json!(min);
        }
        if focus["scene"].is_string() {
            state["scene"] = focus["scene"].clone();
        }
    }
    if shared.get("privacyMode") == Some(&json!(true)) {
        state(store, "mailvault-privacy")["enabled"] = json!(true);
    }
    if let Some(last) = shared.get("lastComposeIdentity").filter(|l| l["address"].is_string()) {
        if let Some(id) = id_of(last) {
            store.insert("lastComposeIdentity".into(), json!({ "accountId": id, "address": last["address"] }));
        }
    }

    // The desktop's first, then the phone's, each once, up to what the store takes.
    let limit = prefs::get_in(c, "searchHistoryLimit")?.and_then(|n| n.parse::<usize>().ok()).unwrap_or(20).min(500);
    for (key, kind, max) in [("searchHistory", prefs::Kind::SearchHistory, limit), ("filterUsageHistory", prefs::Kind::FilterUsageHistory, 1000)] {
        let Some(desk) = shared.get(key).and_then(Value::as_array).filter(|d| !d.is_empty()) else { continue };
        let phone = prefs::get_in(c, key)?.and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok()).unwrap_or_default();
        let mut seen = HashSet::new();
        let mut all: Vec<&Value> = desk.iter().chain(&phone).filter(|e| prefs::encode(kind, &json!([e])).is_some() && seen.insert(e.to_string())).collect();
        if key == "filterUsageHistory" {
            all.sort_by_key(|e| std::cmp::Reverse(e["timestamp"].as_u64()));
        }
        all.truncate(max);
        if let Some(stored) = prefs::encode(kind, &json!(all)) {
            put_in(c, key, &stored)?;
        }
    }
    Ok(())
}

fn id_by_address<'a>(mut accounts: impl Iterator<Item = (&'a str, &'a str)>, address: &str) -> Option<&'a str> {
    accounts.find(|(_, email)| email.trim().eq_ignore_ascii_case(address.trim())).map(|(id, _)| id)
}

/// The desktop's quick actions with every scope that names an account (by address, the second
/// element of its key, src/utils/quickActions.js `quickActionScopeKey`) under the phone's id; a
/// scope of an account the phone does not have is left out.
fn phone_quick_actions(desktop: &Value, accounts: &[(String, String)]) -> Value {
    let mut out = desktop.clone();
    for path in ["/overrides", "/styleLinks/overrides"] {
        let Some(Value::Object(scopes)) = out.pointer_mut(path) else { continue };
        for (key, config) in std::mem::take(scopes) {
            let Ok(Value::Array(mut scope)) = serde_json::from_str::<Value>(&key) else { continue };
            let address = scope.get(1).and_then(Value::as_str).map(str::to_string);
            if let Some(address) = address {
                let Some(id) = id_by_address(accounts.iter().map(|(id, email)| (id.as_str(), email.as_str())), &address) else { continue };
                scope[1] = json!(id);
            }
            scopes.insert(Value::Array(scope).to_string(), config);
        }
    }
    out
}

/// The desktop's global settings into the phone's preference rows, each through its own check.
/// First the generic `prefs` (a desktop setting the phone has under the same name), then the
/// typed ones, which win.
fn apply_global(c: &Connection, s: &PhoneSettings) -> rusqlite::Result<()> {
    let mut values: Vec<(&str, Value)> = Vec::new();
    for (key, v) in s.prefs.iter().flatten() {
        if key.starts_with("ai") || PREFS_NOT_PASSED.contains(&key.as_str()) {
            continue;
        }
        if let Some((kind, _)) = prefs::pref(key) {
            if let Some(stored) = prefs::encode(kind, v) {
                put_in(c, key, &stored)?;
            }
        }
    }
    if let Some(p) = &s.custom_palette {
        values.push(("customPalette", p.clone()));
    }
    let mut text = |key: &'static str, v: &Option<String>| {
        if let Some(v) = v {
            values.push((key, json!(v)));
        }
    };
    text("theme", &s.theme);
    text("palette", &s.palette);
    text("markAsReadMode", &s.mark_as_read_mode);
    text("afterDeleteSelect", &s.after_delete_select);
    text("dateFormat", &s.date_format);
    text("customDateFormat", &s.custom_date_format);
    text("timeFormat", &s.time_format);
    text("emailViewerTheme", &s.email_viewer_theme);
    text("threadMode", &s.thread_mode);
    text("threadSortOrder", &s.thread_sort_order);
    // A Google font not downloaded here draws in the fallback; a font of that computer is left out.
    text("appFont", &s.app_font);
    text("listDensity", &s.list_density);
    text("folderIconStyle", &s.folder_icon_style);
    text("signatureDisplay", &s.signature_display);
    text("actionButtonDisplay", &s.action_button_display);
    text("badgeMode", &s.badge_mode);
    text("viewStyle", &s.view_style);
    text("appIcon", &s.app_icon);
    if let Some(v) = s.text_scale {
        values.push(("textScale", json!(v)));
    }
    if let Some(v) = s.list_preview_lines {
        values.push(("listPreviewLines", json!(v)));
    }
    // The phone plays the system's sound or none: any desktop sound is a sound.
    if let Some(v) = &s.notification_sound {
        values.push(("notificationSound", json!(v != "none")));
    }
    if let Some(v) = &s.swipe_left_action {
        values.push(("swipeLeftAction", json!(phone_swipe(v))));
    }
    if let Some(v) = &s.swipe_right_action {
        values.push(("swipeRightAction", json!(phone_swipe(v))));
    }
    for (key, v) in [("markAsReadDelay", s.mark_as_read_delay), ("sendDelay", s.send_delay)] {
        if let Some(v) = v {
            values.push((key, json!(v)));
        }
    }
    for (key, v) in [
        ("confirmBeforeDelete", s.confirm_before_delete),
        ("autoSaveDrafts", s.auto_save_drafts),
        ("attachmentReminder", s.attachment_reminder),
        ("holdExternalContent", s.hold_external_content),
        ("linkSafetyEnabled", s.link_safety_enabled),
        ("linkSafetyClickConfirm", s.link_safety_click_confirm),
        ("trackerBlockingEnabled", s.tracker_blocking_enabled),
        ("gravatarEnabled", s.gravatar_enabled),
        ("trackpadSwipeEnabled", s.trackpad_swipe_enabled),
        ("refreshOnLaunch", s.refresh_on_launch),
        ("autoDownloadAttachments", s.auto_download_attachments),
        ("afterDeleteSameAccount", s.after_delete_same_account),
        ("badgeEnabled", s.badge_enabled),
        ("searchIndexBodies", s.search_index_bodies),
        ("searchIndexAttachments", s.search_index_attachments),
    ] {
        if let Some(v) = v {
            values.push((key, json!(v)));
        }
    }
    if let Some(list) = &s.important_senders {
        values.push(("importantSenders", json!(list.iter().map(|e| json!({ "match": e.matches, "throughQuietHours": e.through_quiet_hours })).collect::<Vec<_>>())));
    }
    // A desktop bar of only actions the phone lacks leaves the phone's own bar, not an empty one.
    if let Some(bar) = s.quick_actions_reader.as_deref().map(phone_reader_actions).filter(|b| !b.is_empty()) {
        values.push(("quickActionsReader", json!(bar)));
    }
    // Folder colour picks arrive keyed by the account's address; they become the phone's own
    // account ids, for every account on the phone (the ones this import added and the ones already
    // here), on top of the picks the phone already holds.
    let mut st = c.prepare("SELECT id, email FROM accounts")?;
    let accounts = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    if let Some(picks) = s.folder_icon_colors.as_ref() {
        let kept = match prefs::get_in(c, "folderIconColors")?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) {
            Some(Value::Object(o)) => o,
            _ => serde_json::Map::new(),
        };
        let picks = phone_folder_colors(picks, &accounts, kept);
        if !picks.is_empty() {
            values.push(("folderIconColors", Value::Object(picks)));
        }
    }
    // The row wheel and selection bar, as the desktop keeps them (the page normalizes).
    if let Some(q) = &s.quick_actions {
        values.push(("quickActions", phone_quick_actions(q, &accounts)));
    }
    if let Some(ai) = &s.ai_endpoint {
        if let Some(url) = phone_endpoint(ai) {
            values.push(("aiEndpointUrl", json!(url)));
            if let Some(m) = &ai.endpoint_model {
                values.push(("aiEndpointModel", json!(m.trim())));
            }
            for (key, v) in [("aiEnabled", ai.enabled), ("aiSkipPreview", ai.skip_preview)] {
                if let Some(v) = v {
                    values.push((key, json!(v)));
                }
            }
        }
    }
    if let Some(list) = &s.templates {
        values.push(("templates", json!(list.iter().map(|t| json!({ "name": t.name, "body": t.body })).collect::<Vec<_>>())));
    }
    for (key, v) in values {
        if let Some((kind, _)) = prefs::pref(key) {
            if let Some(stored) = prefs::encode(kind, &v) {
                put_in(c, key, &stored)?;
            }
        }
    }
    if let Some(l) = s.language.as_deref().filter(|l| prefs::LANGUAGES.contains(l)) {
        put_in(c, prefs::LANGUAGE, l)?;
    }
    if let Some(p) = s.notification_preview {
        put_in(c, prefs::NOTIFICATION_PREVIEW, if p { "true" } else { "false" })?;
    }
    Ok(())
}

/// The id of the account already here under `email` (matched as `email_taken` does), if any.
fn account_with(engine: &Engine, email: &str) -> Result<Option<String>, RpcError> {
    engine
        .read(|c| c.query_row("SELECT id FROM accounts WHERE email = ?1 COLLATE NOCASE", [email], |r| r.get(0)).optional())
        .map_err(|e| RpcError::Internal(e.to_string()))
}

/// The desktop's look on the phone: the bundle's accounts (by id) take the desktop's order and
/// colors (an account without a color keeps its own), every other account follows them in the
/// order it had. One write.
fn place(engine: &Engine, mut placed: Vec<(u64, String, Option<String>)>) -> Result<(), RpcError> {
    placed.sort_by_key(|p| p.0);
    engine
        .write(|c| {
            let mut st = c.prepare(&format!("SELECT id FROM accounts ORDER BY {}", accounts::LIST_ORDER))?;
            let rest = st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            let mut pos = 0i64;
            for (_, id, color) in &placed {
                c.execute("UPDATE accounts SET sort_order = ?1, color = COALESCE(?2, color) WHERE id = ?3", rusqlite::params![pos, color, id])?;
                pos += 1;
            }
            let ours: HashSet<&str> = placed.iter().map(|p| p.1.as_str()).collect();
            for id in rest.iter().filter(|id| !ours.contains(id.as_str())) {
                c.execute("UPDATE accounts SET sort_order = ?1 WHERE id = ?2", rusqlite::params![pos, id])?;
                pos += 1;
            }
            // An order set on the phone (Customize Sidebar) would hide the one just taken.
            c.execute("DELETE FROM settings WHERE key = 'accountOrder'", [])?;
            Ok(())
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

/// A bundle account as the row and secret every add path stores, or why the phone cannot use it.
/// The bundle speaks the engine's vocabulary already; this checks it, since a code is input.
fn to_row<'a>(a: &'a PhoneAccount, email: &str) -> Result<(AccountRow, Credential), &'static str> {
    // A plain user name signs in to IMAP; every other kind is known by its address.
    if !(accounts::is_address(email) || a.kind == PhoneKind::Imap && accounts::is_login(email)) {
        return Err("invalid");
    }
    let nonblank = |s: &Option<String>| s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // Borrowed, never copied: the one copy is the one the credential holds.
    let secret = |s: &'a Option<String>| s.as_deref().filter(|s| !s.is_empty());

    let cred = match a.auth {
        PhoneAuth::Password | PhoneAuth::Bearer => Credential::from_password(secret(&a.password).ok_or("no-secret")?),
        PhoneAuth::OAuth2 => {
            Credential { refresh: Some(secret(&a.refresh).ok_or("no-secret")?.to_string()), client_id: nonblank(&a.client_id), ..Credential::default() }
        }
    };
    let mut row = match a.kind {
        PhoneKind::Imap => {
            let host = nonblank(&a.imap_host).ok_or("invalid")?;
            let security = nonblank(&a.security).unwrap_or_else(|| "ssl".into());
            if !matches!(security.as_str(), "ssl" | "starttls" | "none") {
                return Err("invalid");
            }
            let mut row = AccountRow::password(email, &host, a.imap_port.filter(|p| *p > 0).unwrap_or(993), &security);
            // No SMTP server on the computer: none here either (sending then says so), never a guess.
            if let Some(smtp) = nonblank(&a.smtp_host) {
                let smtp_security = nonblank(&a.smtp_security).unwrap_or_else(|| "ssl".into());
                if !matches!(smtp_security.as_str(), "ssl" | "starttls") {
                    return Err("invalid");
                }
                let default_port = if smtp_security == "ssl" { 465 } else { 587 };
                row.smtp_host = Some(smtp);
                row.smtp_port = Some(a.smtp_port.filter(|p| *p > 0).unwrap_or(default_port));
                row.smtp_security = Some(smtp_security);
            }
            match a.auth {
                PhoneAuth::Password => {}
                PhoneAuth::OAuth2 => {
                    let provider = nonblank(&a.provider).ok_or("invalid")?;
                    if provider != "google" && provider != "microsoft" {
                        return Err("invalid");
                    }
                    row.auth = "oauth2".into();
                    row.provider = Some(provider);
                }
                PhoneAuth::Bearer => return Err("invalid"),
            }
            row
        }
        PhoneKind::Graph => {
            if a.auth != PhoneAuth::OAuth2 || nonblank(&a.provider).as_deref() != Some("microsoft") {
                return Err("invalid");
            }
            // Graph needs no host; the column is required, so it holds Outlook's IMAP, unused (as a
            // Microsoft sign-in stores it).
            let mut row = AccountRow::password(email, "outlook.office365.com", 993, "ssl");
            row.kind = "graph".into();
            row.auth = "oauth2".into();
            row.provider = Some("microsoft".into());
            row
        }
        PhoneKind::Jmap => {
            let auth = match a.auth {
                PhoneAuth::Password => "password",
                PhoneAuth::Bearer => "bearer",
                PhoneAuth::OAuth2 => return Err("invalid"),
            };
            // The add form's own check: https only, no user name or password in the URL.
            let url = crate::backend::jmap::session_url(&nonblank(&a.jmap_url).ok_or("invalid")?).map_err(|_| "invalid")?;
            let (host, port) = crate::backend::jmap::host_port(&url);
            let mut row = AccountRow::password(email, &host, port, "ssl");
            row.kind = "jmap".into();
            row.auth = auth.into();
            row.jmap_url = Some(url.to_string());
            row.login = nonblank(&a.login);
            row
        }
    };
    let name = a.display_name.trim();
    row.display_name = if name.is_empty() { email.to_string() } else { name.to_string() };
    Ok((row, cred))
}
