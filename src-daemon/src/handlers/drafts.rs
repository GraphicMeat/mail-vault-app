//! Local-only drafts. Heavy preparation precedes the draft commit lock; all
//! file effects use existing mailbox -> vault -> custody units on workers.
use crate::{
    account_lifecycle::AccountStamp,
    custody,
    handlers::common::{self, blocking, with_mailbox_write},
    ipc::{self, RpcResponse},
    state::DaemonState,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use mailvault_core::{
    app_db::{
        self,
        compose_receipts::{self, Identity, Receipt, Scope},
        drafts as db,
    },
    custody::{cache, entries},
    drafts::{self, Copy, Intent, Location, Record, Save, PREPARED},
    message_store, smtp, vault_files,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, LazyLock, Mutex, Weak},
};
/// Superseded copies a draft may leave behind while they refuse to retire.
/// Newer words keep landing up to here; past it every retirement has failed
/// in a row, and adding another copy per typing pause would fill the disk.
const MAX_STUCK_CLEANUP: usize = 16;
static LOCKS: LazyLock<Mutex<HashMap<(PathBuf, String), Weak<Mutex<()>>>>> =
    LazyLock::new(Default::default);
fn draft_lock(s: &DaemonState, id: &str) -> Arc<Mutex<()>> {
    let mut map = LOCKS.lock().unwrap_or_else(|p| p.into_inner());
    map.retain(|_, v| v.strong_count() > 0);
    let key = (s.app_dir.clone(), id.into());
    if let Some(lock) = map.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    map.insert(key, Arc::downgrade(&lock));
    lock
}
fn load(s: &DaemonState, id: &str) -> Result<Record, String> {
    app_db::with(&s.app_dir, |c| db::load(c, id)).map(|r| r.unwrap_or_else(|| Record::new(id)))
}
fn persist(s: &DaemonState, r: &Record) -> Result<(), String> {
    app_db::with(&s.app_dir, |c| db::save(c, r))
}
fn affected_accounts(r: &Record, requested: Option<&str>, previous: Option<&Location>) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    if let Some(id) = requested { ids.insert(id.to_owned()); }
    if let Some(location) = previous { ids.insert(location.account_id.clone()); }
    for copy in r.current.iter().chain(&r.cleanup) {
        ids.insert(copy.identity.scope.account_id.clone());
    }
    if let Some(pending) = &r.pending {
        ids.insert(pending.copy.identity.scope.account_id.clone());
        ids.insert(pending.prepared.identity.scope.account_id.clone());
    }
    ids
}
fn original_stamps(s: &DaemonState, r: &Record, requested: Option<&str>, previous: Option<&Location>) -> Result<Vec<AccountStamp>, String> {
    affected_accounts(r, requested, previous).into_iter()
        .map(|id| s.account_lifecycle.capture(&id).map_err(|_| "errors.keychainBusy".to_owned()))
        .collect()
}
fn scope_matches(r: &Record, stamps: &[AccountStamp]) -> Result<(), String> {
    let captured: BTreeSet<_> = stamps.iter().map(AccountStamp::id).collect();
    if affected_accounts(r, None, None).iter().all(|id| captured.contains(id.as_str())) {
        Ok(())
    } else {
        Err("draft account changed during preparation; retry".into())
    }
}
fn admit_scoped(s: &DaemonState, r: &Record, stamps: &[AccountStamp]) -> Result<crate::account_lifecycle::LocalCommitPermit, String> {
    scope_matches(r, stamps)?;
    s.account_lifecycle.try_commit(stamps).map_err(|_| "errors.keychainBusy".to_owned())
}
fn account(
    s: &DaemonState,
    id: &str,
    from: &str,
    name: &str,
) -> Result<mailvault_core::imap::ImapConfig, String> {
    let raw = std::fs::read(s.app_dir.join("accounts.json"))
        .map_err(|e| format!("draft account read: {e}"))?;
    let rows: Vec<Value> =
        serde_json::from_slice(&raw).map_err(|e| format!("draft account parse: {e}"))?;
    let mut found = rows.iter().filter(|r| r["id"].as_str() == Some(id));
    let r = found.next().ok_or("draft account missing")?;
    if found.next().is_some() {
        return Err("duplicate draft account".into());
    }
    let email = r["email"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("draft identity missing")?;
    // MIME construction needs no token, password, network, or keychain read.
    serde_json::from_value(json!({"email":email,"imapHost":r["imapHost"].as_str().unwrap_or(""),"name":name,"fromEmail":if from.is_empty(){email}else{from}})).map_err(|e|e.to_string())
}
fn mailbox(s: &DaemonState, id: &str) -> Result<String, String> {
    let raw = custody::with_conn(s, |c| cache::load_mailboxes(c, id))?;
    let stored = raw.as_deref().and_then(mailvault_core::mailbox_policy::parse_cache_entry).unwrap_or_default();
    let list = stored.mailboxes.filter(|l| !l.is_empty()).or(stored.last_known_good).unwrap_or_default();
    Ok(drafts::drafts_mailbox(&Value::Array(list)))
}
/// A draft stays in the folder that holds it, except the fallback one: Gmail
/// has no "Drafts", so a draft there moves to the account's own folder.
fn destination(s: &DaemonState, account: &str, held: Option<&str>) -> Result<String, String> {
    match held {
        Some(folder) if folder != drafts::FALLBACK_MAILBOX => Ok(folder.into()),
        _ => mailbox(s, account),
    }
}
fn scheduled(s: &DaemonState, l: &Location) -> Result<bool, String> {
    app_db::with(&s.app_dir, |c| {
        c.query_row("SELECT EXISTS(SELECT 1 FROM scheduled_sends WHERE account_id=?1 AND mailbox=?2 AND uid=?3)",rusqlite::params![l.account_id,l.mailbox,l.uid],|r|r.get(0)).map_err(|e|e.to_string())
    })
}
struct Inventory {
    root: PathBuf,
    fence: mailvault_core::vault_registry::TargetFence,
    candidates: Vec<message_store::UidArtifact>,
}
fn inventory(s: &Arc<DaemonState>, l: &Location) -> Result<Inventory, String> {
    let (root, fence) = with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        if !root.is_dir() {
            return Err("draft vault unavailable".into());
        }
        Ok((
            root.to_path_buf(),
            s.vault_registry
                .target_fence(root, &l.account_id, &l.mailbox, l.uid)
                .ok_or("draft registry unavailable")?,
        ))
    })?;
    let mut all = message_store::inventory_uid_artifacts(
        &root,
        &l.account_id,
        &l.mailbox,
        &HashSet::from([l.uid]),
        &AtomicBool::new(false),
    )
    .map_err(|e| e.to_string())?;
    Ok(Inventory {
        root,
        fence,
        candidates: all.remove(&l.uid).ok_or("draft inventory unavailable")?,
    })
}
fn checked_bytes(
    s: &DaemonState,
    root: &Path,
    l: &Location,
    i: &Inventory,
) -> Result<Option<Vec<u8>>, String> {
    if !root.is_dir()
        || root != i.root
        || s.vault_registry
            .target_fence(root, &l.account_id, &l.mailbox, l.uid)
            .as_ref()
            != Some(&i.fence)
    {
        return Err("draft storage changed".into());
    }
    probe(s, "copy_read")?;
    let raw =
        message_store::read_uid_candidates(root, &l.account_id, &l.mailbox, l.uid, &i.candidates)
            .map_err(|e| e.to_string())?;
    if raw.iter().skip(1).any(|(_, b)| b != &raw[0].1) {
        return Err("conflicting draft artifacts".into());
    }
    Ok(raw.into_iter().next().map(|(_, b)| b))
}
fn receipt_history(s: &DaemonState, copy: &Copy, retire: bool) -> Result<(), String> {
    app_db::with(&s.app_dir, |c| {
        let proof = Receipt::present(copy.identity.clone());
        let history = compose_receipts::load(c, &copy.identity.scope)?;
        if history.iter().any(|p| p != &proof) {
            return Err("conflicting draft receipt history".into());
        }
        if retire && !history.is_empty() && !compose_receipts::retire(c, &proof)? {
            return Err("draft receipt changed".into());
        }
        Ok(())
    })
}
fn draft_owner(c: &rusqlite::Connection, l: &Location, expected: &Copy) -> Result<(), String> {
    let row = entries::get(c, &l.account_id, &l.mailbox, l.uid)?.ok_or("draft custody missing")?;
    if !drafts::editable(&row)
        || row["message_id"]
            .as_str()
            .and_then(mailvault_core::compose::normalize_message_id)
            .as_deref()
            != Some(&expected.identity.scope.message_id)
    {
        return Err("draft custody changed".into());
    }
    Ok(())
}
fn read_copy(
    s: &Arc<DaemonState>,
    copy: &Copy,
    require_owner: bool,
) -> Result<Option<Vec<u8>>, String> {
    let l = copy.location();
    let i = inventory(s, &l)?;
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        // Read with custody free: the mailbox lock keeps the file as it is.
        let raw = checked_bytes(s, root, &l, &i)?;
        custody::with_conn(s, |c| {
            if require_owner || entries::get(c, &l.account_id, &l.mailbox, l.uid)?.is_some() {
                draft_owner(c, &l, copy)?;
            }
            if let Some(raw) = &raw {
                if !copy.identity.matches_bytes(raw) {
                    return Err("draft bytes changed".into());
                }
            }
            receipt_history(s, copy, false)?;
            Ok(raw)
        })
    })
}
fn adopt(s: &Arc<DaemonState>, r: &mut Record, l: &Location) -> Result<(), String> {
    if scheduled(s, l)? {
        return Err("scheduled ownership is not editable".into());
    }
    if app_db::with(&s.app_dir, |c| db::owner(c, l))?.is_some() {
        return Err("draft location already managed".into());
    }
    let i = inventory(s, l)?;
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        // Read with custody free (the mailbox lock keeps the file as it is);
        // its outcome is judged after the custody checks, in their old order.
        let read = checked_bytes(s, root, l, &i);
        custody::with_conn(s, |c| {
            let row =
                entries::get(c, &l.account_id, &l.mailbox, l.uid)?.ok_or("legacy draft missing")?;
            if !drafts::editable(&row) {
                return Err("not an editable local draft".into());
            }
            let raw = read?.ok_or("draft body missing")?;
            let mid = row["message_id"]
                .as_str()
                .ok_or("legacy draft Message-ID missing")?;
            let proof = Scope::new(&l.account_id, &l.mailbox, l.uid, mid)
                .and_then(|scope| Identity::from_bytes(scope, &raw))
                .ok_or("draft identity mismatch")?;
            let copy = Copy {
                identity: proof,
                entry: row,
            };
            let history = app_db::with(&s.app_dir, |c| {
                compose_receipts::load(c, &copy.identity.scope)
            })?;
            if !history.is_empty() {
                return Err("staged compose ownership is not editable".into());
            }
            r.current = Some(copy);
            persist(s, r)
        })
    })
}
/// The folder is listed before any lock and the candidate confirmed under the
/// mailbox lock with point reads. `install`'s no-clobber store is the exact
/// check: a uid taken since then refuses the save, never overwrites.
fn allocate(s: &Arc<DaemonState>, account: &str, mailbox: &str) -> Result<u32, String> {
    let taken = common::listed_uids(s, account, mailbox);
    probe(s, "allocate_listed")?;
    with_mailbox_write(s, account, mailbox, |root| {
        let mut uid = vault_files::free_local_uid(&taken, 0);
        loop {
            let loc = Location {
                account_id: account.into(),
                mailbox: mailbox.into(),
                uid,
            };
            if !vault_files::held(&s.vault_registry, root, account, mailbox, uid)
                && app_db::with(&s.app_dir, |c| db::owner(c, &loc))?.is_none()
                && custody::with_conn(s, |c| entries::get(c, account, mailbox, uid))?.is_none()
                && !scheduled(s, &loc)?
            {
                return Ok(uid);
            }
            uid = vault_files::free_local_uid(&taken, uid.checked_add(1).ok_or("draft uid exhausted")?);
        }
    })
}
fn prepare_copy(
    s: &Arc<DaemonState>,
    account: &str,
    mailbox: &str,
    uid: u32,
    raw: Vec<u8>,
    flags: &[String],
) -> Result<message_store::Prepared, String> {
    common::with_vault_write(s, |root| {
        vault_files::prepare_store(root, account, mailbox, uid, raw, flags)
    })
}
fn install(
    s: &Arc<DaemonState>,
    id: &str,
    pending: &Intent,
    copy: &Copy,
    prepared: &message_store::Prepared,
    flags: &[String],
) -> Result<(), String> {
    let l = copy.location();
    app_db::handle(&s.app_dir).map_err(|error| error.to_string())?;
    let receipts = compose_receipts::inventory_tuple(&s.app_dir, &l.account_id, &l.mailbox, l.uid)?;
    probe(
        s,
        if copy.entry.is_null() {
            "after_prepared_receipt_inventory"
        } else {
            "after_destination_receipt_inventory"
        },
    )?;
    let i = inventory(s, &l)?;
    let custody_owned = |c: &rusqlite::Connection| -> Result<(), String> {
        if entries::get(c, &l.account_id, &l.mailbox, l.uid)?.is_some() {
            if copy.entry.is_null() {
                return Err("draft preparation custody conflict".into());
            }
            draft_owner(c, &l, copy)?;
        }
        Ok(())
    };
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        if root != prepared.root()
            || message_store::vault_format(root) != prepared.format()
            || prepared.uid() != l.uid
            || !copy.identity.matches_bytes(prepared.raw())
        {
            return Err("draft prepared identity changed".into());
        }
        if scheduled(s, &l)? {
            return Err("scheduled ownership cannot install draft bytes".into());
        }
        custody::with_conn(s, custody_owned)?;
        // The destination is read with custody free (the mailbox lock keeps
        // the file as it is); custody is asked again in the hold that stores.
        let held = checked_bytes(s, root, &l, &i)?;
        // Publication uses the same mailbox -> vault -> custody unit as exact
        // retirement. A physical absence does not override custody or purpose.
        custody::with_conn(s, |c| {
            custody_owned(c)?;
            app_db::with(&s.app_dir, |c| {
                let record = db::load(c, id)?.ok_or("draft intent missing")?;
                if db::owner(c, &l)?.as_deref() != Some(id)
                    || !same_attempt(&record, pending)
                    || (copy.identity != pending.copy.identity
                        && copy.identity != pending.prepared.identity)
                {
                    return Err("draft installation attempt changed".into());
                }
                Ok(())
            })?;
            // The retained private reader performs only a scalar here. The
            // mailbox excludes participating receipt publishers until store.
            let history = receipts.current()?;
            let proof = Receipt::present(copy.identity.clone());
            if history.iter().any(|receipt| receipt != &proof)
                || (held.is_none() && !history.is_empty())
            {
                return Err("draft installation receipt conflict".into());
            }
            if let Some(bytes) = held {
                if !copy.identity.matches_bytes(&bytes) {
                    return Err("draft destination occupied".into());
                }
                return Ok(());
            }
            if !vault_files::store_prepared(
                &s.vault_registry,
                root,
                &l.account_id,
                &l.mailbox,
                prepared,
                flags,
                false,
            )? {
                return Err("draft destination occupied".into());
            }
            Ok(())
        })
    })
}
fn retire(s: &Arc<DaemonState>, copy: &Copy, prepared: bool) -> Result<(), String> {
    let l = copy.location();
    if scheduled(s, &l)? {
        return Err("scheduled ownership cannot retire".into());
    }
    let i = inventory(s, &l)?;
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        // Read with custody free: the mailbox lock keeps the file as it is.
        let raw = checked_bytes(s, root, &l, &i)?;
        custody::with_conn(s, |c| {
            if let Some(row) = entries::get(c, &l.account_id, &l.mailbox, l.uid)? {
                if !drafts::editable(&row)
                    || row["message_id"]
                        .as_str()
                        .and_then(mailvault_core::compose::normalize_message_id)
                        .as_deref()
                        != Some(&copy.identity.scope.message_id)
                {
                    return Err("draft cleanup custody conflict".into());
                }
            }
            if let Some(raw) = raw.as_deref() {
                if !copy.identity.matches_bytes(raw) {
                    return Err("draft cleanup bytes changed".into());
                }
                if !prepared {
                    let proof = Receipt::present(copy.identity.clone());
                    if crate::handlers::compose::retained_local_ownership_resolved_with_conn(
                        c,
                        &proof,
                        Some(raw),
                    )?
                    .is_none()
                    {
                        return Err("draft cleanup ownership changed".into());
                    }
                }
            }
            receipt_history(s, copy, true)?;
            probe(
                s,
                if prepared {
                    "retire_prepared"
                } else {
                    "retire"
                },
            )?;
            let result = vault_files::delete_uid_candidates(
                &s.vault_registry,
                root,
                &l.account_id,
                &l.mailbox,
                l.uid,
                &i.candidates,
            )?;
            if result.failed {
                return Err("draft cleanup incomplete".into());
            }
            entries::remove(c, &l.account_id, &l.mailbox, &[l.uid])?;
            Ok(())
        })
    })
}
fn cleanup(s: &Arc<DaemonState>, r: &mut Record) -> Result<(), String> {
    let copies = r.cleanup.clone();
    for copy in copies {
        let is_prepared = copy.entry.is_null() && copy.identity.scope.mailbox == PREPARED;
        if retire(s, &copy, is_prepared).is_ok() {
            r.cleanup.retain(|c| c.identity != copy.identity);
            persist(s, r)?;
        }
    }
    Ok(())
}
fn finish(
    s: &Arc<DaemonState>,
    r: &mut Record,
    ready: &message_store::Prepared,
) -> Result<(), String> {
    let Some(p) = r.pending.clone() else {
        return Ok(());
    };
    if r.discarded {
        r.cleanup.push(p.copy);
        r.cleanup.push(p.prepared);
        r.pending = None;
        persist(s, r)?;
        return cleanup(s, r);
    }
    if common::vault_root(s)? != p.root {
        return Err("pending draft vault moved".into());
    }
    let raw = read_copy(s, &p.prepared, false)?.ok_or("prepared draft body unavailable")?;
    probe(s, "before_destination")?;
    if !p.copy.identity.matches_bytes(&raw) {
        return Err("prepared draft changed".into());
    }
    install(
        s,
        &r.draft_id,
        &p,
        &p.copy,
        ready,
        &drafts::FLAGS.map(String::from),
    )?;
    probe(s, "after_bytes")?;
    let l = p.copy.location();
    let i = inventory(s, &l)?;
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        let bytes = checked_bytes(s, root, &l, &i)?.ok_or("draft destination missing")?;
        custody::with_conn(s, |c| {
            if !p.copy.identity.matches_bytes(&bytes) {
                return Err("draft destination readback failed".into());
            }
            if let Some(row) = entries::get(c, &l.account_id, &l.mailbox, l.uid)? {
                if !drafts::editable(&row) || row["message_id"] != p.copy.entry["message_id"] {
                    return Err("draft destination custody conflict".into());
                }
            }
            entries::upsert(
                c,
                &l.account_id,
                &l.mailbox,
                std::slice::from_ref(&p.copy.entry),
            )?;
            Ok(())
        })
    })?;
    probe(s, "before_accept")?;
    // Keep destination custody from final proof through the metadata switch.
    let i = inventory(s, &l)?;
    with_mailbox_write(s, &l.account_id, &l.mailbox, |root| {
        let raw = checked_bytes(s, root, &l, &i)?.ok_or("draft destination missing")?;
        custody::with_conn(s, |c| {
            draft_owner(c, &l, &p.copy)?;
            if !p.copy.identity.matches_bytes(&raw) {
                return Err("draft destination changed before acceptance".into());
            }
            let expected = r.clone();
            if !same_attempt(&expected, &p) {
                return Err("draft attempt changed".into());
            }
            if let Some(old) = r.current.take() {
                add_cleanup(r, old);
            }
            add_cleanup(r, p.prepared);
            r.current = Some(p.copy);
            r.revision = p.revision;
            r.request_hash = Some(p.request_hash);
            r.fingerprint = Some(p.fingerprint);
            r.pending = None;
            r.retry = None;
            app_db::with(&s.app_dir, |c| db::save_if(c, &expected, r))
        })
    })?;
    cleanup(s, r)
}
fn same_attempt(record: &Record, pending: &Intent) -> bool {
    !record.discarded
        && record.epoch == pending.epoch
        && record.revision < pending.revision
        && record.pending.as_ref().is_some_and(|now| {
            now.attempt_id == pending.attempt_id
                && now.epoch == pending.epoch
                && now.revision == pending.revision
                && now.request_hash == pending.request_hash
                && now.fingerprint == pending.fingerprint
                && now.copy.identity == pending.copy.identity
                && now.prepared.identity == pending.prepared.identity
                && now.root == pending.root
        })
}

fn add_cleanup(record: &mut Record, copy: Copy) {
    if !record
        .cleanup
        .iter()
        .any(|old| old.identity == copy.identity)
    {
        record.cleanup.push(copy);
    }
}

// A named prepared message or the exact known JMAP backing blob can recover
// the original randomized MIME. Unreadable/foreign content never means absent.
fn pending_raw(s: &Arc<DaemonState>, pending: &Intent) -> Result<Option<Vec<u8>>, String> {
    if common::vault_root(s)? != pending.root {
        return Err("pending draft vault moved".into());
    }
    for copy in [&pending.prepared, &pending.copy] {
        if let Some(raw) = read_copy(s, copy, false)? {
            return Ok(Some(raw));
        }
    }
    common::with_vault_write(s, |root| {
        if root != pending.root {
            return Err("pending draft vault moved".into());
        }
        let id = format!("sha256-{}", pending.prepared.identity.sha256);
        match mailvault_core::jmap_store::blobs::get(root, &id) {
            Ok(raw) if pending.prepared.identity.matches_bytes(&raw) => Ok(Some(raw)),
            Ok(_) => Err("prepared draft backing bytes changed".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    })
}

// Both inventories are made outside draft/mailbox locks. Each absence proof
// transfers to durable cleanup while that scope's mailbox/gate/custody is held.
// The first transfer never clears pending. The second uses a full-attempt CAS.
fn abort_uninstalled(s: &Arc<DaemonState>, id: &str, pending: &Intent) -> Result<(), String> {
    let stage = pending.prepared.location();
    let destination = pending.copy.location();
    let stage_inventory = inventory(s, &stage)?;
    let destination_inventory = inventory(s, &destination)?;
    let lock = draft_lock(s, id);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    with_mailbox_write(s, &stage.account_id, &stage.mailbox, |root| {
        // The file is read before the custody hold; the mailbox lock keeps it.
        if root != pending.root || checked_bytes(s, root, &stage, &stage_inventory)?.is_some() {
            return Err("draft stage absence unresolved".into());
        }
        custody::with_conn(s, |c| {
            if entries::get(c, &stage.account_id, &stage.mailbox, stage.uid)?.is_some() {
                return Err("draft stage absence unresolved".into());
            }
            let expected = load(s, id)?;
            if !same_attempt(&expected, pending) {
                return Err("draft attempt changed".into());
            }
            let mut next = expected.clone();
            add_cleanup(&mut next, pending.prepared.clone());
            receipt_history(s, &pending.prepared, true)?;
            app_db::with(&s.app_dir, |c| db::save_if(c, &expected, &next))
        })
    })?;
    probe(s, "abort_stage_checked")?;
    with_mailbox_write(s, &destination.account_id, &destination.mailbox, |root| {
        let unresolved = || Err("draft destination absence unresolved".into());
        if root != pending.root
            || s.vault_registry
                .target_fence(root, &stage.account_id, &stage.mailbox, stage.uid)
                .as_ref()
                != Some(&stage_inventory.fence)
        {
            return unresolved();
        }
        // Read with custody free; its outcome is judged in the hold, in the
        // checks' old order (after the stage's custody row).
        let read = checked_bytes(s, root, &destination, &destination_inventory);
        custody::with_conn(s, |c| {
            if entries::get(c, &stage.account_id, &stage.mailbox, stage.uid)?.is_some()
                || read?.is_some()
                || entries::get(
                    c,
                    &destination.account_id,
                    &destination.mailbox,
                    destination.uid,
                )?
                .is_some()
            {
                return unresolved();
            }
            let expected = load(s, id)?;
            if !same_attempt(&expected, pending) {
                return Err("draft attempt changed".into());
            }
            let mut next = expected.clone();
            add_cleanup(&mut next, pending.copy.clone());
            next.retry = Some(drafts::RetryConstraint {
                revision: pending.revision,
                request_hash: pending.request_hash.clone(),
                fingerprint: pending.fingerprint.clone(),
            });
            next.epoch = next.epoch.checked_add(1).ok_or("draft attempt exhausted")?;
            next.pending = None;
            receipt_history(s, &pending.copy, true)?;
            app_db::with(&s.app_dir, |c| db::save_if(c, &expected, &next))
        })
    })?;
    Err("draft pre-install attempt aborted; retry complete snapshot".into())
}

fn recover(s: &Arc<DaemonState>, id: &str, original: Option<&[AccountStamp]>) -> Result<(), String> {
    let pending = {
        let lock = draft_lock(s, id);
        let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut r = load(s, id)?;
        if r.discarded {
            if r.cleanup.is_empty() { return Ok(()); }
            let stamps = match original { Some(stamps) => stamps.to_vec(), None => original_stamps(s, &r, None, None)? };
            let _permit = admit_scoped(s, &r, &stamps)?;
            return cleanup(s, &mut r);
        }
        r.pending
    };
    let Some(p) = pending else { return Ok(()) };
    let initial = load(s, id)?;
    let stamps = match original { Some(stamps) => stamps.to_vec(), None => original_stamps(s, &initial, None, None)? };
    // Copy publication requires current local account membership. Terminal
    // cleanup remains independent of account configuration above this branch.
    let _ = account(
        s,
        &p.copy.identity.scope.account_id,
        p.copy.entry["from"]["address"].as_str().unwrap_or(""),
        p.copy.entry["from"]["name"].as_str().unwrap_or(""),
    )?;
    // Restart/retry preparation uses retained vault bytes, outside draft locks.
    let Some(raw) = pending_raw(s, &p)? else {
        let current = load(s, id)?;
        let _permit = admit_scoped(s, &current, &stamps)?;
        return abort_uninstalled(s, id, &p);
    };
    let stage = p.prepared.location();
    let stage_ready = prepare_copy(
        s,
        &stage.account_id,
        &stage.mailbox,
        stage.uid,
        raw.clone(),
        &["seen".into()],
    )?;
    let l = p.copy.location();
    let ready = prepare_copy(
        s,
        &l.account_id,
        &l.mailbox,
        l.uid,
        raw,
        &drafts::FLAGS.map(String::from),
    )?;
    let lock = draft_lock(s, id);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut r = load(s, id)?;
    if r.discarded {
        let _permit = admit_scoped(s, &r, &stamps)?;
        return cleanup(s, &mut r);
    }
    if same_attempt(&r, &p) {
        let _permit = admit_scoped(s, &r, &stamps)?;
        install(s, id, &p, &p.prepared, &stage_ready, &["seen".into()])?;
        finish(s, &mut r, &ready)?;
    }
    Ok(())
}

fn response(record: &Record, disposition: &str) -> Value {
    let pending = record.pending.as_ref().map(|intent| {
        json!({
            "revision": intent.revision,
            "identity": intent.copy.identity,
            "preparedIdentity": intent.prepared.identity,
        })
    });
    let mut value = json!({
        "draftId": record.draft_id,
        "revision": record.revision,
        "disposition": disposition,
        "cleanup": if record.cleanup.is_empty() { "complete" } else { "pending" },
        "current": record.current,
        "pending": pending,
        "cleanupIdentities": record.cleanup.iter().map(|copy| &copy.identity).collect::<Vec<_>>(),
        "discarded": record.discarded,
    });
    if let Some(copy) = &record.current {
        let location = copy.location();
        value["accountId"] = json!(location.account_id);
        value["mailbox"] = json!(location.mailbox);
        value["uid"] = json!(location.uid);
        value["entry"] = copy.entry.clone();
        value["entry"]["draftId"] = json!(record.draft_id);
        value["entry"]["revision"] = json!(record.revision);
    }
    value
}

type Fetched = HashMap<(String, String, u32), Arc<[u8]>>;

/// The messages a draft's attachments come from, read the way the viewer reads
/// them (`raw_message`: the vault, else memory, else the server), readable
/// bytes so the indices match what the window listed. A message only the
/// server holds would otherwise leave the draft without its file. A miss is
/// left to `resolve_attachments`, which omits that file and keeps the words.
async fn fetch_sources(s: &Arc<DaemonState>, r: &Save) -> Fetched {
    let mut fetched = Fetched::new();
    for a in &r.snapshot.attachments {
        let Some(src) = a.source.as_ref().filter(|_| a.content.is_none()) else { continue };
        let key = (src.account_id.clone(), src.mailbox.clone(), src.uid);
        if fetched.contains_key(&key) {
            continue;
        }
        match crate::raw_message::raw_message(s, &key.0, &key.1, key.2, true).await {
            Ok(raw) => {
                fetched.insert(key, raw);
            }
            Err(error) => tracing::warn!("[drafts] attachment source {}/{} uid {}: {error}", key.0, key.1, key.2),
        }
    }
    fetched
}

/// Attachments named by their place in the draft's current copy, and pictures named in the text, get
/// their bytes from it. Any doubt refuses the save, never drops a file: the window then sends the bytes whole.
fn resolve_kept(s: &Arc<DaemonState>, record: &Record, request: &mut Save) -> Result<(), String> {
    let names = std::mem::take(&mut request.snapshot.kept_pictures);
    if names.is_empty() && request.snapshot.attachments.iter().all(|a| a.kept.is_none()) {
        return Ok(());
    }
    let changed = || "draft attachment base changed".to_owned();
    let current = record.current.as_ref().filter(|_| !record.discarded).ok_or_else(changed)?;
    let raw = read_copy(s, current, true)?.ok_or_else(changed)?;
    let kept: Vec<_> = request.snapshot.attachments.iter_mut().filter(|a| a.kept.is_some()).collect();
    let indices: Vec<_> = kept.iter().filter_map(|a| a.kept.as_ref()).map(|k| k.index).collect();
    let bytes = vault_files::attachments_of(&raw, &indices)?;
    for (a, content) in kept.into_iter().zip(bytes) {
        let k = a.kept.take().expect("filtered above");
        let content = content.filter(|c| k.revision == record.revision && c.len() == k.length).ok_or_else(changed)?;
        a.content = Some(content);
    }
    if !names.is_empty() {
        let saved = vault_files::html_of(&raw)?.ok_or_else(changed)?;
        request.snapshot.html = drafts::restore_pictures(&request.snapshot.html, &names, &saved).ok_or_else(changed)?;
    }
    Ok(())
}

fn resolve_attachments(s: &Arc<DaemonState>, r: &mut Save, fetched: &Fetched) -> Result<(), String> {
    let mut sources: HashMap<(String, String, u32), Vec<usize>> = HashMap::new();
    let mut gone = Vec::new();
    for (index, a) in r.snapshot.attachments.iter_mut().enumerate() {
        if let Some(content) = &a.content {
            a.content = Some(STANDARD.encode(STANDARD.decode(content).map_err(|e| e.to_string())?));
        } else {
            let src = a.source.as_ref().ok_or("attachment source missing")?;
            sources
                .entry((src.account_id.clone(), src.mailbox.clone(), src.uid))
                .or_default()
                .push(index);
        }
    }
    for ((account, mailbox, uid), indices) in sources {
        let loc = Location {
            account_id: account,
            mailbox,
            uid,
        };
        // The message it came from may be gone by now. A storage error below
        // is worth a retry; an absent source never comes back, and it does not
        // get to stop the words from saving.
        let raw = match fetched.get(&(loc.account_id.clone(), loc.mailbox.clone(), loc.uid)) {
            Some(raw) => Some(raw.to_vec()),
            None => {
                let i = inventory(s, &loc)?;
                with_mailbox_write(s, &loc.account_id, &loc.mailbox, |root| checked_bytes(s, root, &loc, &i))?
            }
        };
        let requested: Vec<_> = indices
            .iter()
            .map(|i| {
                r.snapshot.attachments[*i]
                    .source
                    .as_ref()
                    .unwrap()
                    .attachment_index
            })
            .collect();
        let mut bytes = raw
            .and_then(|raw| vault_files::attachments_of(&raw, &requested).ok())
            .unwrap_or_default()
            .into_iter();
        for index in indices {
            match bytes.next().flatten() {
                Some(content) => r.snapshot.attachments[index].content = Some(content),
                None => gone.push(index),
            }
        }
    }
    gone.sort_unstable();
    for index in gone.into_iter().rev() {
        let attachment = r.snapshot.attachments.remove(index);
        r.omitted.push(attachment.filename);
    }
    Ok(())
}
/// A newer revision outranks an older attempt that cannot finish: its copies
/// move to cleanup, so one stuck attempt never holds back what was typed since.
/// The attempt at this revision or above stays, since that retry is still its own.
fn abandon_older_pending(s: &Arc<DaemonState>, id: &str, revision: u64, stamps: &[AccountStamp]) -> Result<(), String> {
    let lock = draft_lock(s, id);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut r = load(s, id)?;
    if r.discarded || !r.pending.as_ref().is_some_and(|p| p.revision < revision) {
        return Err("draft pending retry".into());
    }
    let _permit = admit_scoped(s, &r, stamps)?;
    let pending = r.pending.take().expect("checked above");
    add_cleanup(&mut r, pending.copy);
    add_cleanup(&mut r, pending.prepared);
    r.epoch = r.epoch.checked_add(1).ok_or("draft attempt exhausted")?;
    persist(s, &r)
}
fn save(s: &Arc<DaemonState>, mut request: Save, fetched: Fetched) -> Result<Value, String> {
    // A save of this draft is still running: the autosave retries, rather than
    // queue one more waiting save per timed-out request.
    if matches!(draft_lock(s, &request.draft_id).try_lock(), Err(std::sync::TryLockError::WouldBlock)) {
        return Err("draft pending retry".into());
    }
    let original_record = load(s, &request.draft_id)?;
    resolve_kept(s, &original_record, &mut request)?;
    let request_hash = request.request_hash();
    let previous = if original_record.current.is_none() { request.previous_identity.as_ref() } else { None };
    let original = original_stamps(s, &original_record, Some(&request.account_id), previous)?;
    if let Err(error) = recover(s, &request.draft_id, Some(&original)) {
        tracing::warn!("[drafts] older attempt did not recover: {error}");
        abandon_older_pending(s, &request.draft_id, request.revision, &original).map_err(|_| error)?;
    }
    // Retry first reconciles retained bytes, never regenerates the pending MIME.
    {
        let lock = draft_lock(s, &request.draft_id);
        let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut r = load(s, &request.draft_id)?;
        if r.discarded {
            return Err("draft discarded".into());
        }
        if r.pending.is_some() {
            return Err("draft pending retry".into());
        }
        if !r.cleanup.is_empty() {
            let _permit = admit_scoped(s, &r, &original)?;
            cleanup(s, &mut r)?;
        }
        // An aborted higher complete revision remains immutable. A lower save
        // must not reach finish and clear that durable retry constraint.
        if r.retry
            .as_ref()
            .is_some_and(|retry| request.revision < retry.revision)
        {
            return Err("draft higher revision retry pending".into());
        }
        if request.revision < r.revision {
            return Ok(response(&r, "superseded"));
        }
        if request.revision == r.revision {
            if r.request_hash.as_deref() != Some(&request_hash) {
                return Err("draft revision conflict".into());
            }
            if let Some(current) = &r.current {
                read_copy(s, current, true)?.ok_or("draft body missing")?;
            }
            return Ok(response(&r, "unchanged"));
        }
        if r.cleanup.len() >= MAX_STUCK_CLEANUP {
            return Err("draft cleanup pending".into());
        }
    }
    let initial = load(s, &request.draft_id)?;
    let preparation_epoch = initial.epoch;
    let config = account(
        s,
        &request.account_id,
        &request.from_address,
        &request.display_name,
    )?;
    if request.from_address.is_empty() {
        request.from_address = config.email.clone();
    }
    resolve_attachments(s, &mut request, &fetched)?;
    let fingerprint = request.content_hash();
    let raw = smtp::build_local_draft_mime(&config, &request.outgoing()?)?;
    let held = match &initial.current {
        Some(c) => Some(c.location()),
        None => request.previous_identity.clone(),
    };
    let held = held.filter(|l| l.account_id == request.account_id);
    let prepared_mailbox = destination(s, &request.account_id, held.as_ref().map(|l| l.mailbox.as_str()))?;
    let stage_ready = prepare_copy(
        s,
        &request.account_id,
        PREPARED,
        1,
        raw.clone(),
        &["seen".into()],
    )?;
    let destination_ready = prepare_copy(
        s,
        &request.account_id,
        &prepared_mailbox,
        1,
        raw.clone(),
        &drafts::FLAGS.map(String::from),
    )?;
    probe(s, "prepared")?;
    let lock = draft_lock(s, &request.draft_id);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut r = load(s, &request.draft_id)?;
    if r.discarded {
        return Err("draft discarded".into());
    }
    if r.epoch != preparation_epoch {
        return Err("draft preparation attempt changed; retry".into());
    }
    if r.retry
        .as_ref()
        .is_some_and(|retry| request.revision < retry.revision)
    {
        return Err("draft higher revision retry pending".into());
    }
    if r.retry.as_ref().is_some_and(|retry| {
        retry.revision == request.revision
            && (retry.request_hash != request_hash || retry.fingerprint != fingerprint)
    }) {
        return Err("draft revision conflict".into());
    }
    if request.revision < r.revision {
        return Ok(response(&r, "superseded"));
    }
    if request.revision == r.revision {
        if r.request_hash.as_deref() != Some(&request_hash)
            || r.fingerprint.as_deref() != Some(&fingerprint)
        {
            return Err("draft revision conflict".into());
        }
        return Ok(response(&r, "unchanged"));
    }
    if r.pending.is_some() {
        return Err("draft pending retry".into());
    }
    // Current non-secret identity must still be configured after preparation.
    let current_account = account(
        s,
        &request.account_id,
        &request.from_address,
        &request.display_name,
    )?;
    if current_account.email != config.email {
        return Err("draft account changed during preparation".into());
    }
    let _permit = admit_scoped(s, &r, &original)?;
    cleanup(s, &mut r)?;
    if r.cleanup.len() >= MAX_STUCK_CLEANUP {
        return Err("draft cleanup pending".into());
    }
    if r.current.is_none() {
        if let Some(loc) = &request.previous_identity {
            adopt(s, &mut r, loc)?;
        }
    }
    // A current copy that vanished or changed under us is no reason to refuse
    // the new one. It keeps its place until the new one lands, then retires
    // through cleanup, which still refuses to delete bytes it cannot prove.
    if let Some(current) = &r.current {
        if !matches!(read_copy(s, current, true), Ok(Some(_))) {
            tracing::warn!("[drafts] current copy unreadable; saving past it");
        }
    }
    let held = r.current.as_ref().map(Copy::location).filter(|l| l.account_id == request.account_id);
    let target_mailbox = destination(s, &request.account_id, held.as_ref().map(|l| l.mailbox.as_str()))?;
    if target_mailbox == PREPARED {
        return Err("reserved draft preparation mailbox".into());
    }
    if target_mailbox != prepared_mailbox {
        return Err("draft mailbox changed during preparation".into());
    }
    let mid = mailvault_core::maildir::message_id_in(&raw)
        .and_then(|mid| mailvault_core::compose::normalize_message_id(&mid))
        .ok_or("draft Message-ID missing")?;
    let proof = |mailbox: &str, uid| {
        Identity::from_bytes(
            Scope::new(&request.account_id, mailbox, uid, &mid).unwrap(),
            &raw,
        )
        .unwrap()
    };
    // Another draft saving into the same folder can claim the uids picked
    // here before this intent's claim lands; the claim is refused whole
    // (nothing written), and the next free uids are taken instead.
    let mut claims = 0;
    let (uid, stage_uid, intent, prepared) = loop {
        let uid = allocate(s, &request.account_id, &target_mailbox)?;
        let stage_uid = allocate(s, &request.account_id, PREPARED)?;
        let entry = request.row(uid, &mid, &mailvault_core::compose::now_iso());
        let prepared = Copy {
            identity: proof(PREPARED, stage_uid),
            entry: Value::Null,
        };
        let intent = Intent {
            attempt_id: uuid::Uuid::new_v4().to_string(),
            epoch: r.epoch,
            revision: request.revision,
            request_hash: request_hash.clone(),
            fingerprint: fingerprint.clone(),
            copy: Copy {
                identity: proof(&target_mailbox, uid),
                entry,
            },
            prepared: prepared.clone(),
            root: common::vault_root(s)?,
        };
        let before = std::mem::replace(&mut r.pending, Some(intent.clone()));
        probe(s, "before_intent")?;
        match persist(s, &r) {
            Ok(()) => break (uid, stage_uid, intent, prepared),
            Err(e) if e == "draft location already owned" && claims < 2 => {
                claims += 1;
                r.pending = before;
            }
            Err(e) => return Err(e),
        }
    };
    let stage_ready = stage_ready.with_local_uid(stage_uid)?;
    let destination_ready = destination_ready.with_local_uid(uid)?;
    probe(s, "before_prepared_store")?;
    install(
        s,
        &r.draft_id,
        &intent,
        &prepared,
        &stage_ready,
        &["seen".into()],
    )?;
    probe(s, "after_prepared_store")?;
    finish(s, &mut r, &destination_ready)?;
    let mut outcome = response(&r, "saved");
    if !request.omitted.is_empty() {
        outcome["omittedAttachments"] = json!(request.omitted);
    }
    Ok(outcome)
}
fn discard(s: &Arc<DaemonState>, id: &str, through_revision: Option<u64>) -> Result<Value, String> {
    let lock = draft_lock(s, id);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut r = load(s, id)?;
    let newest = r.revision.max(r.pending.as_ref().map_or(0, |p| p.revision))
        .max(r.retry.as_ref().map_or(0, |p| p.revision));
    if !r.discarded && through_revision.is_some_and(|bound| newest > bound) {
        let mut outcome = response(&r, "unchanged");
        outcome["skipped"] = json!(true);
        outcome["reason"] = json!("newer_revision");
        outcome["newerRevision"] = json!(newest);
        outcome["throughRevision"] = json!(through_revision);
        return Ok(outcome);
    }
    if r.discarded && r.cleanup.is_empty() {
        return Ok(json!({"draftId":id,"discarded":true,"cleanup":"complete","cleanupIdentities":[]}));
    }
    let stamps = original_stamps(s, &r, None, None)?;
    let _scoped = if stamps.is_empty() { None } else { Some(admit_scoped(s, &r, &stamps)?) };
    let _unscoped = if stamps.is_empty() {
        Some(s.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?)
    } else { None };
    r.discarded = true;
    if let Some(c) = r.current.take() {
        r.cleanup.push(c);
    }
    if let Some(p) = r.pending.take() {
        r.cleanup.push(p.copy);
        r.cleanup.push(p.prepared);
    }
    persist(s, &r)?;
    cleanup(s, &mut r)?;
    let mut outcome = json!({"draftId":id,"discarded":true,"cleanup":if r.cleanup.is_empty(){"complete"}else{"pending"},"cleanupIdentities":r.cleanup.iter().map(|c|&c.identity).collect::<Vec<_>>()});
    if let Some(bound) = through_revision { outcome["throughRevision"] = json!(bound); }
    Ok(outcome)
}
// A stable id is primary after COW retires its former physical tuple. A tuple
// supplied alongside it is still a checked association, never a historic alias.
fn validate_open_tuple(
    s: &Arc<DaemonState>,
    id: &str,
    record: &Record,
    location: &Location,
) -> Result<(), String> {
    if app_db::with(&s.app_dir, |c| db::owner(c, location))?.as_deref() != Some(id) {
        return Err("draft tuple is not currently associated with this draftId".into());
    }
    let copy = record
        .current
        .iter()
        .chain(&record.cleanup)
        .chain(record.pending.iter().map(|intent| &intent.copy))
        .find(|copy| copy.location() == *location && drafts::editable(&copy.entry))
        .ok_or("draft tuple is not editable")?;
    read_copy(s, copy, false)?.ok_or("draft tuple body missing")?;
    Ok(())
}

fn list_id(
    s: &Arc<DaemonState>,
    id: &str,
    exact: Option<&Location>,
    content: bool,
) -> Result<Value, String> {
    if id.is_empty() || id.len() > 200 {
        return Err("invalid draftId".into());
    }
    let Some(mut record) = app_db::with(&s.app_dir, |c| db::load(c, id))? else {
        return Ok(json!({"drafts":[],"managed":[],"missingBody":true}));
    };
    if let Some(location) = exact {
        validate_open_tuple(s, id, &record, location)?;
    }
    if content && !record.discarded {
        // Recovery failure leaves the accepted copy and pending facts usable.
        let _ = recover(s, id, None);
        record = load(s, id)?;
        if let Some(location) = exact {
            validate_open_tuple(s, id, &record, location)?;
        }
    }
    let mut view = response(&record, "unchanged");
    if record.discarded {
        return Ok(json!({"drafts":[],"managed":[view],"terminal":true,"missingBody":false}));
    }
    if let Some(copy) = &record.current {
        if content {
            let Some(raw) = read_copy(s, copy, true)? else {
                return Ok(json!({"drafts":[],"managed":[view],"missingBody":true}));
            };
            view["eml"] = drafts::reopened_eml(&raw, copy.identity.scope.uid)?;
        }
        return Ok(
            json!({"drafts":[view.clone()],"managed":[response(&record,"unchanged")],"missingBody":false}),
        );
    }
    let pending = record.pending.is_some() || record.retry.is_some();
    Ok(json!({"drafts":[],"managed":[view],"pending":pending,"missingBody":!pending}))
}

fn list(s: &Arc<DaemonState>, params: &Value) -> Result<Value, String> {
    let exact = params
        .get("identity")
        .map(|v| serde_json::from_value::<Location>(v.clone()).map_err(|e| e.to_string()))
        .transpose()?;
    let content = params["includeContent"].as_bool().unwrap_or(false);
    if let Some(value) = params.get("draftId") {
        let id = value.as_str().ok_or("draftId must be a string")?;
        return list_id(s, id, exact.as_ref(), content);
    }
    if content && exact.is_none() {
        return Err("draft content requires exact identity".into());
    }
    let accounts = if let Some(id) = params["accountId"].as_str() {
        vec![id.into()]
    } else {
        crate::handlers::insights::configured_account_ids(&s.app_dir)?
    };
    let mut legacy = vec![];
    for account in accounts {
        let rows = custody::read_account_entries(s, &account)?;
        for (mailbox, row) in rows {
            if !drafts::editable(&row) {
                continue;
            }
            let Some(uid) = entries::uid_of(&row) else {
                continue;
            };
            let l = Location {
                account_id: account.clone(),
                mailbox,
                uid,
            };
            if scheduled(s, &l)? || app_db::with(&s.app_dir, |c| db::owner(c, &l))?.is_some() {
                continue;
            }
            if let Some(scope) = row["message_id"]
                .as_str()
                .and_then(|mid| Scope::new(&l.account_id, &l.mailbox, l.uid, mid))
            {
                if !app_db::with(&s.app_dir, |c| compose_receipts::load(c, &scope))?.is_empty() {
                    continue;
                }
            }
            if content && exact.as_ref() == Some(&l) {
                let id = uuid::Uuid::new_v4().to_string();
                let lock = draft_lock(s, &id);
                let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
                let mut r = Record::new(&id);
                let original = s.account_lifecycle.capture(&l.account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
                let _permit = s.account_lifecycle.try_commit(&[original]).map_err(|_| "errors.keychainBusy".to_owned())?;
                match adopt(s, &mut r, &l) {
                    Ok(()) => {}
                    Err(error) if error == "draft body missing" => {
                        return Ok(json!({"drafts":[],"missingBody":true}))
                    }
                    Err(error) => return Err(error),
                }
            } else {
                legacy.push(json!({
                    "draftId": Value::Null, "revision": 0,
                    "accountId": l.account_id, "mailbox": l.mailbox, "uid": l.uid,
                    "entry": row, "legacy": true, "disposition": "unadopted",
                }));
            }
        }
    }
    let mut records = app_db::with(&s.app_dir, db::all)?;
    let mut selected_id = None;
    if let Some(loc) = &exact {
        selected_id = app_db::with(&s.app_dir, |c| db::owner(c, loc))?;
        if let Some(id) = &selected_id {
            let r = load(s, id)?;
            let actual = r
                .current
                .iter()
                .chain(&r.cleanup)
                .find(|c| c.location() == *loc && drafts::editable(&c.entry));
            if let Some(copy) = actual {
                let raw = read_copy(s, copy, false)?;
                if r.discarded {
                    return Ok(
                        json!({"drafts":[],"managed":[response(&r,"unchanged")],"terminal":true,"missingBody":false}),
                    );
                }
                if raw.is_none() {
                    return Ok(json!({"drafts":[],"missingBody":true}));
                }
            } else if let Some(pending) = r.pending.as_ref().filter(|p| p.copy.location() == *loc) {
                let _ = read_copy(s, &pending.copy, false)?;
                return Ok(
                    json!({"drafts":[],"managed":[response(&r,"unchanged")],"pending":true,"missingBody":false}),
                );
            } else {
                return Err("draft identity is not editable".into());
            }
        }
    }
    let mut out = vec![];
    let mut managed = vec![];
    for r in &mut records {
        if exact.is_some() && selected_id.as_deref() != Some(&r.draft_id) {
            continue;
        }
        if exact.is_none()
            && params["accountId"].as_str().is_some_and(|a| {
                r.current
                    .as_ref()
                    .is_some_and(|c| c.identity.scope.account_id != a)
            })
        {
            continue;
        }
        if content {
            let _ = recover(s, &r.draft_id, None);
            *r = load(s, &r.draft_id)?;
        }
        let mut view = response(r, "unchanged");
        managed.push(view.clone());
        if r.discarded {
            continue;
        }
        if content {
            if let Some(copy) = &r.current {
                let Some(raw) = read_copy(s, copy, true)? else {
                    return Ok(json!({"drafts":[],"missingBody":true}));
                };
                view["eml"] = drafts::reopened_eml(&raw, copy.identity.scope.uid)?;
            }
        }
        if r.current.is_some() {
            out.push(view);
        }
    }
    for candidate in legacy {
        let l:Location=serde_json::from_value(json!({"accountId":candidate["accountId"],"mailbox":candidate["mailbox"],"uid":candidate["uid"]})).map_err(|e|e.to_string())?;
        if exact.as_ref().is_some_and(|exact| exact != &l)
            || app_db::with(&s.app_dir, |c| db::owner(c, &l))?.is_some()
        {
            continue;
        }
        out.push(candidate);
    }
    Ok(
        json!({"drafts":out,"managed":managed,"missingBody":content&&exact.is_some()&&selected_id.is_none()}),
    )
}
pub(crate) async fn route(
    state: &Arc<DaemonState>,
    method: &str,
    params: &Value,
    id: Value,
) -> Option<RpcResponse> {
    if !matches!(method, "drafts.save" | "drafts.discard" | "drafts.list") {
        return None;
    }
    // A supplied condition never degrades to unconditional discard. JS-issued
    // revisions are safe integers; accept zero to fence a delayed first save.
    let through_revision = if method == "drafts.discard" {
        match params.get("throughRevision") {
            None => None,
            Some(value) => match value.as_u64().filter(|v| *v <= 9_007_199_254_740_991) {
                Some(bound) => Some(bound),
                None => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "invalid throughRevision")),
            },
        }
    } else { None };
    let request = if method == "drafts.save" {
        match Save::parse(params.clone()) {
            Ok(r) => Some(r),
            Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, e)),
        }
    } else {
        None
    };
    let fetched = match &request {
        Some(r) => fetch_sources(state, r).await,
        None => Fetched::new(),
    };
    let s = Arc::clone(state);
    let params = params.clone();
    let method = method.to_string();
    let result = blocking(move || match method.as_str() {
        // The window retries a refused save without a word, so this line is
        // the only record of why a later "could not be saved" appeared.
        "drafts.save" => save(&s, request.unwrap(), fetched).inspect_err(|error| tracing::warn!("[drafts] save refused: {error}")),
        "drafts.discard" => params["draftId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("draftId required".into())
            .and_then(|id| discard(&s, id, through_revision)),
        _ => list(&s, &params),
    })
    .await
    .and_then(|r| r);
    Some(common::done(id, result))
}
#[cfg(not(test))]
fn probe(_: &DaemonState, _: &str) -> Result<(), String> {
    Ok(())
}
#[cfg(test)]
fn probe(s: &DaemonState, point: &str) -> Result<(), String> {
    tests::probe(s, point)
}
#[cfg(test)]
mod tests;
