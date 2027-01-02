//! Root-based bodies of the maildir / attachment-cache / repair-input Tauri
//! commands (spec 2026-09-14 §3, plan Task 2.2). Moved verbatim from
//! `src-tauri/src/main.rs` apart from two authorized behaviour changes:
//! `store` writes the new name with `fsx::write_atomic` before removing a
//! differently-named old file (was: remove-then-plain-write), and every
//! uid-from-filename parse that fed a listing or a bulk delete now uses
//! `maildir::vault_filename_uid` instead of `split(':').next().parse()`
//! (oddity 5) — `find_by_uid`'s own prefix rule is unchanged, since `store`
//! still has to find a legacy-named straggler to replace.
use crate::filename_safety::{fs_safe, safe_leaf};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::fsx::{mark_from_internet, write_atomic};
use crate::maildir::{self, vault_filename_uid};
use crate::vault_registry::VaultRegistry;
use crate::vault_eml::{
    collect_attachment_parts, is_real_attachment, parse_eml_bytes, parse_eml_bytes_light,
    parse_flags_from_filename, part_filename, read_light_at, walk_mime_parts_light, LightEmail,
    ParsedEmail,
};

/// The write gate a whole-vault walker takes around each individual file's
/// write or delete, so the walk never holds the daemon's vault gate for its
/// whole duration. The ONLY production implementation is the daemon's
/// `handlers::common::with_vault_write` (wrapped per file at the call site in
/// `src-daemon/src/handlers/vault_files.rs`); everything else is a test
/// closure. Named so that a future caller cannot pass a silent no-op —
/// `|work| work()` compiles and would quietly un-gate a vault-wide walk
/// (Task 2.8 review M4).
pub type VaultGate<'a> = &'a dyn Fn(&mut dyn FnMut() -> Result<(), String>) -> Result<(), String>;

// ── Paths and filenames ──────────────────────────────────────────────────────

/// True when `account_id` is exactly one ordinary path component, so joining
/// it under `Maildir` cannot climb out: not empty, `.` or `..`, and no `/`,
/// `\` or NUL (nor, on Windows, `:`, which carries a drive prefix like `C:`).
/// Raw email addresses (`@`, `.`, `+`) and UUIDs pass.
pub fn is_plain_account_id(account_id: &str) -> bool {
    !account_id.is_empty()
        && account_id != "."
        && account_id != ".."
        && !account_id.contains(['/', '\\', '\0'])
        && !(cfg!(windows) && account_id.contains(':'))
}

/// `{maildir}/{account_id}`, where `maildir` is `{root}/Maildir`: always a
/// direct child of it. A plain id is joined unchanged, because a legacy,
/// pre-migration account directory is keyed by the raw email address
/// (`migrate_email_dirs` reads it `@` and all) and sanitizing it would point
/// at the wrong directory. Anything else (`..`, `a/b`, `C:`) is neutralised:
/// `vault_dir_name` strips the separators and the `_` prefix keeps `..` and
/// the empty id from staying special.
pub fn account_dir(maildir: &Path, account_id: &str) -> PathBuf {
    if is_plain_account_id(account_id) {
        maildir.join(account_id)
    } else {
        maildir.join(format!("_{}", crate::vault_dir::vault_dir_name(account_id)))
    }
}

/// `{root}/Maildir/{account_id}/{vault_dir_name(mailbox)}/cur`. Containment
/// in `{root}/Maildir` holds by construction (see `account_dir`); callers need
/// not sanitize `account_id` first.
pub fn cur_path(root: &Path, account_id: &str, mailbox: &str) -> PathBuf {
    crate::message_store::mailbox_dir(root, account_id, mailbox).join("cur")
}

pub(crate) use crate::maildir::flag_letter;
pub use crate::maildir::build_maildir_filename;

/// Delete every vault file of the mailbox whose uid is in `uids`. One
/// directory pass — the per-uid `find_by_uid` rescans the whole directory
/// each call, which is quadratic over a bulk selection. The registry drops
/// the uids whose files went; a failed removal leaves the disk uncertain, so
/// the mailbox is invalidated instead. A uid's JMAP record goes too, by one
/// pass over the record directory (never its blob). Also returns the uids with
/// a file that would not go.
pub fn delete_maildir_files(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uids: &HashSet<u32>) -> (usize, HashSet<u32>) {
    let cur_dir = cur_path(root, account_id, mailbox);
    let records = crate::message_store::mailbox_dir(root, account_id, mailbox).join(crate::message_store::JMAP_DIR);
    let in_cur = fs::read_dir(&cur_dir).into_iter().flatten().flatten().filter_map(|e| Some((vault_filename_uid(&e.file_name().to_string_lossy())?, e.path())));
    let in_records = fs::read_dir(&records).into_iter().flatten().flatten().filter(|e| crate::message_store::is_record_path(&e.path())).filter_map(|e| {
        Some((crate::message_store::record_uid(&e.file_name().to_string_lossy())?, e.path()))
    });
    let (done, _, kept) = delete_candidate_paths(reg,root,account_id,mailbox,in_cur.chain(in_records).filter(|(uid,_)|uids.contains(uid)),None);
    (done.removed, kept)
}

/// Delete exactly the Maildir files `files` names, `(uid, Entry.name)` from a
/// `list_maildir` the caller checked again under the mailbox lock: no
/// directory pass. A name no longer there (a flag change renamed it) is left,
/// and so is a uid that also holds a JMAP record, the record may be another
/// copy. Returns the uids whose listed files all went.
pub fn delete_listed_files(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, files: &[(u32, String)]) -> Vec<u32> {
    let cur_dir = cur_path(root, account_id, mailbox);
    let files = files.iter().map(|(uid, name)| (*uid, cur_dir.join(name))).filter(|(uid, path)| {
        path.is_file() && !crate::message_store::holds_record(root, account_id, mailbox, *uid)
    });
    delete_candidate_paths(reg, root, account_id, mailbox, files, None).1
}

#[derive(Debug,Clone,Copy)]
pub struct DeleteCandidates {
    pub removed:usize,
    pub failed:bool,
}
/// Exact candidate body, with no discovery. Caller holds the mailbox/gate,
/// has compared its native inventory fence and checked every candidate's
/// original bytes. A record unlink never removes its shared blob.
pub fn delete_uid_candidates(reg:&VaultRegistry,root:&Path,account:&str,mailbox:&str,uid:u32,candidates:&[crate::message_store::UidArtifact])->Result<DeleteCandidates,String> {
    let paths=candidates.iter().map(|candidate| {
        if candidate.uid()!=uid {return Err("wrong UID deletion candidate".into());}
        candidate.path(root,account,mailbox).map(|path|(uid,path)).map_err(|e|e.to_string())
    }).collect::<Result<Vec<_>,String>>()?;
    Ok(delete_candidate_paths(reg,root,account,mailbox,paths.into_iter(),Some(uid)).0)
}
/// Also returns the uids with a file removed and none that failed to go, and
/// those with one that failed.
fn delete_candidate_paths(reg:&VaultRegistry,root:&Path,account_id:&str,mailbox:&str,paths:impl Iterator<Item=(u32,PathBuf)>,absent:Option<u32>)->(DeleteCandidates,Vec<u32>,HashSet<u32>) {
    let cur_dir=cur_path(root,account_id,mailbox);
    let (mut removed,mut gone,mut failed,mut kept)=(0,Vec::new(),false,HashSet::new());
    for (uid,path) in paths {
        note_removal(root,account_id,mailbox,uid,&path);
        match fs::remove_file(&path) {
            Ok(()) => {
                crate::pgp::remove_copy(&cur_dir, uid);
                removed += 1;
                gone.push(uid);
            }
            Err(e) => {
                failed = true;
                kept.insert(uid);
                warn!("maildir purge: failed to remove {:?}: {}", path, e);
            }
        }
    }
    let mut whole: Vec<u32> = gone.iter().copied().filter(|uid| !kept.contains(uid)).collect();
    whole.sort_unstable();
    whole.dedup();
    if !failed {if let Some(uid)=absent {gone.push(uid);}}
    gone.sort_unstable();
    gone.dedup();
    reg.remove(account_id, mailbox, &gone);
    if failed {
        reg.invalidate(account_id, mailbox);
    }
    (DeleteCandidates{removed,failed},whole,kept)
}

// ── Store / read / list / delete / set_flags ─────────────────────────────────

/// Decode a `maildir_store` `rawSourceBase64` payload. Lives here (not the
/// daemon crate, which does not depend on `base64`) so the daemon's
/// `maildir_store` route can classify a bad payload as `INVALID_PARAMS`
/// before calling `store`, rather than as a generic write failure.
pub fn decode_raw_source(raw_source_base64: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(raw_source_base64)
        .map_err(|e| format!("Failed to decode base64: {}", e))
}

/// Store `raw` under `uid`. `overwrite` selects `maildir_store`'s semantics
/// (always replace) vs `maildir_store_raw`'s (skip if a file for this uid
/// already exists). Returns whether a write happened.
///
/// The new name is written first with `write_atomic`, then every OTHER file
/// for the same uid is removed — not just the one `find_by_uid` would have
/// returned, so a crash-left duplicate from an earlier interrupted store does
/// not survive the next one (M4). A failed or killed write leaves every
/// existing copy intact (oddity 1; was remove-then-plain-write).
///
/// On a mailbox the registry has verified, the registry answers "does uid
/// already exist" and there is no directory sweep: a verified miss is
/// authoritative, and the one stale file is the row's own name. An
/// unverified mailbox keeps the sweep.
///
/// Every writer here updates `reg` right after its fs op. The caller holds
/// the mailbox's `VaultRegistry::serialized` lock around the call (the
/// daemon's `with_mailbox_write`), so two writers of one mailbox never
/// interleave a file op with the other's registry update.
pub fn store(
    reg: &VaultRegistry,
    root: &Path,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    raw: &[u8],
    flags: &[String],
    overwrite: bool,
) -> Result<bool, String> {
    // A mailbox that holds the uid as a record takes this write the record
    // way in either format. A Maildir file written beside the record would
    // lose to it in every listing while the registry served the file.
    if crate::message_store::vault_format(root) == crate::message_store::Format::Jmap
        || crate::message_store::holds_record(root, account_id, mailbox, uid)
    {
        let stored = store_record(reg, root, account_id, mailbox, uid, raw, flags, overwrite)?;
        forget_removal(root, account_id, mailbox, uid);
        return Ok(stored);
    }
    let dir = cur_path(root, account_id, mailbox);
    let known = reg.known(account_id, mailbox, uid);
    if !overwrite && matches!(known, Some(Some(_))) {
        return Ok(false);
    }

    // One pass over the directory both answers "does uid already exist" and
    // names every stale file the write below must clean up.
    let stale: Vec<String> = match known {
        Some(row) => row.into_iter().collect(),
        None => crate::message_store::leaf_names(&dir, uid),
    };

    if !overwrite && !stale.is_empty() {
        return Ok(false);
    }

    let entry = crate::message_store::put(&dir, uid, raw, flags)?;
    let new_path = dir.join(&entry.name);
    reg.upsert(account_id, mailbox, uid, &new_path);

    // A second file for the uid is still there: let the next read relist.
    if crate::message_store::unlink_stale(&dir, &entry.name, &stale) {
        reg.invalidate(account_id, mailbox);
    }

    forget_removal(root, account_id, mailbox, uid);
    info!("Stored email UID {} to {:?} ({} bytes)", uid, new_path, raw.len());
    Ok(true)
}

/// `store`'s heavy half, for a caller about to take the mailbox lock
/// (Plan B 7a D3): in a JMAP vault the record is built and its blob stored
/// here, outside the lock (`message_store::prepare`); in a Maildir vault
/// nothing happens ahead. `store_prepared` does the rest under the lock.
pub fn prepare_store(root: &Path, account_id: &str, mailbox: &str, uid: u32, raw: Vec<u8>, flags: &[String]) -> Result<crate::message_store::Prepared, String> {
    let format = crate::message_store::vault_format(root);
    crate::message_store::prepare(root, account_id, mailbox, uid, raw, flags, None, format)
}

/// `store` of a message `prepare_store` made ready: the same answer and the
/// same registry upkeep, with only the commit under the caller's mailbox lock
/// (`message_store::commit_replacing`: no parse, no hash unless an old copy
/// in the other format has to be replaced). A message prepared in another
/// format or under another root than the vault has now (a conversion started,
/// the vault moved), or for a Maildir vault, is stored the plain way. Server
/// ids it carries (`Prepared::with_server_ids`) go into the record in its own
/// commit, or through `keep_server_ids` when this call commits nothing of it.
#[allow(clippy::too_many_arguments)]
pub fn store_prepared(
    reg: &VaultRegistry,
    root: &Path,
    account_id: &str,
    mailbox: &str,
    prepared: &crate::message_store::Prepared,
    flags: &[String],
    overwrite: bool,
) -> Result<bool, String> {
    let uid = prepared.uid();
    let jmap = crate::message_store::Format::Jmap;
    if prepared.format() != jmap || crate::message_store::vault_format(root) != jmap || prepared.root() != root {
        let stored = store(reg, root, account_id, mailbox, uid, prepared.raw(), flags, overwrite)?;
        keep_server_ids(reg, root, account_id, mailbox, prepared);
        return Ok(stored);
    }
    if !overwrite {
        if held(reg, root, account_id, mailbox, uid) {
            keep_server_ids(reg, root, account_id, mailbox, prepared);
            return Ok(false);
        }
    }
    let entry = crate::message_store::commit_replacing(root, account_id, mailbox, prepared, flags)?;
    let record = crate::message_store::listed_path(&crate::message_store::mailbox_dir(root, account_id, mailbox), &entry.name);
    reg.upsert(account_id, mailbox, uid, &record);
    forget_removal(root, account_id, mailbox, uid);
    info!("Stored email UID {} to {:?} ({} bytes)", uid, record, prepared.raw().len());
    Ok(true)
}

/// `prepared`'s server ids (Plan A Task 14) into the record a JMAP vault
/// holds for its uid, for a `store_prepared` that committed nothing of its
/// own: the uid was held already (a message opened again, one cached before
/// its ids were known), or it was stored the plain way. Rewritten only when
/// the ids differ (`message_store::set_server_ids`), the registry row
/// following the record (`reflag`). A Maildir vault, a uid with no record or
/// a message with no ids: nothing. A failure is logged; the store stands.
fn keep_server_ids(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, prepared: &crate::message_store::Prepared) {
    let Some(ids) = prepared.server_ids() else { return };
    if crate::message_store::vault_format(root) != crate::message_store::Format::Jmap {
        return;
    }
    let uid = prepared.uid();
    match crate::message_store::set_server_ids(root, account_id, mailbox, uid, ids.clone()) {
        Ok(Some(record)) => reg.reflag(account_id, mailbox, uid, &record),
        Ok(None) => {}
        Err(e) => warn!("Server ids of UID {} not recorded: {}", uid, e),
    }
}

/// `store` in a JMAP vault, or of a uid a record holds in a Maildir vault:
/// the uid's file through `message_store::write_replacing` in the vault's
/// format, so the other format's copy of the uid goes only once the new one
/// re-read as these bytes. "Already held" is the registry's answer on a
/// verified mailbox, else a lookup in both formats.
///
/// Hashing: the message is hashed once (the record build's digest names the
/// blob), and once more when the other format's copy has to be replaced (the
/// stored blob, re-read to verify it). The build, the blob write and the
/// verify all run inside the caller's per-message lock; the fetch's cache
/// writes run the build and the blob write before it instead
/// (`prepare_store`, `store_prepared`).
#[allow(clippy::too_many_arguments)]
fn store_record(
    reg: &VaultRegistry,
    root: &Path,
    account_id: &str,
    mailbox: &str,
    uid: u32,
    raw: &[u8],
    flags: &[String],
    overwrite: bool,
) -> Result<bool, String> {
    if !overwrite && held(reg, root, account_id, mailbox, uid) {
        return Ok(false);
    }
    let entry = crate::message_store::write_replacing(root, account_id, mailbox, uid, raw, flags)?;
    let record = crate::message_store::listed_path(&crate::message_store::mailbox_dir(root, account_id, mailbox), &entry.name);
    reg.upsert(account_id, mailbox, uid, &record);
    // A verified write whose old record would not go leaves a record that wins
    // every listing over the file this row names: relist rather than serve the
    // file the listings do not.
    if crate::message_store::vault_format(root) == crate::message_store::Format::Maildir
        && crate::message_store::holds_record(root, account_id, mailbox, uid)
    {
        reg.invalidate(account_id, mailbox);
    }
    info!("Stored email UID {} to {:?} ({} bytes)", uid, record, raw.len());
    Ok(true)
}

/// `uid`'s file name and bytes, found through the registry: a verified
/// mailbox answers from its rows with no directory scan, and a stored name
/// that no longer opens relists the mailbox once (`with_resolved`). The name
/// is the one its flags read off (`message_store::flags_name`): a record's
/// is the Maildir name of its uid under the record's flags, and its bytes are
/// its blob's.
/// `Ok(None)`: the verified mailbox does not hold `uid`. `Err`: the mailbox
/// could not be verified (unknown, never absent), or the file will not read.
pub fn read_resolved(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<(String, Vec<u8>)>, String> {
    match read_resolved_file(reg, root, account_id, mailbox, uid)? {
        Some((name, Ok(raw))) => Ok(Some((name, raw))),
        Some((_, Err(e))) => Err(format!("Failed to read .eml file: {}", e)),
        None => Ok(None),
    }
}

/// `read_resolved` with the file's own read error kept apart from the
/// folder's: `Err` only when the mailbox is unknown.
fn read_resolved_file(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<(String, std::io::Result<Vec<u8>>)>, String> {
    use std::io::ErrorKind;
    // Only NotFound goes back to `with_resolved` (it means "relist and
    // retry"); any other read error is the file's own and stays inside.
    let read = reg.with_resolved(root, account_id, mailbox, uid, |path| {
        match crate::message_store::read_at(root, path) {
            Err(e) if e.kind() == ErrorKind::NotFound => Err(e),
            Ok((name, raw)) => Ok((name, Ok(raw))),
            Err(e) => Ok((path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), Err(e))),
        }
    });
    match read {
        Ok(found) => Ok(Some(found)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// `read_resolved` for readers that answer a missing message with an error.
pub fn read_eml(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Vec<u8>, String> {
    read_resolved(reg, root, account_id, mailbox, uid)?
        .map(|(_, raw)| raw)
        .ok_or_else(|| format!("Email UID {} not found", uid))
}

/// `read_eml` as a reader renders it: an OpenPGP-encrypted message's
/// decrypted copy when there is one (`pgp::readable`). Every body, part and
/// attachment index comes from these bytes; only the raw source view and the
/// .eml export keep the original.
pub fn read_body_eml(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Vec<u8>, String> {
    let raw = read_eml(reg, root, account_id, mailbox, uid)?;
    Ok(crate::pgp::readable(&cur_path(root, account_id, mailbox), uid, raw))
}

/// `read_body_eml` (`readable`) or `read_eml` with a verified miss kept
/// apart: `Ok(None)` is "the vault does not hold this uid", the one answer
/// the daemon's server fallback (`raw_message`) may act on. `Err`: the
/// mailbox could not be verified, or the file would not read.
pub fn read_message(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, readable: bool) -> Result<Option<Vec<u8>>, String> {
    let Some((_, raw)) = read_resolved(reg, root, account_id, mailbox, uid)? else { return Ok(None) };
    Ok(Some(if readable { crate::pgp::readable(&cur_path(root, account_id, mailbox), uid, raw) } else { raw }))
}

pub fn read(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<ParsedEmail>, String> {
    let Some((name, raw)) = read_resolved(reg, root, account_id, mailbox, uid)? else { return Ok(None) };
    let raw = crate::pgp::readable(&cur_path(root, account_id, mailbox), uid, raw);
    parse_eml_bytes(&raw, uid, parse_flags_from_filename(&name)).map(Some)
}

pub fn read_light(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<LightEmail>, String> {
    let Some((name, raw)) = read_resolved(reg, root, account_id, mailbox, uid)? else { return Ok(None) };
    let raw = crate::pgp::readable(&cur_path(root, account_id, mailbox), uid, raw);
    parse_eml_bytes_light(&raw, uid, parse_flags_from_filename(&name)).map(Some)
}

/// One slot per requested uid, in request order: `None` when the vault does
/// not hold the uid (a verified miss), or its file will not read or parse as
/// mail (that file's failure, not the folder's). `Err` when the mailbox cannot
/// be verified or relisted: unknown, never a row of empty slots.
pub fn read_light_batch(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uids: &[u32]) -> Result<Vec<Option<LightEmail>>, String> {
    let held: HashSet<u32> = reg
        .files(root, account_id, mailbox)
        .ok_or_else(|| "vault folder could not be listed or read".to_string())?
        .into_iter()
        .map(|(uid, _, _)| uid)
        .collect();
    uids.iter()
        .map(|&uid| {
            if !held.contains(&uid) {
                return Ok(None);
            }
            let Some((name, raw)) = read_resolved_file(reg, root, account_id, mailbox, uid)? else { return Ok(None) };
            let Ok(raw) = raw else { return Ok(None) };
            let raw = crate::pgp::readable(&cur_path(root, account_id, mailbox), uid, raw);
            Ok(parse_eml_bytes_light(&raw, uid, parse_flags_from_filename(&name)).ok())
        })
        .collect()
}

/// The folder listed once from disk, for callers that hold the vault gate
/// and so may not take the registry's per-mailbox lock (the lock order puts
/// it first): `mail_search`'s no-index scan.
pub fn read_light_batch_on_disk(root: &Path, account_id: &str, mailbox: &str, uids: &[u32]) -> Vec<Option<LightEmail>> {
    let mut out = Vec::with_capacity(uids.len());
    for_each_light_on_disk(root, account_id, mailbox, uids, |email| {
        out.push(email);
        true
    });
    out
}

/// `read_light_batch_on_disk` one message at a time: `visit` gets each
/// requested uid's slot in order and returns false to stop, so a caller that
/// is cancelled mid-folder reads no further and never holds the whole folder.
pub fn for_each_light_on_disk(root: &Path, account_id: &str, mailbox: &str, uids: &[u32], mut visit: impl FnMut(Option<LightEmail>) -> bool) {
    let cur_dir = cur_path(root, account_id, mailbox);
    let files = maildir::uid_file_map(&cur_dir);
    let records = cur_dir.parent().map(|m| m.join(crate::message_store::JMAP_DIR)).unwrap_or_default();
    let held: HashSet<u32> = fs::read_dir(&records)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| crate::message_store::record_uid(&e.file_name().to_string_lossy()))
        .collect();
    for uid in uids {
        let email = if held.contains(uid) {
            // A uid with a JMAP record is read from it (its blob, its flags).
            crate::message_store::read_at(root, &records.join(format!("{uid}.json")))
                .ok()
                .and_then(|(flags_name, raw)| {
                    let raw = crate::pgp::readable(&cur_dir, *uid, raw);
                    parse_eml_bytes_light(&raw, *uid, parse_flags_from_filename(&flags_name)).ok()
                })
        } else {
            read_light_listed(&cur_dir, &files, *uid)
        };
        if !visit(email) {
            return;
        }
    }
}

/// One uid against a listing taken earlier. A uid the listing lacks must never
/// reach `read_light_at`: passing it a hint of `None` would make it fall back
/// to `find_file_by_uid`, one full directory rescan per missing uid — exactly
/// the quadratic cost the listing exists to remove.
fn read_light_listed(cur_dir: &Path, files: &HashMap<u32, PathBuf>, uid: u32) -> Option<LightEmail> {
    read_light_at(cur_dir, uid, Some(files.get(&uid)?.as_path()))
}

pub fn read_attachment(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, attachment_index: usize) -> Result<String, String> {
    attachment_of(&read_body_eml(reg, root, account_id, mailbox, uid)?, attachment_index)
}

/// One attachment part of the message `raw` (its readable bytes), base64.
pub fn attachment_of(raw: &[u8], attachment_index: usize) -> Result<String, String> {
    use base64::Engine;
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;

    let mut attach_parts: Vec<&mailparse::ParsedMail> = Vec::new();
    collect_attachment_parts(&parsed, &mut attach_parts);

    let part = attach_parts.get(attachment_index)
        .ok_or_else(|| format!("Attachment index {} out of range (total: {})", attachment_index, attach_parts.len()))?;

    let body = part.get_body_raw().map_err(|e| format!("Failed to get attachment body: {}", e))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&body))
}

/// `read_attachment` for several parts of one message: the file is found and
/// parsed once. One slot per requested index, in request order, `None` where
/// that one part could not be read (out of range, undecodable body); a
/// message that cannot be found, read or parsed is an `Err` for the call.
pub fn read_attachments(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, indices: &[usize]) -> Result<Vec<Option<String>>, String> {
    attachments_of(&read_body_eml(reg, root, account_id, mailbox, uid)?, indices)
}

/// `read_attachments` of a message already read: `raw` is its readable bytes.
pub fn attachments_of(raw: &[u8], indices: &[usize]) -> Result<Vec<Option<String>>, String> {
    use base64::Engine;
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    Ok(indices.iter()
        .map(|i| parts.get(*i)?.get_body_raw().ok().map(|body| base64::engine::general_purpose::STANDARD.encode(body)))
        .collect())
}

/// The HTML body of a message, without reading its attachments out.
pub fn html_of(raw: &[u8]) -> Result<Option<String>, String> {
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let (mut text, mut html, mut attachments) = (None, None, Vec::new());
    crate::vault_eml::walk_mime_parts_light(&parsed, &mut text, &mut html, &mut attachments);
    Ok(html)
}

pub fn read_raw_source(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<String, String> {
    use base64::Engine;
    let raw = read_eml(reg, root, account_id, mailbox, uid)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&raw))
}

/// One directory scan. Routes ask the registry.
pub fn exists(root: &Path, account_id: &str, mailbox: &str, uid: u32) -> bool {
    crate::message_store::find(root, account_id, mailbox, uid).is_some()
}

/// Whether the mailbox holds `uid`: the registry's verified rows, no directory
/// read, else the disk. A no-clobber store's own check. Safe under the
/// mailbox's lock (`known` takes none).
pub fn held(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> bool {
    match reg.known(account_id, mailbox, uid) {
        Some(row) => row.is_some(),
        None => exists(root, account_id, mailbox, uid),
    }
}

/// The first uid from "now" in seconds, and from `from`, that `taken` does
/// not hold: the uid of a copy the app writes itself (a staged send, a frozen
/// schedule, a draft). Seconds sit far above any server's uids. `taken` is
/// `message_store::uids`, listed before the caller takes the mailbox's lock;
/// the caller confirms the uid under it (`held`, a no-clobber store).
pub fn free_local_uid(taken: &std::collections::BTreeSet<u32>, from: u32) -> u32 {
    let mut uid = from.max(crate::clock::now_secs_u64() as u32);
    while taken.contains(&uid) {
        uid += 1;
    }
    uid
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MaildirEmailSummary {
    pub uid: u32,
    pub flags: Vec<String>,
    #[serde(rename = "isArchived")]
    pub is_archived: bool,
    pub size: u64,
}

fn summary(uid: u32, name: &str, size: u64, require_flag: Option<&str>) -> Option<MaildirEmailSummary> {
    let flags = parse_flags_from_filename(name);
    if let Some(required) = require_flag {
        if !flags.iter().any(|f| f == required) {
            return None;
        }
    }
    let is_archived = flags.iter().any(|f| f == "archived");
    Some(MaildirEmailSummary { uid, flags, is_archived, size })
}

/// The mailbox's messages from the registry, by uid: listed from disk once
/// per session. `Err` when the mailbox cannot be verified (unknown, never
/// empty); a missing `cur` is an empty folder.
pub fn list(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, require_flag: Option<&str>) -> Result<Vec<MaildirEmailSummary>, String> {
    let files = reg
        .files(root, account_id, mailbox)
        .ok_or_else(|| "Failed to read Maildir: vault folder could not be listed or read".to_string())?;
    Ok(files.iter().filter_map(|(uid, name, size)| summary(*uid, name, *size, require_flag)).collect())
}

/// `list` from one directory pass, for callers that hold the vault gate and
/// so may not take the registry's per-mailbox lock (`mail_search`'s scan).
pub fn list_on_disk(root: &Path, account_id: &str, mailbox: &str, require_flag: Option<&str>) -> Result<Vec<MaildirEmailSummary>, String> {
    let cur_dir = cur_path(root, account_id, mailbox);
    if crate::message_store::has_message_dir(&crate::message_store::mailbox_dir(root, account_id, mailbox)).is_err() {
        info!("maildir_list: cur_dir does not exist: {:?} (require_flag={:?})", cur_dir, require_flag);
        return Ok(Vec::new());
    }

    let entries = crate::message_store::list(root, account_id, mailbox).map_err(|e| format!("Failed to read Maildir: {}", e))?;
    let results: Vec<MaildirEmailSummary> = entries
        .iter()
        .filter_map(|e| {
            let name = crate::message_store::flags_name(&e.name, &crate::message_store::flag_letters(&e.flags));
            summary(e.uid, &name, e.size, require_flag)
        })
        .collect();

    if require_flag.is_some() {
        info!("maildir_list: require_flag={:?}, found {} results", require_flag, results.len());
    }
    Ok(results)
}

/// Removes the vault file for `uid`, if there is one. Returns whether a file
/// was removed (the caller nudges the index only then).
/// The file for `uid` as a writer holding the mailbox's lock sees it: the
/// registry's row on a verified mailbox (no scan, and a verified miss is
/// absent), else one lookup (`message_store::held_path`: its record, else one
/// directory scan). A row whose file is gone invalidates the mailbox and falls
/// back to the lookup. Never a verifying read: the caller holds the lock a
/// verify would take.
fn locate(reg: &VaultRegistry, mailbox_dir: &Path, account_id: &str, mailbox: &str, uid: u32) -> Option<PathBuf> {
    match reg.known(account_id, mailbox, uid) {
        Some(Some(name)) => {
            let path = crate::message_store::listed_path(mailbox_dir, &name);
            if path.exists() {
                return Some(path);
            }
            reg.invalidate(account_id, mailbox);
            crate::message_store::held_path(mailbox_dir, uid)
        }
        Some(None) => None,
        None => crate::message_store::held_path(mailbox_dir, uid),
    }
}

/// Where the vault records the messages it removed on purpose, one file per
/// uid holding the removed bytes' SHA-256: `<mailbox>/.removed/<uid>`. The
/// backup's pre-sync copies every mirror file the vault lacks back into the
/// vault (`backup::sync_locations_at`), so without this record an unarchive,
/// a vault-only delete or a label twin's removal came back with the next
/// backup run. Keyed by uid AND bytes: another message under the uid (a
/// renumbered folder) still restores, and a store of the uid drops the record.
pub const REMOVED_DIR: &str = ".removed";

fn removal_note(mailbox_dir: &Path, uid: u32) -> PathBuf {
    mailbox_dir.join(REMOVED_DIR).join(uid.to_string())
}

/// Record that the file at `path` (of `uid`) is being removed on purpose.
/// Best effort: an unreadable file is removed unrecorded, as before.
fn note_removal(root: &Path, account_id: &str, mailbox: &str, uid: u32, path: &Path) {
    let Ok((_, raw)) = crate::message_store::read_at(root, path) else { return };
    let note = removal_note(&crate::message_store::mailbox_dir(root, account_id, mailbox), uid);
    let written = note.parent().map_or(Ok(()), fs::create_dir_all).and_then(|_| fs::write(&note, crate::bulk_types::bytes_hash(&raw)));
    if let Err(e) = written {
        warn!("Removal of UID {} not recorded: {}", uid, e);
    }
}

/// The uid is in the vault again: a later loss of its file is a loss.
fn forget_removal(root: &Path, account_id: &str, mailbox: &str, uid: u32) {
    let _ = fs::remove_file(removal_note(&crate::message_store::mailbox_dir(root, account_id, mailbox), uid));
}

/// Whether the vault removed on purpose exactly the bytes the file at `copy`
/// holds as `uid`. The copy is read only when the uid has a record.
pub fn was_removed(mailbox_dir: &Path, uid: u32, copy: &Path) -> bool {
    let Ok(sha) = fs::read_to_string(removal_note(mailbox_dir, uid)) else { return false };
    fs::read(copy).is_ok_and(|raw| sha.trim() == crate::records::drive::mail_hash(&raw))
}

/// Drop the records `stale` names (the uid is back in the vault, or the
/// backup no longer holds it), but none written since `since`: a removal
/// made while the caller looked must keep its record.
pub fn prune_removals(mailbox_dir: &Path, since: std::time::SystemTime, stale: impl Fn(u32) -> bool) {
    let Ok(entries) = fs::read_dir(mailbox_dir.join(REMOVED_DIR)) else { return };
    for entry in entries.flatten() {
        let Some(uid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let older = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < since);
        if older && stale(uid) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Removes `uid`'s file and its copy in the other format, if any, so no
/// listing brings it back. Never a blob.
pub fn delete(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<bool, String> {
    let mailbox_dir = crate::message_store::mailbox_dir(root, account_id, mailbox);
    if let Some(path) = locate(reg, &mailbox_dir, account_id, mailbox, uid) {
        note_removal(root, account_id, mailbox, uid, &path);
        crate::message_store::unlink(&path, uid).map_err(|e| format!("Failed to delete .eml file: {}", e))?;
        crate::message_store::unlink_other_format(&path, uid).map_err(|e| format!("Failed to delete .eml file: {}", e))?;
        reg.remove(account_id, mailbox, &[uid]);
        info!("Deleted email UID {} from {:?}", uid, path);
        return Ok(true);
    }
    Ok(false)
}

/// Removes `uid`'s copy, still exactly `raw`, that is kept somewhere else: no
/// removal note, so a restore may bring it back. `false`: it is another by now.
pub fn free(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, raw: &[u8], gate: &crate::archive::ArchiveGate) -> Result<bool, String> {
    let mut freed = false;
    reg.serialized(account_id, mailbox, || {
        gate(&mut || {
            let held = crate::message_store::read_raw(root, account_id, mailbox, uid).map_err(|e| e.to_string())?;
            if held.as_deref() != Some(raw) {
                return Ok(());
            }
            let removed = crate::message_store::remove(root, account_id, mailbox, uid);
            match removed {
                Ok(_) => reg.remove(account_id, mailbox, &[uid]),
                Err(_) => reg.invalidate(account_id, mailbox),
            }
            freed = removed?;
            Ok(())
        })
    })?;
    Ok(freed)
}

/// A copy on its way to another folder: its bytes, its flags and, of an
/// encrypted message, its decrypted copy.
pub struct Moving {
    pub raw: Vec<u8>,
    flags: Vec<String>,
    decrypted: Option<Vec<u8>>,
}

/// `uid`'s copy, to be filed elsewhere with `store_moved`. `Ok(None)`: the
/// folder holds none. Takes the registry's verifying read, so never under the
/// mailbox's lock.
pub fn read_moving(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<Moving>, String> {
    let Some((name, raw)) = read_resolved(reg, root, account_id, mailbox, uid)? else { return Ok(None) };
    let decrypted = crate::pgp::read_copy(&cur_path(root, account_id, mailbox), uid, &raw);
    Ok(Some(Moving { flags: parse_flags_from_filename(&name), decrypted, raw }))
}

/// Files a copy that is moving here from another folder as `uid`. Never over
/// another message: that is an error, and the caller keeps the copy where it
/// was. The same message already here keeps the flags of both, so a cached
/// copy becomes a saved one when the copy moving in is.
pub fn store_moved(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, copy: &Moving) -> Result<(), String> {
    if !store(reg, root, account_id, mailbox, uid, &copy.raw, &copy.flags, false)? {
        let held = crate::message_store::read_raw(root, account_id, mailbox, uid).map_err(|e| e.to_string())?;
        if held.as_ref() != Some(&copy.raw) {
            return Err(format!("{mailbox} already holds another message as UID {uid}"));
        }
        let mut both = crate::message_store::find(root, account_id, mailbox, uid).map(|e| e.flags).unwrap_or_default();
        both.extend(copy.flags.iter().filter(|f| !both.contains(f)).cloned().collect::<Vec<_>>());
        set_flags(reg, root, account_id, mailbox, uid, &both)?;
    }
    match &copy.decrypted {
        Some(plain) => crate::pgp::write_copy(&cur_path(root, account_id, mailbox), uid, plain),
        None => Ok(()),
    }
}

/// Rename the vault file for `uid` onto the filename `flags` builds. Returns
/// whether a rename happened (the old and new names can already agree). A
/// record is rewritten in place instead (`message_store::set_record_flags`),
/// and the registry row follows it (`reflag`) keeping its parse.
pub fn set_flags(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uid: u32, flags: &[String]) -> Result<bool, String> {
    let cur_dir = cur_path(root, account_id, mailbox);
    let mailbox_dir = crate::message_store::mailbox_dir(root, account_id, mailbox);
    let old_path = match locate(reg, &mailbox_dir, account_id, mailbox, uid) {
        Some(p) => p,
        None => return Err(format!("E_UID_NOT_IN_MAILDIR: Email UID {} not found in Maildir", uid)),
    };
    if crate::message_store::is_record_path(&old_path) {
        let (_, changed) = crate::message_store::set_record_flags(&old_path, uid, flags)?;
        if changed {
            reg.reflag(account_id, mailbox, uid, &old_path);
            info!("Updated flags for UID {} in its record {:?}", uid, old_path);
        }
        return Ok(changed);
    }

    let entry = crate::message_store::rename_onto(&old_path, uid, flags)?;
    let new_path = cur_dir.join(&entry.name);

    if old_path != new_path {
        reg.rename(account_id, mailbox, uid, &entry.name);
        info!("Updated flags for UID {}: {:?} -> {:?}", uid, old_path.file_name(), new_path.file_name());
        return Ok(true);
    }
    Ok(false)
}

// ── Storage stats / clear cache / migrations ─────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
pub struct MaildirStorageStats {
    #[serde(rename = "totalBytes")]
    pub total_bytes: u64,
    #[serde(rename = "totalMB")]
    pub total_mb: f64,
    #[serde(rename = "emailCount")]
    pub email_count: u32,
    /// Of `total_bytes`, the vault's own (`archived`) copies: what a backup
    /// saved, never what the download mode only cached.
    #[serde(rename = "vaultBytes")]
    pub vault_bytes: u64,
    /// Of `email_count`, those copies.
    #[serde(rename = "vaultCount")]
    pub vault_count: u32,
}

/// The vault's messages and what they take on disk, of one account or of all
/// (`message_store::disk_usage` over every mailbox directory): a message is
/// counted once, its record when it has one, and a blob that several records
/// share (a Gmail label copy) counts its bytes once. `orphaned/` is not
/// counted: a set-aside copy is not a message the vault holds.
pub fn storage_stats(root: &Path, account_id: Option<&str>) -> MaildirStorageStats {
    let base = root.join("Maildir");
    let accounts = match account_id {
        Some(id) => vec![account_dir(&base, id)],
        None => child_dirs(&base),
    };
    let mailboxes: Vec<PathBuf> = accounts.iter().flat_map(|account| child_dirs(account)).collect();
    crate::message_store::disk_usage(&mailboxes).into()
}

impl From<crate::message_store::DiskUsage> for MaildirStorageStats {
    fn from(usage: crate::message_store::DiskUsage) -> Self {
        MaildirStorageStats {
            total_bytes: usage.bytes,
            total_mb: usage.bytes as f64 / (1024.0 * 1024.0),
            email_count: usage.messages,
            vault_bytes: usage.vault_bytes,
            vault_count: usage.vault_messages,
        }
    }
}

/// `storage_stats` of one account from the registry's rows: a stat of every
/// file on each call took minutes in a vault of 200,000 on a busy disk, and
/// the backup card asks again at every step of a run. A mailbox the registry
/// cannot answer for, or one with records (their blobs are shared), is walked.
pub fn known_storage_stats(reg: &VaultRegistry, root: &Path, account_id: &str) -> MaildirStorageStats {
    let mut usage = crate::message_store::DiskUsage::default();
    let mut walked = Vec::new();
    for dir in child_dirs(&account_dir(&root.join("Maildir"), account_id)) {
        let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let by_rows = crate::vault_dir::vault_dir_name(&name) == name && crate::message_store::holds_files_only(&dir);
        match by_rows.then(|| reg.files(root, account_id, &name)).flatten() {
            Some(files) => {
                for (_, name, size) in files {
                    usage.messages += 1;
                    usage.bytes += size;
                    if parse_flags_from_filename(&name).iter().any(|f| f == "archived") {
                        usage.vault_messages += 1;
                        usage.vault_bytes += size;
                    }
                }
            }
            None => walked.push(dir),
        }
    }
    let rest = crate::message_store::disk_usage(&walked);
    MaildirStorageStats::from(crate::message_store::DiskUsage {
        bytes: usage.bytes + rest.bytes,
        messages: usage.messages + rest.messages,
        vault_bytes: usage.vault_bytes + rest.vault_bytes,
        vault_messages: usage.vault_messages + rest.vault_messages,
    })
}

/// The directories in `dir`; none when it is missing or will not list.
fn child_dirs(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()).collect()
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MaildirClearCacheResult {
    #[serde(rename = "deletedCount")]
    pub deleted_count: u32,
    #[serde(rename = "skippedArchived")]
    pub skipped_archived: u32,
}

/// Deletes every non-archived vault file. Skips `orphaned/` (messages the
/// current server does not have — this copy may be the only one). Any mailbox
/// may have lost files, so a walk that removed anything ends with one
/// `invalidate_all` (whose hook sweeps the index), on a refused gate too:
/// files already removed stay removed.
///
/// `gate` wraps each file's own delete, the same shape
/// `prefetch_attachments_in` uses: a vault-wide walk can cover thousands of
/// messages, so the daemon must never hold `vault_gate`'s read side for the
/// whole sweep, only for one file's removal at a time (Global constraint:
/// "per batch/mailbox for the long ones... never around a whole vault walk").
/// A gate error (vault closed for a move) stops the sweep where it is; files
/// already removed stay removed.
pub fn clear_cache(
    reg: &VaultRegistry,
    root: &Path,
    gate: VaultGate<'_>,
) -> Result<MaildirClearCacheResult, String> {
    let base = root.join("Maildir");
    if !base.exists() {
        return Ok(MaildirClearCacheResult { deleted_count: 0, skipped_archived: 0 });
    }

    let mut deleted_count: u32 = 0;
    let mut skipped_archived: u32 = 0;

    let walked = (|| -> Result<(), String> {
        for entry in walkdir::WalkDir::new(&base).into_iter().flatten() {
            if entry.path().components().any(|c| c.as_os_str() == maildir::ORPHAN_DIR) {
                continue;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            // A JMAP record is judged by the Maildir name of its flags; one
            // that will not read is kept.
            let name = if crate::message_store::is_record_path(entry.path()) {
                match crate::message_store::listed_message(entry.path()) {
                    Some((_, _, flags_name)) => flags_name,
                    None => continue,
                }
            } else {
                name
            };
            if !crate::maildir::has_info(&name) {
                continue;
            }
            let flags = parse_flags_from_filename(&name);
            if flags.iter().any(|f| f == "archived") {
                skipped_archived += 1;
                continue;
            }
            gate(&mut || {
                match remove_cache_copy(entry.path(), &name, None) {
                    Ok(true) => deleted_count += 1,
                    // A draft with no `A` (never written that way, but a
                    // draft is never a cache copy either).
                    Ok(false) => skipped_archived += 1,
                    Err(e) => warn!("Failed to delete cached email {:?}: {}", entry.path(), e),
                }
                Ok(())
            })?;
        }
        Ok(())
    })();
    if deleted_count > 0 {
        reg.invalidate_all();
    }
    walked?;

    info!("Cleared email cache: deleted {} files, skipped {} archived", deleted_count, skipped_archived);
    Ok(MaildirClearCacheResult { deleted_count, skipped_archived })
}

/// The one delete of a working-cache copy, shared by `clear_cache` and
/// `evict_files`: the file, then its `.decrypted/<uid>.eml` sidecar. `name`
/// is the name its flags read off (a JMAP record's `flags_name`). Refuses
/// (`Ok(false)`, nothing touched) a copy whose CURRENT name carries `A`
/// (backup/archive/restore) or `D` (draft): those are never cache, whatever
/// a caller decided from an older listing.
///
/// `registry`: the mailbox (`reg`, account, mailbox) the file is in, and
/// whether another file of the same uid stays in `cur/` (the caller's own
/// listing says, so no rescan per file). The uid's row is tombstoned right
/// after the delete only when this was its last file, as every vault writer
/// keeps the registry current; with a duplicate left (an `A` copy) the row
/// stays, so a reader never sees a message the vault still holds as gone
/// (`evict_files` relists such a mailbox after its pass). `None` only for a
/// whole-vault walk that ends with `invalidate_all` (`clear_cache`).
fn remove_cache_copy(path: &Path, name: &str, registry: Option<(&VaultRegistry, &str, &str, bool)>) -> std::io::Result<bool> {
    let flags = parse_flags_from_filename(name);
    if flags.iter().any(|f| f == "archived" || f == "draft") {
        return Ok(false);
    }
    fs::remove_file(path)?;
    let Some(uid) = vault_filename_uid(name) else { return Ok(true) };
    if let Some((reg, account_id, mailbox, false)) = registry {
        reg.remove(account_id, mailbox, &[uid]);
    }
    if let Some(cur) = path.parent() {
        // The sidecar serves whatever file of this uid is left (an `A`
        // duplicate reads through it), so it goes only with the last one.
        // Without the caller's answer it is looked up, and only when a
        // sidecar exists: a whole-vault walk never rescans `cur/` per file
        // for the common, unencrypted case.
        if crate::pgp::copy_path(cur, uid).exists() {
            let others_left = match registry {
                Some((.., others_left)) => others_left,
                // Either format: `cur` is the Maildir or the record directory.
                None => cur.parent().and_then(|mailbox| crate::message_store::held_path(mailbox, uid)).is_some(),
            };
            if !others_left {
                crate::pgp::remove_copy(cur, uid);
            }
        }
    }
    Ok(true)
}

/// The `attachment_cache` files extracted from one message (`path`, uid
/// `uid`), named exactly as `cache_attachment` / the prefetch name them: one
/// per attachment part, by index. Read before the message is deleted; an
/// unreadable or unparseable message names none.
fn attachment_cache_files(cache_dir: &Path, cur: &Path, account_id: &str, mailbox: &str, uid: u32, path: &Path) -> Vec<PathBuf> {
    let Ok(raw) = crate::message_store::read_path(path) else { return Vec::new() };
    let raw = crate::pgp::readable(cur, uid, raw);
    let Ok(parsed) = mailparse::parse_mail(&raw) else { return Vec::new() };
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    parts
        .iter()
        .enumerate()
        .map(|(index, part)| attachment_cache_path(cache_dir, account_id, mailbox, uid, index, &part_filename(part)))
        .collect()
}

/// One file of a mailbox's working cache, as one listing saw it: its path,
/// the name its flags read off (a record's flags are inside it), its uid and
/// where its bytes are (the file itself, or a record's blob; `None` for a
/// record that will not read, which is never judged or removed but still
/// holds its uid).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheEntry {
    pub path: PathBuf,
    pub name: String,
    pub uid: u32,
    bytes: Option<PathBuf>,
}

impl CacheEntry {
    /// An archived (`A`) or draft (`D`) copy: never a cache copy to evict.
    pub fn kept(&self) -> bool {
        parse_flags_from_filename(&self.name).iter().any(|f| f == "archived" || f == "draft")
    }

    /// Whether the copy was written at or after `since`; one whose age cannot be read counts as new.
    pub fn written_since(&self, since: std::time::SystemTime) -> bool {
        fs::metadata(&self.path).and_then(|m| m.modified()).map_or(true, |at| at >= since)
    }
}

/// One listing of a mailbox's `cur/` and JMAP records. Reads `cur/` only, so
/// `orphaned/` and `.decrypted/` are never listed. A missing `cur/` is an
/// empty folder; any other listing error is `Err` (an unlistable directory
/// is not an empty one).
pub fn cache_entries(root: &Path, account_id: &str, mailbox: &str) -> Result<Vec<CacheEntry>, String> {
    let cur_dir = cur_path(root, account_id, mailbox);
    // No `cur/` is no Maildir copy; the JMAP records below may still hold some.
    let listing = match fs::read_dir(&cur_dir) {
        Ok(e) => Some(e),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Failed to list {:?}: {}", cur_dir, e)),
    };
    let mut out = Vec::new();
    for entry in listing.into_iter().flatten() {
        let entry = entry.map_err(|e| format!("Failed to list {:?}: {}", cur_dir, e))?;
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(uid) = vault_filename_uid(&name) else { continue };
        out.push(CacheEntry { path: entry.path(), name, uid, bytes: Some(entry.path()) });
    }
    // The mailbox's JMAP records, each under the name its flags read off.
    let records = cur_dir.parent().map(|m| m.join(crate::message_store::JMAP_DIR)).unwrap_or_default();
    for entry in fs::read_dir(&records).into_iter().flatten().flatten() {
        match crate::message_store::listed_message(&entry.path()) {
            Some((uid, blob, name)) => out.push(CacheEntry { path: entry.path(), name, uid, bytes: Some(blob) }),
            None => {
                let Some(uid) = crate::message_store::record_uid(&entry.file_name().to_string_lossy()) else { continue };
                out.push(CacheEntry { path: entry.path(), name: String::new(), uid, bytes: None });
            }
        }
    }
    Ok(out)
}

/// The cache copies of `uids` in `entries`, as the eviction worker judges
/// them: archived (`A`) and draft (`D`) copies come back `archived: true`
/// without being read; every other copy with the Message-ID and `Date:` of
/// its own header (`None` when unreadable, which keeps it). Reads files, so
/// the eviction worker calls it with no lock held.
pub fn judge_copies(entries: &[CacheEntry], uids: &HashSet<u32>) -> Vec<(CacheEntry, crate::fetch_mode::CachedCopy)> {
    use crate::fetch_mode::{CacheFile, CachedCopy};
    entries
        .iter()
        .filter(|e| uids.contains(&e.uid))
        .filter_map(|e| {
            let bytes = e.bytes.as_ref()?;
            let archived = e.kept();
            let (message_id, date_ms) = if archived { (None, None) } else { maildir::read_message_id_and_date(bytes) };
            Some((e.clone(), CachedCopy { file: CacheFile { uid: e.uid, archived, date_ms }, message_id }))
        })
        .collect()
}

/// `cache_entries` and `judge_copies` in one: the copies as they are now.
pub fn cache_copies(root: &Path, account_id: &str, mailbox: &str, uids: &HashSet<u32>) -> Result<Vec<crate::fetch_mode::CachedCopy>, String> {
    let entries = cache_entries(root, account_id, mailbox)?;
    Ok(judge_copies(&entries, uids).into_iter().map(|(_, copy)| copy).collect())
}

/// Delete the working-cache copies of `uids` in one mailbox: the eviction
/// worker's delete, through `clear_cache`'s own per-file delete
/// (`remove_cache_copy`), so a copy whose current name carries `A` or `D`
/// stays even when its uid is passed by mistake, and the `.decrypted` sidecar
/// goes with the uid's last file. The message's extracted attachments in
/// `<root>/attachment_cache` go too, once no file of the uid is left. Reads
/// `cur/` only: `orphaned/` is never touched. Returns the uids whose cache
/// copy was removed. Each removal tombstones its uid in the registry (which
/// nudges the search index for the folder); a uid with an archived duplicate
/// left, or a failed removal, relists the mailbox as well. `Err` (nothing
/// removed) when `cur/` cannot be listed. The caller holds the mailbox's
/// write lock.
pub fn evict_files(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uids: &HashSet<u32>) -> Result<Vec<u32>, String> {
    let entries = cache_entries(root, account_id, mailbox)?;
    evict_listed(reg, root, account_id, mailbox, uids, entries)
}

/// `evict_files` over `entries`, a listing the caller took under the same
/// hold of the mailbox's write lock: no writer changed the folder since, so
/// the files left after the removals are that listing less what went.
pub fn evict_listed(reg: &VaultRegistry, root: &Path, account_id: &str, mailbox: &str, uids: &HashSet<u32>, entries: Vec<CacheEntry>) -> Result<Vec<u32>, String> {
    let cur_dir = cur_path(root, account_id, mailbox);
    // This mailbox's extracted attachments, listed once: a message is parsed
    // for its part names only when something of its uid is cached.
    let cache_dir = root.join("attachment_cache");
    let mailbox_prefix = format!("{}_{}_", fs_safe(account_id), fs_safe(mailbox));
    let cached: Vec<String> = fs::read_dir(&cache_dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.starts_with(&mailbox_prefix)).collect())
        .unwrap_or_default();

    let mut removed: Vec<(u32, Vec<PathBuf>)> = Vec::new();
    let mut gone_paths: HashSet<PathBuf> = HashSet::new();
    let mut failed = false;
    // How many files each uid has, from this one listing, less those removed
    // below: what `remove_cache_copy` needs to know whether it removes a
    // uid's last file.
    let mut files_of: HashMap<u32, usize> = HashMap::new();
    for e in &entries {
        *files_of.entry(e.uid).or_default() += 1;
    }
    for CacheEntry { path: entry, name, uid, bytes } in entries.iter().cloned() {
        if !uids.contains(&uid) || bytes.is_none() {
            continue;
        }
        let uid_prefix = format!("{mailbox_prefix}{uid}_");
        let attachments = if cached.iter().any(|n| n.starts_with(&uid_prefix)) {
            attachment_cache_files(&cache_dir, &cur_dir, account_id, mailbox, uid, &entry)
        } else {
            Vec::new()
        };
        let files = files_of.entry(uid).or_default();
        match remove_cache_copy(&entry, &name, Some((reg, account_id, mailbox, *files > 1))) {
            Ok(true) => {
                *files -= 1;
                gone_paths.insert(entry.clone());
                removed.push((uid, attachments));
            }
            Ok(false) => {}
            Err(e) => {
                failed = true;
                warn!("eviction: failed to remove {:?}: {}", entry, e);
            }
        }
    }
    let mut evicted: Vec<u32> = Vec::new();
    let mut duplicate_left = false;
    // The uids with a file left: the listing less what went (a listing per
    // uid would hold the mailbox lock for removed x files).
    let left: HashSet<u32> = entries.iter().filter(|e| !gone_paths.contains(&e.path)).map(|e| e.uid).collect();
    for (uid, attachments) in removed {
        evicted.push(uid);
        if left.contains(&uid) {
            duplicate_left = true;
            continue;
        }
        for file in attachments {
            let _ = fs::remove_file(&file);
            if let Some(dir) = file.parent() {
                let _ = fs::remove_dir(dir);
            }
        }
    }
    evicted.sort_unstable();
    evicted.dedup();
    if failed || duplicate_left {
        reg.invalidate(account_id, mailbox);
    }
    Ok(evicted)
}

/// One-time migration of pre-.eml JSON sidecars (`<uid>.json` with a
/// `rawSource` field) into `<uid>:2,AS.eml` files. Legacy-only path. A walk
/// that wrote any `.eml` ends with one `invalidate_all` (a refused gate too),
/// whose hook also sweeps the index: the "never nudges" gap of inventory §4
/// closes as a side effect.
///
/// `gate` wraps each file's write (or remove, for a sidecar with no
/// `rawSource`) — same reasoning as `clear_cache`: a whole-vault walk must not
/// hold the vault gate for its entire duration.
pub fn migrate_json_to_eml(
    reg: &VaultRegistry,
    root: &Path,
    gate: VaultGate<'_>,
) -> Result<String, String> {
    use base64::Engine;
    let base = root.join("Maildir");

    if !base.exists() {
        return Ok("No Maildir directory found, nothing to migrate.".to_string());
    }

    let mut migrated = 0u32;
    let mut skipped = 0u32;
    let mut errors = 0u32;

    let walked = (|| -> Result<(), String> {
        for entry in walkdir::WalkDir::new(&base).into_iter().flatten() {
            if !entry.file_type().is_file() { continue; }
            let path = entry.path().to_path_buf();
            let ext = path.extension().and_then(|e| e.to_str());
            if ext != Some("json") { continue; }
            // A JMAP-format record (`jmap/<uid>.json`) is a message, not a
            // legacy sidecar: it holds no `rawSource`, and this walk would
            // remove it.
            if path.parent().and_then(Path::file_name).is_some_and(|dir| dir == crate::message_store::JMAP_DIR) { continue; }

            let json_str = match fs::read_to_string(&path) {
                Ok(s) => s,
                Err(e) => {
                    warn!("Could not read {:?}: {}", path, e);
                    errors += 1;
                    continue;
                }
            };

            let json_val: serde_json::Value = match serde_json::from_str(&json_str) {
                Ok(v) => v,
                Err(e) => {
                    warn!("Could not parse JSON {:?}: {}", path, e);
                    errors += 1;
                    continue;
                }
            };

            let uid: u32 = match path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse().ok()) {
                Some(u) => u,
                None => {
                    warn!("Could not extract UID from {:?}", path);
                    errors += 1;
                    continue;
                }
            };

            if let Some(raw_b64) = json_val.get("rawSource").and_then(|v| v.as_str()) {
                let raw_bytes = match base64::engine::general_purpose::STANDARD.decode(raw_b64) {
                    Ok(b) => b,
                    Err(e) => {
                        warn!("Could not decode rawSource for {:?}: {}", path, e);
                        errors += 1;
                        continue;
                    }
                };

                let cur_dir = match path.parent() {
                    Some(d) => d,
                    None => {
                        warn!("migrate_json_to_eml: path {:?} has no parent dir", path);
                        errors += 1;
                        continue;
                    }
                };
                let eml_filename = build_maildir_filename(uid, &["archived".to_string(), "seen".to_string()]);
                let eml_path = cur_dir.join(&eml_filename);

                gate(&mut || {
                    match write_atomic(&eml_path, &raw_bytes) {
                        Ok(_) => {
                            let _ = fs::remove_file(&path);
                            migrated += 1;
                            info!("Migrated {:?} -> {:?}", path, eml_path);
                        }
                        Err(e) => {
                            warn!("Failed to write .eml for {:?}: {}", path, e);
                            errors += 1;
                        }
                    }
                    Ok(())
                })?;
            } else {
                gate(&mut || {
                    warn!("No rawSource in {:?}, cannot migrate to .eml — removing", path);
                    let _ = fs::remove_file(&path);
                    skipped += 1;
                    Ok(())
                })?;
            }
        }
        Ok(())
    })();
    if migrated > 0 {
        reg.invalidate_all();
    }
    walked?;

    let result = format!(
        "Migration complete. Migrated: {}, Skipped (no rawSource): {}, Errors: {}",
        migrated, skipped, errors
    );
    info!("{}", result);
    Ok(result)
}

/// Moves account-email-keyed mailbox dirs onto their account-uuid dir.
/// Returns the number of files moved. Every existing source account dir is
/// deleted at the end even when a file was skipped (its destination existed),
/// so any source seen at all ends the walk with one `invalidate_all` (a
/// refused gate too), whose hook sweeps the index.
///
/// `gate` wraps one mailbox's whole move (create dest, rename every file in
/// it) at a time, and separately wraps the final `remove_dir_all` per
/// account — "per batch/mailbox for the long ones", never one gate call
/// around the whole migration.
pub fn migrate_email_dirs(
    reg: &VaultRegistry,
    root: &Path,
    account_map: &HashMap<String, String>,
    gate: VaultGate<'_>,
) -> Result<usize, String> {
    let maildir_base = root.join("Maildir");
    if !maildir_base.exists() {
        return Ok(0);
    }

    let mut migrated = 0usize;
    let mut touched = false;

    let walked = (|| -> Result<(), String> {
        for (email, uuid) in account_map {
            let email_dir = account_dir(&maildir_base, email);
            let uuid_dir = account_dir(&maildir_base, uuid);

            if !email_dir.exists() || email_dir == uuid_dir {
                continue;
            }
            touched = true;

            if let Ok(mailbox_entries) = fs::read_dir(&email_dir) {
                for mb_entry in mailbox_entries.flatten() {
                    if !mb_entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        continue;
                    }
                    let mb_name = mb_entry.file_name();
                    // Both message directories: a JMAP vault's records go
                    // too, or the account dir's removal below would take them.
                    for messages in ["cur", crate::message_store::JMAP_DIR] {
                        let src_cur = mb_entry.path().join(messages);
                        if !src_cur.exists() { continue; }

                        let dst_cur = uuid_dir.join(&mb_name).join(messages);
                        gate(&mut || {
                            if let Err(e) = fs::create_dir_all(&dst_cur) {
                                warn!("Migration: failed to create {:?}: {}", dst_cur, e);
                                return Ok(());
                            }
                            if let Ok(files) = fs::read_dir(&src_cur) {
                                for file in files.flatten() {
                                    let fname = file.file_name();
                                    let dst_path = dst_cur.join(&fname);
                                    if !dst_path.exists() {
                                        if let Err(e) = fs::rename(file.path(), &dst_path) {
                                            warn!("Migration: failed to move {:?}: {}", fname, e);
                                        } else {
                                            migrated += 1;
                                        }
                                    }
                                }
                            }
                            Ok(())
                        })?;
                    }
                }
            }

            gate(&mut || {
                let _ = fs::remove_dir_all(&email_dir);
                Ok(())
            })?;
        }
        Ok(())
    })();
    if touched {
        reg.invalidate_all();
    }
    walked?;

    info!("Maildir migration: moved {} files from email-address dirs to UUID dirs", migrated);
    Ok(migrated)
}

// ── Attachment cache ──────────────────────────────────────────────────────────
// One folder per (account, mailbox, uid, part) under <root>/attachment_cache,
// named so a click, the prefetch and the "already downloaded" check all land
// on the same path without a registry. The file inside keeps the sender's
// name: drag-out, Open and Open With hand that file to Finder, another app or
// another email, and a cache key in its name would travel with it.

pub fn attachment_cache_path(cache_dir: &Path, account_id: &str, mailbox: &str, uid: u32, index: usize, filename: &str) -> PathBuf {
    let leaf = safe_leaf(filename);
    cache_dir.join(format!("{}_{}_{}_{}", fs_safe(account_id), fs_safe(mailbox), uid, index)).join(leaf)
}

/// Remove one `attachment_cache` entry: a part's folder, or a file of the
/// old flat layout.
pub fn remove_cache_entry(path: &Path) -> std::io::Result<()> {
    if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }
}

fn write_part_to_cache(cache_dir: &Path, account_id: &str, mailbox: &str, uid: u32, index: usize, part: &mailparse::ParsedMail) -> Result<PathBuf, String> {
    let dest = attachment_cache_path(cache_dir, account_id, mailbox, uid, index, &part_filename(part));
    if dest.exists() {
        return Ok(dest);
    }
    let dir = dest.parent().unwrap_or(cache_dir);
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create attachment cache dir: {}", e))?;
    let body = part.get_body_raw().map_err(|e| format!("Failed to get attachment body: {}", e))?;
    write_atomic(&dest, &body).map_err(|e| format!("Failed to write file: {}", e))?;
    mark_from_internet(&dest);
    Ok(dest)
}

/// Write one attachment part of `raw` (the message's bytes) to the cache (a
/// no-op when it is there already) and return its path.
fn cache_attachment_in(cache_dir: &Path, raw: &[u8], account_id: &str, mailbox: &str, uid: u32, index: usize) -> Result<PathBuf, String> {
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    let part = parts.get(index)
        .ok_or_else(|| format!("Attachment index {} out of range (total: {})", index, parts.len()))?;
    write_part_to_cache(cache_dir, account_id, mailbox, uid, index, part)
}

/// The cached path of one attachment part, if the file exists.
// ponytail: parses the .eml for the part's filename on every mount check;
// pass the name from the viewer if that ever shows up in a profile.
fn cached_attachment_in(cache_dir: &Path, raw: &[u8], account_id: &str, mailbox: &str, uid: u32, index: usize) -> Result<Option<PathBuf>, String> {
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    let part = parts.get(index)
        .ok_or_else(|| format!("Attachment index {} out of range (total: {})", index, parts.len()))?;
    let dest = attachment_cache_path(cache_dir, account_id, mailbox, uid, index, &part_filename(part));
    Ok(dest.exists().then_some(dest))
}

/// Write one attachment part to the cache and return its absolute path.
/// `raw` is the message, read by the caller (`read_eml`) before it takes the
/// vault gate: the lock order puts the registry's mailbox lock first.
pub fn cache_attachment(root: &Path, raw: &[u8], account_id: &str, mailbox: &str, uid: u32, index: usize) -> Result<String, String> {
    let cache_dir = root.join("attachment_cache");
    let path = cache_attachment_in(&cache_dir, raw, account_id, mailbox, uid, index)?;
    Ok(path.to_string_lossy().to_string())
}

/// The cached path of one attachment part, if the file exists. `raw` is the
/// message's readable bytes, read by the caller (vault, or the server).
pub fn cached_attachment_path(root: &Path, raw: &[u8], account_id: &str, mailbox: &str, uid: u32, index: usize) -> Result<Option<String>, String> {
    let cache_dir = root.join("attachment_cache");
    Ok(cached_attachment_in(&cache_dir, raw, account_id, mailbox, uid, index)?
        .map(|p| p.to_string_lossy().to_string()))
}

/// Attachment-cache files last written before `older_than` whose message
/// `keep` does not claim. The cache outlives nothing on its own: an On Demand
/// message has no vault `.eml` whose eviction would take its parts along.
///
/// A part's folder is placed by its name (`attachment_cache_path`:
/// `{account}_{mailbox}_{uid}_{index}`, both `fs_safe`) against `mailboxes`,
/// the longest matching prefix winning. A folder no listed mailbox places,
/// whose name does not parse, or whose age cannot be read is kept. A plain
/// file is the old flat layout's, which no lookup finds any more: stale once
/// old, whoever holds its message.
pub fn stale_attachment_cache_files(
    cache_dir: &Path,
    mailboxes: &[(String, String)],
    older_than: std::time::SystemTime,
    keep: &mut dyn FnMut(&str, &str, u32) -> bool,
) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(cache_dir) else { return Vec::new() };
    let prefixes: Vec<(String, &str, &str)> =
        mailboxes.iter().map(|(a, m)| (format!("{}_{}_", fs_safe(a), fs_safe(m)), a.as_str(), m.as_str())).collect();
    let mut stale = Vec::new();
    for entry in entries.flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < older_than);
        if entry.file_type().is_ok_and(|t| t.is_file()) {
            if old {
                stale.push(entry.path());
            }
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((prefix, account, mailbox)) = prefixes.iter().filter(|(p, _, _)| name.starts_with(p.as_str())).max_by_key(|(p, _, _)| p.len()) else {
            continue;
        };
        let Some((Ok(uid), Ok(_index))) = name[prefix.len()..].split_once('_').map(|(u, i)| (u.parse::<u32>(), i.parse::<usize>())) else {
            continue;
        };
        if old && entry.file_type().is_ok_and(|t| t.is_dir()) && !keep(account, mailbox, uid) {
            stale.push(entry.path());
        }
    }
    stale
}

/// What `export_attachments` wrote: the folder it created, and the file names
/// inside it (already de-duplicated, so they are what is on disk).
#[derive(Debug, Serialize, Deserialize)]
pub struct ExportedAttachments {
    pub dir: String,
    pub files: Vec<String>,
}

/// The first free name at `path`, adding ` (1)`, ` (2)`, ... before the
/// extension — the same rule a browser download uses. Nothing here overwrites
/// anything: an unrelated `invoice.pdf` in the export folder is not ours to
/// destroy, and two `image.png` on one forwarded message are both wanted.
pub fn next_free(path: &Path) -> PathBuf {
    // `symlink_metadata`, not `exists`: a DANGLING symlink at this name reads
    // as "does not exist", and then `create_dir_all`/`write_atomic` fails on
    // it and takes the whole export down instead of stepping to `(1)`.
    let taken = |p: &Path| fs::symlink_metadata(p).is_ok();
    if !taken(path) {
        return path.to_path_buf();
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // `.gitignore` is a name, not an extension: a leading dot never splits.
    let dot = name.rfind('.').filter(|&i| i > 0);
    let (base, ext) = match dot {
        Some(i) => (&name[..i], &name[i..]),
        None => (name.as_str(), ""),
    };
    // Doubling, then halving: a view of thousands of `scan.pdf` asks some
    // twenty names for each, not all the earlier ones.
    let numbered = |n: u64| path.with_file_name(format!("{base} ({n}){ext}"));
    let (mut held, mut free) = (0, 1);
    while taken(&numbered(free)) {
        (held, free) = (free, free * 2);
    }
    while free - held > 1 {
        let n = held + (free - held) / 2;
        if taken(&numbered(n)) { held = n } else { free = n }
    }
    numbered(free)
}

/// Write a message's attachments into a folder of their own.
///
/// `indices` are positions in `collect_attachment_parts` order — the same
/// index `read_attachment` and `cache_attachment` take, which is what the
/// viewer's `_originalIndex` carries — so the export holds exactly the files
/// the viewer listed, never the inline images it filtered out.
///
/// `dest_dir` is where the app wants the folder; an existing folder of that
/// name is never written into, a `(n)` sibling is created instead, so two
/// exports of two messages never merge.
///
/// `raw` is the message's readable bytes, read by the caller (the vault, or
/// the server when the vault has no copy). `on_file` hears each file as it
/// lands: how many are written so far, and the name it got on disk.
pub fn export_attachments(
    raw: &[u8],
    uid: u32,
    indices: &[usize],
    dest_dir: &Path,
    on_file: &mut dyn FnMut(usize, &str),
) -> Result<ExportedAttachments, String> {
    if indices.is_empty() {
        return Err("No attachments to export".to_string());
    }
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);

    let dir = next_free(dest_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create export folder: {}", e))?;

    let mut files = Vec::new();
    for &index in indices {
        let part = parts.get(index)
            .ok_or_else(|| format!("Attachment index {} out of range (total: {})", index, parts.len()))?;
        let body = part.get_body_raw().map_err(|e| format!("Failed to read attachment body: {}", e))?;
        let dest = next_free(&dir.join(safe_leaf(&part_filename(part))));
        write_atomic(&dest, &body).map_err(|e| format!("Failed to write {}: {}", dest.display(), e))?;
        mark_from_internet(&dest);
        files.push(dest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
        on_file(files.len(), files.last().map(String::as_str).unwrap_or_default());
    }

    info!("Exported {} attachment(s) of uid {} to {}", files.len(), uid, dir.display());
    Ok(ExportedAttachments { dir: dir.to_string_lossy().to_string(), files })
}

/// What a bulk export wrote: the folder, how many files landed in it, and how
/// many messages could not be read (not in the vault, or unparseable).
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkExport {
    pub dir: String,
    pub files: usize,
    pub skipped: usize,
}

/// Every real attachment of many messages — `(account, mailbox, uid)` — flat
/// in one new folder. "Real" is the viewer's rule (`is_real_attachment`): the
/// signature logos and tracking pixels it hides are not downloaded either.
/// One unreadable message is counted and skipped, never the whole export.
///
/// `read` answers a message's readable bytes: the daemon passes its
/// `raw_message`, which reads the vault first and the server when the vault
/// has no copy. `on_message` hears how many messages are done, read or
/// skipped: a view's file count is unknown until every message is parsed, so
/// its progress is counted in messages.
pub fn export_many_attachments(
    messages: &[(String, String, u32)],
    dest_dir: &Path,
    read: &mut dyn FnMut(&str, &str, u32) -> Result<Vec<u8>, String>,
    on_message: &mut dyn FnMut(usize),
) -> Result<BulkExport, String> {
    let dir = next_free(dest_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create export folder: {}", e))?;
    let (mut files, mut skipped) = (0, 0);
    for (done, (account_id, mailbox, uid)) in messages.iter().enumerate() {
        match read(account_id, mailbox, *uid).and_then(|raw| write_real_attachments(&raw, &dir)) {
            Ok(written) => files += written,
            Err(e) => {
                warn!("Bulk export skipped uid {} in {}: {}", uid, mailbox, e);
                skipped += 1;
            }
        }
        on_message(done + 1);
    }
    // An empty folder in Downloads says nothing the reply does not.
    if files == 0 {
        let _ = fs::remove_dir(&dir);
    }
    info!("Bulk-exported {} attachment(s) from {} message(s) to {}", files, messages.len(), dir.display());
    Ok(BulkExport { dir: dir.to_string_lossy().to_string(), files, skipped })
}

fn write_real_attachments(raw: &[u8], dir: &Path) -> Result<usize, String> {
    let parsed = mailparse::parse_mail(raw).map_err(|e| format!("Failed to parse email: {}", e))?;
    let (mut text, mut html, mut metas) = (None, None, Vec::new());
    walk_mime_parts_light(&parsed, &mut text, &mut html, &mut metas);
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    let mut written = 0;
    for (part, meta) in parts.iter().zip(&metas) {
        if !is_real_attachment(&meta.content_type, &meta.content_id, &meta.filename, meta.size, html.as_deref()) {
            continue;
        }
        let body = part.get_body_raw().map_err(|e| format!("Failed to read attachment body: {}", e))?;
        let dest = next_free(&dir.join(safe_leaf(&part_filename(part))));
        write_atomic(&dest, &body).map_err(|e| format!("Failed to write {}: {}", dest.display(), e))?;
        mark_from_internet(&dest);
        written += 1;
    }
    Ok(written)
}

/// Sweep a mailbox's cached .eml files newest-first (uid order) and write
/// every real attachment above `above_uid` to the cache. Returns the paths it
/// wrote, in sweep order, and the highest uid it saw.
///
/// `gate` runs the given file's *entire* read+parse+write inside itself: the
/// daemon passes a closure wrapping `handlers::common::with_vault_write`
/// (Task 2.6 fix round 1, I1) around `work`, so a fresh `vault_gate`
/// read-side guard is held for exactly this one file's disk work, not the
/// whole sweep — a mailbox can hold thousands of messages, and
/// `vault_close`'s writer-drain (`with_vault_write`'s write-side barrier)
/// must not be blocked out for the full sweep's duration. Passing the work
/// *into* the gate (rather than checking the gate and then doing the work
/// unguarded) closes the check-then-act window a bare pre-check would leave:
/// `vault_close` can only observe this file's write as complete or not yet
/// started, never half-written. A `gate` error (vault closed for a move
/// mid-sweep) stops the sweep before that file's work runs; whatever was
/// already written by earlier files stays (already-cached files are still
/// valid).
fn prefetch_attachments_in(
    cache_dir: &Path,
    cur_dir: &Path,
    account_id: &str,
    mailbox: &str,
    above: Marks,
    gate: VaultGate<'_>,
) -> Result<(Vec<PathBuf>, Marks), String> {
    // Both message directories; a missing one is empty, but the folder must
    // hold one of them.
    let records = cur_dir.parent().map(|m| m.join(crate::message_store::JMAP_DIR)).unwrap_or_default();
    let in_cur = fs::read_dir(cur_dir);
    let in_records = fs::read_dir(&records);
    if let (Err(e), Err(_)) = (&in_cur, &in_records) {
        return Err(format!("Failed to read Maildir: {}", e));
    }
    let mut files: Vec<(u32, PathBuf)> = in_cur.into_iter().flatten().flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let uid = vault_filename_uid(&name)?;
            Some((uid, entry.path()))
        })
        .collect();
    files.extend(in_records.into_iter().flatten().flatten().filter_map(|entry| {
        let uid = crate::message_store::record_uid(&entry.file_name().to_string_lossy())?;
        crate::message_store::is_record_path(&entry.path()).then(|| (uid, entry.path()))
    }));
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let marks = Marks {
        server: files.iter().map(|f| f.0).find(|u| *u < maildir::IMPORT_UID_BASE).unwrap_or(0),
        import: files.first().map(|f| f.0).filter(|u| *u >= maildir::IMPORT_UID_BASE).unwrap_or(0),
    };

    let mut written = Vec::new();
    for (uid, path) in files {
        // Imports sort first and keep their own mark, so one import never
        // lifts the mark over the server's uids below it.
        if uid >= maildir::IMPORT_UID_BASE {
            if uid <= above.import { continue; }
        } else if uid <= above.server {
            break;
        }
        gate(&mut || {
            let Ok(raw) = crate::message_store::read_path(&path) else { return Ok(()) };
            let raw = crate::pgp::readable(cur_dir, uid, raw);
            // A message with no Content-Disposition header has no attachment part.
            if !raw.windows(19).any(|w| w.eq_ignore_ascii_case(b"content-disposition")) { return Ok(()); }
            let Ok(parsed) = mailparse::parse_mail(&raw) else { return Ok(()) };
            let (mut text, mut html, mut metas) = (None, None, Vec::new());
            walk_mime_parts_light(&parsed, &mut text, &mut html, &mut metas);
            let mut parts = Vec::new();
            collect_attachment_parts(&parsed, &mut parts);
            for (index, (part, meta)) in parts.iter().zip(&metas).enumerate() {
                if !is_real_attachment(&meta.content_type, &meta.content_id, &meta.filename, meta.size, html.as_deref()) { continue; }
                if attachment_cache_path(cache_dir, account_id, mailbox, uid, index, &part_filename(part)).exists() { continue; }
                match write_part_to_cache(cache_dir, account_id, mailbox, uid, index, part) {
                    Ok(dest) => written.push(dest),
                    Err(e) => warn!("Attachment prefetch skipped uid {} part {}: {}", uid, index, e),
                }
            }
            Ok(())
        })?;
    }
    Ok((written, marks))
}

/// A mailbox's prefetch high-water marks: server uids and mbox imports
/// (`maildir::IMPORT_UID_BASE` and up) are numbered apart, so each has one.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Marks {
    server: u32,
    import: u32,
}

/// One sweep at a time is the caller's job (a lock around this call); the
/// high-water mark is passed in so the caller (the daemon, Task 2.6) owns
/// its own — it resets whenever the process holding it restarts.
///
/// `gate`: see `prefetch_attachments_in` — wraps one file's work at a time,
/// never the whole sweep.
pub fn prefetch_attachments(
    root: &Path,
    account_id: &str,
    mailbox: &str,
    high_water: &std::sync::Mutex<Vec<(String, u32)>>,
    gate: VaultGate<'_>,
) -> Result<usize, String> {
    let cache_dir = root.join("attachment_cache");
    let cur_dir = cur_path(root, account_id, mailbox);
    let key = format!("{}/{}", account_id, mailbox);
    let import_key = format!("{}#import", key);
    let mark = |k: &str| high_water.lock().unwrap_or_else(|p| p.into_inner())
        .iter().find(|(m, _)| m == k).map(|(_, uid)| *uid).unwrap_or(0);
    let above = Marks { server: mark(&key), import: mark(&import_key) };
    let (written, seen) = prefetch_attachments_in(&cache_dir, &cur_dir, account_id, mailbox, above, gate)?;
    gate(&mut || {
        let mut marks = high_water.lock().unwrap_or_else(|p| p.into_inner());
        for (k, uid) in [(key.clone(), seen.server), (import_key.clone(), seen.import)] {
            match marks.iter_mut().find(|(m, _)| *m == k) {
                Some(entry) => entry.1 = uid,
                None => marks.push((k, uid)),
            }
        }
        Ok(())
    })?;
    info!("Attachment prefetch {}/{}: {} written above uid {}", account_id, mailbox, written.len(), above.server);
    Ok(written.len())
}

/// Every `Maildir/{account}/{mailbox}` directory, scoped to one account when
/// asked. Two levels, not a full walk — the vault below these is large.
pub fn orphan_mailbox_dirs(base: &Path, account_id: Option<&str>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let accounts: Vec<PathBuf> = match account_id {
        Some(id) => vec![account_dir(base, id)],
        None => fs::read_dir(base)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.path())
            .collect(),
    };
    for account_dir in accounts {
        if let Ok(entries) = fs::read_dir(&account_dir) {
            for entry in entries.flatten() {
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    dirs.push(entry.path());
                }
            }
        }
    }
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::maildir::{find_by_uid, INFO_PREFIX};

    /// A registry of its own per test, in a tempdir beside the vault.
    fn registry(root: &Path) -> (tempfile::TempDir, VaultRegistry) {
        let app = tempfile::tempdir().unwrap();
        let reg = VaultRegistry::open(app.path(), root);
        (app, reg)
    }

    use crate::message_store::Format;

    /// Runs `f` once per storage format, each in a temp vault of its own whose
    /// marker names that format.
    fn run_both(f: impl Fn(&Path, Format)) {
        for format in [Format::Maildir, Format::Jmap] {
            eprintln!("run_both: {format:?}");
            let tmp = tempfile::tempdir().unwrap();
            crate::message_store::set_vault_format(tmp.path(), format).unwrap();
            f(tmp.path(), format);
        }
    }

    /// A copy moved in is filed under its new uid, a cached copy of the same
    /// message becomes a saved one, and another message is never replaced.
    #[test]
    fn store_moved_files_a_copy_and_never_over_another_message() {
        run_both(|root, _| {
            let (_app, reg) = registry(root);
            let raw = b"Message-ID: <a@x.test>\r\nSubject: a\r\n\r\na\r\n";
            let saved = ["archived".to_string(), "seen".to_string()];
            store(&reg, root, "acct", "INBOX", 9, raw, &saved, true).unwrap();
            crate::pgp::write_copy(&cur_path(root, "acct", "INBOX"), 9, b"X: y\r\n\r\nnot made from these bytes").unwrap();
            let copy = read_moving(&reg, root, "acct", "INBOX", 9).unwrap().unwrap();
            assert!(copy.decrypted.is_none(), "a decrypted copy of other bytes stays behind");
            assert!(read_moving(&reg, root, "acct", "INBOX", 10).unwrap().is_none());
            let flags = |uid| {
                let mut f = crate::message_store::find(root, "acct", "Junk", uid).unwrap().flags;
                f.retain(|f| !f.starts_with('\\')); // the IMAP echo readers add
                f.sort();
                f
            };
            store_moved(&reg, root, "acct", "Junk", 4, &copy).unwrap();
            assert_eq!(crate::message_store::read_raw(root, "acct", "Junk", 4).unwrap().as_deref(), Some(&raw[..]));
            assert_eq!(flags(4), ["archived", "seen"]);

            store(&reg, root, "acct", "Junk", 5, raw, &["flagged".to_string()], true).unwrap();
            store_moved(&reg, root, "acct", "Junk", 5, &Moving { decrypted: Some(b"plain".to_vec()), ..copy }).unwrap();
            assert_eq!(flags(5), ["archived", "flagged", "seen"], "a cached copy in the way is now a saved one");
            assert_eq!(fs::read(crate::pgp::copy_path(&cur_path(root, "acct", "Junk"), 5)).unwrap(), b"plain");

            let other = b"Message-ID: <b@x.test>\r\nSubject: b\r\n\r\nb\r\n";
            store(&reg, root, "acct", "Junk", 6, other, &[], true).unwrap();
            assert!(store_moved(&reg, root, "acct", "Junk", 6, &read_moving(&reg, root, "acct", "INBOX", 9).unwrap().unwrap()).is_err());
            assert_eq!(crate::message_store::read_raw(root, "acct", "Junk", 6).unwrap().as_deref(), Some(&other[..]));
        });
    }

    /// `uid`'s bytes in the vault, whichever format holds them.
    fn held_bytes(root: &Path, uid: u32) -> Option<Vec<u8>> {
        crate::message_store::read_raw(root, "acct", "INBOX", uid).unwrap()
    }

    /// A JMAP vault in the middle of things: a1/INBOX 1 and a1/Work 1 are one
    /// message in two folders (one blob), a2/INBOX 5 has its own; a1/INBOX 1
    /// still has its Maildir file (a conversion in progress), a1/INBOX 2 has
    /// only one, and a copy set aside in `orphaned/` is no message.
    #[test]
    fn storage_stats_counts_each_record_once_and_each_blob_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let eml = |id: &str| format!("Message-ID: <{id}@x.test>\r\nSubject: {id}\r\n\r\n{id}\r\n").into_bytes();
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        crate::message_store::write(root, "a1", "INBOX", 1, &eml("shared"), &[]).unwrap();
        crate::message_store::write(root, "a1", "INBOX", 2, &eml("maildir only"), &[]).unwrap();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        crate::message_store::write(root, "a1", "INBOX", 1, &eml("shared"), &[]).unwrap();
        crate::message_store::write(root, "a1", "Work", 1, &eml("shared"), &[]).unwrap();
        crate::message_store::write(root, "a2", "INBOX", 5, &eml("own"), &[]).unwrap();
        let orphaned = crate::message_store::mailbox_dir(root, "a1", "INBOX").join("orphaned");
        fs::create_dir_all(&orphaned).unwrap();
        fs::write(orphaned.join(format!("7{INFO_PREFIX}S.eml")), eml("set aside")).unwrap();

        let record = |account: &str, mailbox: &str, uid: u32| {
            fs::metadata(crate::message_store::mailbox_dir(root, account, mailbox).join(format!("jmap/{uid}.json"))).unwrap().len()
        };
        let bytes = |id: &str| eml(id).len() as u64;

        let all = storage_stats(root, None);
        assert_eq!(all.email_count, 4, "a1/INBOX 1 and 2, a1/Work 1, a2/INBOX 5");
        assert_eq!(
            all.total_bytes,
            bytes("shared") + bytes("maildir only") // the Maildir files
                + record("a1", "INBOX", 1) + record("a1", "Work", 1) + record("a2", "INBOX", 5)
                + bytes("shared") + bytes("own"), // each blob once
        );
        let a1 = storage_stats(root, Some("a1"));
        assert_eq!(a1.email_count, 3);
        assert_eq!(a1.total_bytes, bytes("shared") + bytes("maildir only") + record("a1", "INBOX", 1) + record("a1", "Work", 1) + bytes("shared"));
        let none = storage_stats(root, Some("nobody"));
        assert_eq!((none.email_count, none.total_bytes), (0, 0));
    }

    /// What backup put in the vault (an `archived` copy) is counted apart
    /// from what the download mode only cached. The backup card's "Backed
    /// up" and size are these: 2026-12-08 a run that saved 1,395 messages
    /// read "0 emails, 811 MB", the success counter beside the cache's size.
    #[test]
    fn storage_stats_counts_the_vaults_archived_copies_apart_from_the_cache() {
        for format in [Format::Maildir, Format::Jmap] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let eml = |id: &str| format!("Message-ID: <{id}@x.test>\r\nSubject: {id}\r\n\r\n{id}\r\n").into_bytes();
            let archived = vec!["archived".to_string()];
            crate::message_store::set_vault_format(root, format).unwrap();
            crate::message_store::write(root, "a1", "INBOX", 1, &eml("kept"), &archived).unwrap();
            crate::message_store::write(root, "a1", "INBOX", 2, &eml("cached"), &[]).unwrap();
            crate::message_store::write(root, "a1", "Work", 3, &eml("kept too"), &archived).unwrap();

            let stats = storage_stats(root, Some("a1"));
            let app = tempfile::tempdir().unwrap();
            let reg = VaultRegistry::open(app.path(), root);
            let known = known_storage_stats(&reg, root, "a1");
            assert_eq!(serde_json::to_value(&known).unwrap(), serde_json::to_value(&stats).unwrap(), "{format:?}: the rows say what the walk says");
            let listings = reg.listing_count();
            known_storage_stats(&reg, root, "a1");
            assert_eq!(reg.listing_count(), listings, "{format:?}: the second answer lists nothing");
            assert_eq!(stats.email_count, 3, "{format:?}");
            assert_eq!(stats.vault_count, 2, "{format:?}");
            let inbox = crate::message_store::mailbox_dir(root, "a1", "INBOX");
            let cached = match format {
                Format::Maildir => eml("cached").len() as u64,
                Format::Jmap => fs::metadata(inbox.join("jmap/2.json")).unwrap().len() + eml("cached").len() as u64,
            };
            assert_eq!(stats.total_bytes - stats.vault_bytes, cached, "{format:?}: only the cached copy is left out");
        }
    }

    /// An account id that is not one plain path component can never lead
    /// `cur_path` out of `{root}/Maildir`: the account dir is always a direct
    /// child of it. (`C:` is only a traversal on Windows; on unix it is an
    /// ordinary name and this row is vacuous.)
    #[test]
    fn cur_path_keeps_a_hostile_account_id_inside_the_maildir() {
        let root = Path::new("/vault");
        let maildir = root.join("Maildir");
        for id in ["../../../../tmp/evil", "..", ".", "a/b", "a\\b", "", "C:", "C:\\evil", "a\0b"] {
            let cur = cur_path(root, id, "INBOX");
            let account = cur.parent().unwrap().parent().unwrap();
            assert_eq!(account.parent(), Some(maildir.as_path()), "{id:?} -> {cur:?}");
            let name = account.file_name().unwrap().to_str().unwrap();
            assert!(!name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0']), "{id:?} -> {name:?}");
        }
    }

    /// Legacy (raw email) and current (UUID) account dirs pass through byte
    /// for byte: sanitizing them would point at the wrong directory.
    #[test]
    fn cur_path_leaves_a_plain_account_id_untouched() {
        let root = Path::new("/vault");
        for id in ["user+tag@example.com", "3f2b8c1e-9d4a-4e7b-8a6f-1c2d3e4f5a6b"] {
            assert_eq!(cur_path(root, id, "INBOX"), root.join("Maildir").join(id).join("INBOX").join("cur"));
        }
    }

    #[test]
    fn a_vault_file_name_round_trips_through_the_builder() {
        assert_eq!(
            build_maildir_filename(12, &parse_flags_from_filename(&format!("12{INFO_PREFIX}AS.eml"))),
            format!("12{INFO_PREFIX}AS.eml")
        );
    }

    #[test]
    fn a_built_name_round_trips_through_the_readers() {
        let name = build_maildir_filename(12, &["seen".into(), "archived".into()]);
        assert!(name.starts_with("12"), "{name}");
        assert!(name.ends_with("2,AS.eml"), "{name}");
        assert_eq!(crate::maildir::vault_filename_uid(&name), Some(12));
        // parse_flags_from_filename also appends the IMAP alias for `seen`
        // (`\Seen`) — pre-existing behavior this task's separator refactor
        // does not touch; see the brief-defect note in the task report.
        assert_eq!(
            parse_flags_from_filename(&name),
            vec!["archived".to_string(), "seen".to_string(), "\\Seen".to_string()]
        );
    }

    #[test]
    fn flags_parse_under_both_separators() {
        let expected = vec!["archived".to_string(), "seen".to_string(), "\\Seen".to_string()];
        assert_eq!(parse_flags_from_filename("12:2,AS.eml"), expected);
        assert_eq!(parse_flags_from_filename("12;2,AS.eml"), expected);
    }

    #[test]
    fn deletes_only_requested_uids() {
        let tmp = tempfile::tempdir().unwrap();
        let (_app, reg) = registry(tmp.path());
        let cur = &cur_path(tmp.path(), "acct", "INBOX");
        fs::create_dir_all(cur).unwrap();
        fs::write(cur.join(format!("101{INFO_PREFIX}S")), b"x").unwrap();
        fs::write(cur.join(format!("102{INFO_PREFIX}")), b"x").unwrap();
        fs::write(cur.join(format!("103{INFO_PREFIX}S")), b"x").unwrap();
        // A uid that is a prefix of another must not be swept up.
        fs::write(cur.join(format!("1010{INFO_PREFIX}S")), b"x").unwrap();

        let mut uids = HashSet::new();
        uids.insert(101u32);
        uids.insert(103u32);

        let (removed, _) = delete_maildir_files(&reg, tmp.path(), "acct", "INBOX", &uids);

        assert_eq!(removed, 2);
        assert!(!cur.join(format!("101{INFO_PREFIX}S")).exists());
        assert!(!cur.join(format!("103{INFO_PREFIX}S")).exists());
        assert!(cur.join(format!("102{INFO_PREFIX}")).exists());
        assert!(cur.join(format!("1010{INFO_PREFIX}S")).exists(), "1010 must survive a purge of 101");
    }

    #[test]
    fn store_writes_atomically_then_removes_the_old_differently_named_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"one", &["seen".to_string()], true).unwrap());
        let cur = cur_path(root, "acct", "INBOX");
        assert!(cur.join(format!("7{INFO_PREFIX}S.eml")).exists());

        // Overwrite with new flags: exactly one file survives.
        assert!(store(&reg, root, "acct", "INBOX", 7, b"two", &["flagged".to_string(), "seen".to_string()], true).unwrap());
        let names: Vec<String> = fs::read_dir(&cur).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![format!("7{INFO_PREFIX}FS.eml")]);
        assert_eq!(fs::read(cur.join(format!("7{INFO_PREFIX}FS.eml"))).unwrap(), b"two");

        // Storing the same flags again (same target filename) still leaves
        // exactly one file, holding the latest content.
        assert!(store(&reg, root, "acct", "INBOX", 7, b"three", &["flagged".to_string(), "seen".to_string()], true).unwrap());
        let names: Vec<String> = fs::read_dir(&cur).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![format!("7{INFO_PREFIX}FS.eml")]);
        assert_eq!(fs::read(cur.join(format!("7{INFO_PREFIX}FS.eml"))).unwrap(), b"three");
    }

    #[test]
    fn store_removes_every_stale_file_for_the_uid_not_just_the_first() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        // Two files left behind for uid 7 by an earlier interrupted store.
        fs::write(cur.join(format!("7{INFO_PREFIX}S.eml")), b"old-a").unwrap();
        fs::write(cur.join(format!("7{INFO_PREFIX}AS.eml")), b"old-b").unwrap();

        assert!(store(&reg, root, "acct", "INBOX", 7, b"new", &["flagged".to_string()], true).unwrap());

        let names: Vec<String> = fs::read_dir(&cur).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec![format!("7{INFO_PREFIX}F.eml")], "both stale files must be swept, not just one");
        assert_eq!(fs::read(cur.join(format!("7{INFO_PREFIX}F.eml"))).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn store_into_a_read_only_dir_fails_and_keeps_the_old_file() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"one", &["seen".to_string()], true).unwrap());
        let cur = cur_path(root, "acct", "INBOX");

        let writable = fs::metadata(&cur).unwrap().permissions();
        let mut readonly = writable.clone();
        readonly.set_mode(0o555);
        fs::set_permissions(&cur, readonly).unwrap();

        let result = store(&reg, root, "acct", "INBOX", 7, b"two", &["flagged".to_string(), "seen".to_string()], true);

        // Restore before any assertion can short-circuit, so tempdir cleanup
        // (which needs to delete files inside `cur`) never fails.
        fs::set_permissions(&cur, writable).unwrap();

        if result.is_ok() {
            return; // running as root: permissions aren't enforced, nothing to prove
        }
        assert!(result.is_err());
        assert_eq!(fs::read(cur.join(format!("7{INFO_PREFIX}S.eml"))).unwrap(), b"one", "the old file must survive a failed write");
    }

    #[test]
    fn list_and_delete_ignore_non_canonical_uid_prefixes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("07{INFO_PREFIX}S.eml")), b"x").unwrap();
        fs::write(cur.join(format!("+7{INFO_PREFIX}S.eml")), b"x").unwrap();
        fs::write(cur.join(format!("7{INFO_PREFIX}S.eml")), b"x").unwrap();

        let (_app, reg) = registry(root);
        let listed = list(&reg, root, "acct", "INBOX", None).unwrap();
        assert_eq!(listed.len(), 1, "only the canonical name is a vault row");
        assert_eq!(listed[0].uid, 7);
        let on_disk = list_on_disk(root, "acct", "INBOX", None).unwrap();
        assert_eq!(on_disk.len(), 1, "only the canonical name is a vault row");

        let mut uids = HashSet::new();
        uids.insert(7u32);
        let (removed, _) = delete_maildir_files(&reg, root, "acct", "INBOX", &uids);
        assert_eq!(removed, 1);
        assert!(!cur.join(format!("7{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join(format!("07{INFO_PREFIX}S.eml")).exists(), "leading zero must not be swept as uid 7");
        assert!(cur.join(format!("+7{INFO_PREFIX}S.eml")).exists(), "leading + must not be swept as uid 7");
    }

    #[test]
    fn store_without_overwrite_skips_an_existing_uid() {
        run_both(|root, _| {
            let (_app, reg) = registry(root);
            assert!(store(&reg, root, "acct", "INBOX", 7, b"one", &[], false).unwrap());
            assert!(!store(&reg, root, "acct", "INBOX", 7, b"two", &[], false).unwrap(), "must skip, not overwrite");
            assert_eq!(held_bytes(root, 7), Some(b"one".to_vec()));
            // An unverified mailbox (a fresh registry) asks the disk instead.
            let (_app, fresh) = registry(root);
            assert!(!store(&fresh, root, "acct", "INBOX", 7, b"two", &[], false).unwrap());
            assert_eq!(held_bytes(root, 7), Some(b"one".to_vec()));
        });
    }

    // -- the writers keep the vault registry current --

    fn sets(reg: &VaultRegistry, root: &Path) -> (Vec<u32>, Vec<u32>) {
        reg.uid_sets(root, "acct", "INBOX").unwrap()
    }

    #[test]
    fn a_store_on_a_verified_mailbox_answers_from_the_registry_not_a_sweep() {
        run_both(|root, _| {
            let (_app, reg) = registry(root);
            assert!(store(&reg, root, "acct", "INBOX", 1, b"one", &[], false).unwrap());
            assert_eq!(sets(&reg, root), (vec![1], vec![]));
            assert_eq!(reg.listing_count(), 1);

            // Planted behind the registry's back. A sweep would find it and skip;
            // on a verified mailbox the miss is authoritative and the store writes.
            let cur = cur_path(root, "acct", "INBOX");
            fs::create_dir_all(&cur).unwrap();
            fs::write(cur.join(format!("5{INFO_PREFIX}S.eml")), b"planted").unwrap();
            assert!(store(&reg, root, "acct", "INBOX", 5, b"five", &[], false).unwrap(), "no directory sweep on a verified mailbox");
            assert!(!store(&reg, root, "acct", "INBOX", 1, b"again", &[], false).unwrap(), "a live row skips with no fs access");
            assert_eq!(held_bytes(root, 1), Some(b"one".to_vec()));

            // Overwrite under new flags: the row's old name goes, the row follows.
            assert!(store(&reg, root, "acct", "INBOX", 1, b"two", &["archived".to_string()], true).unwrap());
            assert!(!cur.join(format!("1{INFO_PREFIX}.eml")).exists());
            assert_eq!(held_bytes(root, 1), Some(b"two".to_vec()));

            assert_eq!(sets(&reg, root), (vec![1, 5], vec![1]));
            assert_eq!(reg.listing_count(), 1, "every answer came from the registry");
        });
    }

    #[test]
    fn set_flags_and_delete_keep_a_verified_mailbox_current() {
        run_both(|root, format| {
            let (_app, reg) = registry(root);
            assert!(store(&reg, root, "acct", "INBOX", 7, b"seven", &[], true).unwrap());
            assert_eq!(sets(&reg, root), (vec![7], vec![]));

            assert!(set_flags(&reg, root, "acct", "INBOX", 7, &["archived".to_string(), "seen".to_string()]).unwrap());
            assert!(!set_flags(&reg, root, "acct", "INBOX", 7, &["archived".to_string(), "seen".to_string()]).unwrap(), "already so");
            assert_eq!(sets(&reg, root), (vec![7], vec![7]));
            let mailbox_dir = crate::message_store::mailbox_dir(root, "acct", "INBOX");
            let held = match format {
                Format::Maildir => cur_path(root, "acct", "INBOX").join(format!("7{INFO_PREFIX}AS.eml")),
                Format::Jmap => mailbox_dir.join("jmap").join("7.json"),
            };
            assert_eq!(reg.resolve(root, "acct", "INBOX", 7), Some(Some(held)));

            assert!(delete(&reg, root, "acct", "INBOX", 7).unwrap());
            assert_eq!(sets(&reg, root), (vec![], vec![]));
            assert_eq!(reg.listing_count(), 1);
        });
    }

    /// Every read, list and write path of the registry-backed API, alike in
    /// both formats: what the app's list, open and flag paths call.
    #[test]
    fn reads_lists_and_flag_changes_answer_alike_in_both_formats() {
        run_both(|root, _| {
            let (_app, reg) = registry(root);
            let seen = vec!["seen".to_string()];
            for (uid, subject, flags) in [(3, "three", seen.clone()), (5, "five", vec!["archived".to_string(), "flagged".to_string()])] {
                assert!(store(&reg, root, "acct", "INBOX", uid, &light_batch_eml(subject), &flags, true).unwrap());
            }
            let (name, raw) = read_resolved(&reg, root, "acct", "INBOX", 5).unwrap().unwrap();
            assert_eq!(raw, light_batch_eml("five"));
            assert_eq!(name, format!("5{INFO_PREFIX}AF.eml"), "the name its flags read off");
            assert_eq!(read_eml(&reg, root, "acct", "INBOX", 3).unwrap(), light_batch_eml("three"));
            assert_eq!(read_message(&reg, root, "acct", "INBOX", 4, false).unwrap(), None);

            let full = read(&reg, root, "acct", "INBOX", 5).unwrap().unwrap();
            assert_eq!(full.flags, vec!["archived", "flagged", "\\Flagged"]);
            let light = read_light(&reg, root, "acct", "INBOX", 3).unwrap().unwrap();
            assert_eq!((light.subject.as_str(), light.flags.clone()), ("three", vec!["seen".to_string(), "\\Seen".to_string()]));
            let batch = read_light_batch(&reg, root, "acct", "INBOX", &[5, 4, 3]).unwrap();
            assert_eq!(batch.iter().map(|e| e.as_ref().map(|e| e.uid)).collect::<Vec<_>>(), vec![Some(5), None, Some(3)]);
            assert!(batch[0].as_ref().unwrap().is_archived);

            let listed: Vec<(u32, Vec<String>, bool)> =
                list(&reg, root, "acct", "INBOX", None).unwrap().into_iter().map(|s| (s.uid, s.flags, s.is_archived)).collect();
            let on_disk: Vec<(u32, Vec<String>, bool)> =
                list_on_disk(root, "acct", "INBOX", None).unwrap().into_iter().map(|s| (s.uid, s.flags, s.is_archived)).collect();
            assert_eq!(listed, on_disk);
            assert_eq!(listed[1], (5, vec!["archived".to_string(), "flagged".to_string(), "\\Flagged".to_string()], true));
            assert_eq!(list(&reg, root, "acct", "INBOX", Some("archived")).unwrap().len(), 1);
            let rows = reg.light_rows(root, "acct", "INBOX", None).unwrap();
            assert_eq!(rows[1]["isArchived"], true);
            assert_eq!(rows[0]["flags"], serde_json::json!(["seen", "\\Seen"]));
            assert_eq!(reg.parse_count(), 2);

            // A flag change: no relisting, no reparse, and every reader sees it.
            assert!(set_flags(&reg, root, "acct", "INBOX", 3, &["seen".to_string(), "archived".to_string()]).unwrap());
            assert_eq!(sets(&reg, root), (vec![3, 5], vec![3, 5]));
            let rows = reg.light_rows(root, "acct", "INBOX", Some(&[3])).unwrap();
            assert_eq!(rows[0]["isArchived"], true);
            assert_eq!((reg.listing_count(), reg.parse_count()), (1, 2), "no relisting, no reparse");
            assert!(read(&reg, root, "acct", "INBOX", 3).unwrap().unwrap().flags.contains(&"archived".to_string()));
            assert!(exists(root, "acct", "INBOX", 3));

            // A fresh registry lists the disk and finds the same.
            let (_app2, fresh) = registry(root);
            assert_eq!(sets(&fresh, root), (vec![3, 5], vec![3, 5]));
            assert!(delete(&fresh, root, "acct", "INBOX", 3).unwrap());
            assert!(!exists(root, "acct", "INBOX", 3));
            assert_eq!(held_bytes(root, 3), None);
        });
    }

    /// A delete in a mixed mailbox takes both copies of the uid: a record left
    /// behind would bring the message back on the next listing.
    #[test]
    fn delete_takes_the_other_formats_copy_too() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"Subject: maildir\r\n\r\nm", &[], true).unwrap());
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        // A plain `write` keeps the Maildir copy beside the record.
        crate::message_store::write(root, "acct", "INBOX", 7, b"Subject: record\r\n\r\nr", &[]).unwrap();
        let (_app2, reg) = registry(root);
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), b"Subject: record\r\n\r\nr");
        assert!(delete(&reg, root, "acct", "INBOX", 7).unwrap());
        assert_eq!(held_bytes(root, 7), None, "neither copy is left");
        let (_app3, fresh) = registry(root);
        assert_eq!(sets(&fresh, root), (vec![], vec![]));
    }

    /// The `Scheduled` outbox is a vault mailbox like any other: the scheduled
    /// handler stores, checks and deletes through these, the send worker reads
    /// through `read_eml`.
    #[test]
    fn scheduled_outbox_reads_raw_in_jmap_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        let raw = b"From: me@x.test\r\nTo: you@x.test\r\nSubject: later\r\n\r\nsend me at nine\r\n".to_vec();
        let draft = ["draft".to_string(), "seen".to_string()];
        assert!(!exists(root, "acct", "Scheduled", 1));
        assert!(store(&reg, root, "acct", "Scheduled", 1, &raw, &draft, true).unwrap());
        assert!(exists(root, "acct", "Scheduled", 1));
        assert!(crate::message_store::mailbox_dir(root, "acct", "Scheduled").join("jmap").join("1.json").is_file());
        assert_eq!(read_eml(&reg, root, "acct", "Scheduled", 1).unwrap(), raw, "the exact bytes");
        assert!(delete(&reg, root, "acct", "Scheduled", 1).unwrap());
        assert!(!exists(root, "acct", "Scheduled", 1));
    }

    /// A Maildir-format store into a mailbox that still holds the uid as a JMAP
    /// record must replace the record (after verifying the new file), or the
    /// record keeps winning every listing while the registry serves `cur/`.
    #[test]
    fn a_maildir_store_over_a_record_replaces_it_and_every_reader_agrees() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        let seen = ["seen".to_string()];
        assert!(store(&reg, root, "acct", "INBOX", 7, b"Subject: old\r\n\r\nold", &seen, true).unwrap());
        let mailbox = crate::message_store::mailbox_dir(root, "acct", "INBOX");
        let record = mailbox.join("jmap").join("7.json");
        assert!(record.is_file());
        assert_eq!(sets(&reg, root), (vec![7], vec![]), "the registry lists the mailbox: verified, its row names the record");
        assert_eq!(reg.known("acct", "INBOX", 7), Some(Some("7.json".to_string())));

        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        let new = b"Subject: new\r\n\r\nnew";

        // Verify refused: the record stays the copy every reader reads.
        crate::message_store::FAIL_VERIFY.with(|fail| fail.set(true));
        let refused = store(&reg, root, "acct", "INBOX", 7, new, &seen, true);
        crate::message_store::FAIL_VERIFY.with(|fail| fail.set(false));
        assert!(refused.is_err(), "{refused:?}");
        assert!(record.is_file(), "the record goes only after the new file verified");
        assert_eq!(held_bytes(root, 7), Some(b"Subject: old\r\n\r\nold".to_vec()));
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), b"Subject: old\r\n\r\nold");

        assert!(store(&reg, root, "acct", "INBOX", 7, new, &seen, true).unwrap());
        assert!(!record.exists(), "verified: the record goes");
        let listed = crate::message_store::list(root, "acct", "INBOX").unwrap();
        assert_eq!(listed.iter().map(|e| e.name.clone()).collect::<Vec<_>>(), vec![format!("7{INFO_PREFIX}S.eml")]);
        assert_eq!(held_bytes(root, 7), Some(new.to_vec()));
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), new, "the registry serves the same bytes");
        assert_eq!(reg.known("acct", "INBOX", 7), Some(Some(format!("7{INFO_PREFIX}S.eml"))));
        let (_app2, fresh) = registry(root);
        assert_eq!(read_eml(&fresh, root, "acct", "INBOX", 7).unwrap(), new);
        assert_eq!(sets(&fresh, root), (vec![7], vec![]));
    }

    /// The record that will not go (its removal fails after the new file
    /// verified) still wins every listing: the registry must not keep serving
    /// the file it does not name, so the mailbox is relisted.
    #[test]
    fn a_record_that_will_not_go_does_not_split_the_registry_from_the_listings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"Subject: old\r\n\r\nold", &[], true).unwrap());
        assert_eq!(sets(&reg, root), (vec![7], vec![]));
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();

        crate::message_store::FAIL_DROP_OTHER.with(|fail| fail.set(true));
        let stored = store(&reg, root, "acct", "INBOX", 7, b"Subject: new\r\n\r\nnew", &[], true);
        crate::message_store::FAIL_DROP_OTHER.with(|fail| fail.set(false));
        assert!(stored.unwrap());
        assert!(crate::message_store::mailbox_dir(root, "acct", "INBOX").join("jmap").join("7.json").is_file(), "the record stayed");
        // Listings serve the record; so must the registry.
        assert_eq!(held_bytes(root, 7), Some(b"Subject: old\r\n\r\nold".to_vec()));
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), b"Subject: old\r\n\r\nold");
    }

    /// `maildir_store_raw` (no overwrite) must see a record as "already held"
    /// in a Maildir vault too, whether or not the registry has listed it.
    #[test]
    fn a_maildir_store_without_overwrite_skips_a_uid_a_record_holds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"Subject: kept\r\n\r\nkept", &[], true).unwrap());
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        let (_app2, fresh) = registry(root);
        assert!(!store(&fresh, root, "acct", "INBOX", 7, b"Subject: other\r\n\r\nother", &[], false).unwrap());
        let cur = cur_path(root, "acct", "INBOX");
        assert!(crate::message_store::leaf_names(&cur, 7).is_empty(), "no second copy beside the record");
        assert_eq!(held_bytes(root, 7), Some(b"Subject: kept\r\n\r\nkept".to_vec()));
    }

    /// One sha256 of the message per store: the digest the record build makes
    /// is the one the blob is stored under; a store that replaces a Maildir
    /// copy adds the one re-hash of the stored blob that verifies it.
    #[test]
    fn a_jmap_store_hashes_the_message_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let raw = light_batch_eml("hashed");
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, &raw, &[], true).unwrap());
        assert!(store(&reg, root, "acct", "INBOX", 8, &raw, &[], true).unwrap());

        crate::jmap_store::blobs::reset_hash_count();
        assert!(store(&reg, root, "acct", "INBOX", 9, &raw, &[], true).unwrap());
        assert_eq!(crate::jmap_store::blobs::hash_count(), 0, "a Maildir store hashes nothing");

        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        crate::jmap_store::blobs::reset_hash_count();
        assert!(store(&reg, root, "acct", "INBOX", 10, &raw, &[], true).unwrap());
        assert_eq!(crate::jmap_store::blobs::hash_count(), 1, "build and put share one digest");

        crate::jmap_store::blobs::reset_hash_count();
        assert!(store(&reg, root, "acct", "INBOX", 10, &raw, &[], true).unwrap(), "an overwrite of a record");
        assert_eq!(crate::jmap_store::blobs::hash_count(), 1);

        crate::jmap_store::blobs::reset_hash_count();
        assert!(store(&reg, root, "acct", "INBOX", 7, &raw, &[], true).unwrap(), "replaces the Maildir copy of uid 7");
        assert_eq!(crate::jmap_store::blobs::hash_count(), 2, "the digest, and the verify of the stored blob");
        assert!(!crate::message_store::mailbox_dir(root, "acct", "INBOX").join("cur").join(format!("7{INFO_PREFIX}.eml")).exists());
    }

    /// Plan B 7a D3 for the fetch's cache writes: the parse, the hash and the
    /// blob write happen in `prepare_store`, before the mailbox lock; the
    /// part under the lock (`store_prepared`) hashes nothing and writes the
    /// record, with `store`'s answer and registry upkeep.
    #[test]
    fn a_prepared_store_does_its_hashing_before_the_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        let raw = light_batch_eml("prepared");
        let blob = crate::jmap_store::blobs::blob_path(root, &crate::jmap_store::blobs::blob_id(&raw));

        crate::jmap_store::blobs::reset_hash_count();
        let prepared = prepare_store(root, "acct", "INBOX", 7, raw.clone(), &["seen".to_string()]).unwrap();
        assert_eq!(crate::jmap_store::blobs::hash_count(), 1, "the one digest is made ahead");
        assert!(blob.is_file(), "the blob is stored ahead");
        assert!(crate::message_store::find(root, "acct", "INBOX", 7).is_none(), "no record before the commit");

        crate::jmap_store::blobs::reset_hash_count();
        assert!(store_prepared(&reg, root, "acct", "INBOX", &prepared, &["seen".to_string()], false).unwrap());
        assert_eq!(crate::jmap_store::blobs::hash_count(), 0, "nothing is hashed under the lock");
        let entry = crate::message_store::find(root, "acct", "INBOX", 7).unwrap();
        assert_eq!((entry.name.as_str(), entry.flags.contains(&"seen".to_string())), ("7.json", true));
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), raw);
        assert_eq!(reg.known("acct", "INBOX", 7), Some(Some("7.json".to_string())), "the registry row follows");

        // Held already, no overwrite: nothing written, as `store` answers.
        let again = prepare_store(root, "acct", "INBOX", 7, light_batch_eml("other"), &[]).unwrap();
        assert!(!store_prepared(&reg, root, "acct", "INBOX", &again, &[], false).unwrap());
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), raw);
    }

    /// A message prepared for a JMAP vault that turned Maildir before the
    /// commit (a conversion back started) lands as a Maildir file.
    #[test]
    fn a_store_prepared_for_another_format_is_stored_the_plain_way() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        let raw = light_batch_eml("switched");
        let prepared = prepare_store(root, "acct", "INBOX", 7, raw.clone(), &[]).unwrap();
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        assert!(store_prepared(&reg, root, "acct", "INBOX", &prepared, &[], false).unwrap());
        assert_eq!(crate::message_store::find(root, "acct", "INBOX", 7).unwrap().name, format!("7{INFO_PREFIX}.eml"));
        assert_eq!(read_eml(&reg, root, "acct", "INBOX", 7).unwrap(), raw);
    }

    /// Plan A Task 14: a prepared message's server ids go into its record in
    /// the record's own commit; a uid already held gets them only when they
    /// differ (no rewrite otherwise), its registry row kept; a Maildir vault
    /// gets no record and nothing beside its file.
    #[test]
    fn store_prepared_records_server_ids_once_and_only_in_a_jmap_vault() {
        let ids = |e: &str| crate::jmap_store::record::ServerIds { email_id: e.into(), blob_id: format!("G{e}"), thread_id: Some(format!("T{e}")) };
        {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
            let (_app, reg) = registry(root);
            let record = |uid: u32| crate::message_store::mailbox_dir(root, "acct", "INBOX").join("jmap").join(format!("{uid}.json"));
            let server = |uid: u32| serde_json::from_slice::<serde_json::Value>(&fs::read(record(uid)).unwrap()).unwrap()["server"].clone();
            let stamp = |uid: u32| (fs::read(record(uid)).unwrap(), fs::metadata(record(uid)).unwrap().modified().unwrap());

            let prepared = prepare_store(root, "acct", "INBOX", 7, light_batch_eml("ids"), &[]).unwrap().with_server_ids(ids("e7"));
            assert!(store_prepared(&reg, root, "acct", "INBOX", &prepared, &[], false).unwrap());
            assert_eq!(server(7), serde_json::json!({"emailId": "e7", "blobId": "Ge7", "threadId": "Te7"}));

            // Opened again: held, the same ids, nothing rewritten.
            let before = stamp(7);
            std::thread::sleep(std::time::Duration::from_millis(20));
            let again = prepare_store(root, "acct", "INBOX", 7, light_batch_eml("ids"), &[]).unwrap().with_server_ids(ids("e7"));
            assert!(!store_prepared(&reg, root, "acct", "INBOX", &again, &[], false).unwrap());
            assert_eq!(stamp(7), before);

            // Cached before its ids were known: the next store of it adds them.
            assert!(store(&reg, root, "acct", "INBOX", 8, &light_batch_eml("old"), &[], false).unwrap());
            assert_eq!(server(8), serde_json::Value::Null);
            let later = prepare_store(root, "acct", "INBOX", 8, light_batch_eml("old"), &[]).unwrap().with_server_ids(ids("e8"));
            assert!(!store_prepared(&reg, root, "acct", "INBOX", &later, &[], false).unwrap());
            assert_eq!(server(8)["emailId"], serde_json::json!("e8"));
            assert_eq!(read_eml(&reg, root, "acct", "INBOX", 8).unwrap(), light_batch_eml("old"));
            assert_eq!(reg.known("acct", "INBOX", 8), Some(Some("8.json".to_string())), "the registry row stays");
        }

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Maildir).unwrap();
        let (_app, reg) = registry(root);
        let jmap = crate::message_store::mailbox_dir(root, "acct", "INBOX").join("jmap");
        let prepared = prepare_store(root, "acct", "INBOX", 7, light_batch_eml("ids"), &[]).unwrap().with_server_ids(ids("e7"));
        assert!(store_prepared(&reg, root, "acct", "INBOX", &prepared, &[], false).unwrap());
        assert!(!store_prepared(&reg, root, "acct", "INBOX", &prepared, &[], false).unwrap());
        assert!(!jmap.exists(), "a Maildir vault keeps no record and no server ids");
        assert_eq!(crate::message_store::find(root, "acct", "INBOX", 7).unwrap().name, format!("7{INFO_PREFIX}.eml"));
    }

    /// `migrate_json_to_eml` runs at every app start and removes a `.json`
    /// with no `rawSource`: a JMAP record is never one of its sidecars.
    #[test]
    fn migrate_json_to_eml_leaves_records_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        let (_app, reg) = registry(root);
        assert!(store(&reg, root, "acct", "INBOX", 7, b"Subject: kept\r\n\r\nbody", &[], true).unwrap());
        let record = crate::message_store::mailbox_dir(root, "acct", "INBOX").join("jmap").join("7.json");
        let before = fs::read(&record).unwrap();
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let summary = migrate_json_to_eml(&reg, root, &noop_gate).unwrap();
        assert!(summary.contains("Migrated: 0") && summary.contains("Skipped (no rawSource): 0") && summary.contains("Errors: 0"), "{summary}");
        assert_eq!(fs::read(&record).unwrap(), before, "the record is untouched");
        assert_eq!(held_bytes(root, 7), Some(b"Subject: kept\r\n\r\nbody".to_vec()));
    }

    /// `migrate_email_dirs` removes the email-keyed account dir after its move:
    /// a JMAP vault's records must move too, or they go with it.
    #[test]
    fn migrate_email_dirs_carries_records() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        crate::message_store::write(root, "user@example.com", "INBOX", 3, b"Subject: moved\r\n\r\nbody", &["seen".to_string()]).unwrap();
        let (_app, reg) = registry(root);
        let map: HashMap<String, String> = [("user@example.com".to_string(), "uuid-123".to_string())].into_iter().collect();
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        assert_eq!(migrate_email_dirs(&reg, root, &map, &noop_gate).unwrap(), 1);
        assert!(!account_dir(&root.join("Maildir"), "user@example.com").exists());
        assert_eq!(crate::message_store::read_raw(root, "uuid-123", "INBOX", 3).unwrap(), Some(b"Subject: moved\r\n\r\nbody".to_vec()));
        assert_eq!(crate::message_store::find(root, "uuid-123", "INBOX", 3).unwrap().flags, vec!["seen", "\\Seen"]);
    }

    #[test]
    fn delete_maildir_files_drops_only_the_removed_uids_from_a_verified_mailbox() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        for uid in [1, 2, 3] {
            assert!(store(&reg, root, "acct", "INBOX", uid, b"x", &[], true).unwrap());
        }
        assert_eq!(sets(&reg, root).0, vec![1, 2, 3]);

        let uids: HashSet<u32> = [1, 3, 99].into_iter().collect();
        assert_eq!(delete_maildir_files(&reg, root, "acct", "INBOX", &uids).0, 2);
        assert_eq!(sets(&reg, root).0, vec![2]);
        assert_eq!(reg.listing_count(), 1);
    }

    // -- read_light_batch (moved from src-tauri/src/light_batch_tests.rs) --

    #[test]
    fn a_uid_missing_from_the_listing_is_never_looked_up_again() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();

        // The listing is taken before this file exists.
        let files = maildir::uid_file_map(&cur);
        fs::write(cur.join(format!("7{INFO_PREFIX}S.eml")), light_batch_eml("seven")).unwrap();

        let out = read_light_listed(&cur, &files, 7);
        assert!(
            out.is_none(),
            "a uid absent from the listing must not be looked up again, even though a file for it exists now"
        );
    }

    fn light_batch_eml(subject: &str) -> Vec<u8> {
        format!("From: A <a@x.test>\r\nTo: b@x.test\r\nSubject: {subject}\r\nMessage-ID: <{subject}@x.test>\r\nDate: Sat, 12 Sep 2026 10:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nbody of {subject}\r\n").into_bytes()
    }

    #[test]
    fn batch_keeps_one_slot_per_requested_uid_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}S.eml")), light_batch_eml("five")).unwrap();
        fs::write(cur.join(format!("9{INFO_PREFIX}AF.eml")), light_batch_eml("nine")).unwrap();
        fs::write(cur.join("12.eml"), light_batch_eml("legacy")).unwrap(); // no colon: not a vault row
        fs::write(cur.join(format!("14{INFO_PREFIX}.eml")), b"\xff\xfe not mime at all").unwrap();

        let (_app, reg) = registry(root);
        let out = read_light_batch(&reg, root, "acct", "INBOX", &[9, 404, 5, 12, 14]).unwrap();
        let on_disk = read_light_batch_on_disk(root, "acct", "INBOX", &[9, 404, 5, 12, 14]);
        assert_eq!(serde_json::to_value(&out).unwrap(), serde_json::to_value(&on_disk).unwrap());
        assert_eq!(out.len(), 5);
        let nine = out[0].as_ref().expect("uid 9");
        assert_eq!(nine.uid, 9);
        assert_eq!(nine.subject, "nine");
        assert!(nine.flags.iter().any(|f| f == "archived"));
        assert!(nine.flags.iter().any(|f| f == "\\Flagged"));
        assert!(out[1].is_none(), "missing uid");
        assert_eq!(out[2].as_ref().expect("uid 5").text.as_deref().map(str::trim), Some("body of five"));
        assert!(out[3].is_none(), "legacy name without colon stays invisible, as before");
    }

    #[test]
    fn visiting_a_folder_stops_reading_when_the_visitor_says_stop() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        for uid in 1..=5u32 {
            fs::write(cur.join(format!("{uid}{INFO_PREFIX}.eml")), light_batch_eml(&format!("m{uid}"))).unwrap();
        }

        let mut seen = Vec::new();
        for_each_light_on_disk(root, "acct", "INBOX", &[1, 2, 3, 4, 5], |email| {
            seen.push(email.map(|e| e.uid));
            seen.len() < 2
        });
        assert_eq!(seen, vec![Some(1), Some(2)], "no message past the one the visitor stopped on is read");

        let mut all = Vec::new();
        for_each_light_on_disk(root, "acct", "INBOX", &[5, 404, 1], |email| {
            all.push(email.map(|e| e.uid));
            true
        });
        assert_eq!(all, vec![Some(5), None, Some(1)], "one visit per requested uid, in order");
    }

    /// A held file that will not read is that file's empty slot, not the
    /// folder's failure; the rest of the batch still answers.
    #[cfg(unix)]
    #[test]
    fn a_held_file_that_will_not_read_empties_only_its_own_slot() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}S.eml")), light_batch_eml("five")).unwrap();
        let locked = cur.join(format!("7{INFO_PREFIX}S.eml"));
        fs::write(&locked, light_batch_eml("seven")).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let (_app, reg) = registry(root);
        let out = read_light_batch(&reg, root, "acct", "INBOX", &[5, 7, 9]);
        let as_root = fs::read(&locked).is_ok();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
        if as_root {
            return; // permissions aren't enforced, nothing to prove
        }
        let out = out.expect("one unreadable file does not fail the batch");
        assert!(out[0].is_some() && out[1].is_none() && out[2].is_none());
        let out = read_light_batch(&reg, root, "acct", "INBOX", &[5, 7, 9]).unwrap();
        assert!(out[0].is_some() && out[1].is_some());
        assert!(out[2].is_none(), "a verified miss is an empty slot");
    }

    #[test]
    fn batch_matches_the_per_uid_lookup_it_replaces() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        for uid in 1..=40u32 {
            fs::write(cur.join(format!("{uid}{INFO_PREFIX}S.eml")), light_batch_eml(&format!("m{uid}"))).unwrap();
        }
        let uids: Vec<u32> = (0..=41).rev().collect();
        let (_app, reg) = registry(root);
        let batch = read_light_batch(&reg, root, "acct", "INBOX", &uids).unwrap();
        for (i, uid) in uids.iter().enumerate() {
            let single = find_by_uid(&cur, *uid).and_then(|p| {
                let name = p.file_name()?.to_string_lossy().to_string();
                parse_eml_bytes_light(&fs::read(&p).ok()?, *uid, parse_flags_from_filename(&name)).ok()
            });
            assert_eq!(
                serde_json::to_value(&batch[i]).unwrap(),
                serde_json::to_value(&single).unwrap(),
                "uid {uid}"
            );
        }
    }

    // -- Attachment cache --

    const PLAIN_EMAIL: &[u8] = b"From: alice@example.com\r\n\
Subject: Hello\r\n\
Date: Wed, 19 Feb 2026 10:00:00 +0000\r\n\
Content-Type: text/plain\r\n\
\r\n\
Hello, World!";

    fn multipart_with_attachment() -> Vec<u8> {
        b"From: bob@example.com\r\n\
Subject: With attachment\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"BOUNDARY\"\r\n\
\r\n\
--BOUNDARY\r\n\
Content-Type: text/plain\r\n\
\r\n\
Body text\r\n\
--BOUNDARY\r\n\
Content-Type: application/pdf; name=\"report.pdf\"\r\n\
Content-Disposition: attachment; filename=\"report.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
JVBERi0xLjQK\r\n\
--BOUNDARY--\r\n".to_vec()
    }

    fn photo_with_inline_and_pixel() -> Vec<u8> {
        b"From: dave@example.com\r\n\
Subject: Photo\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"MIX\"\r\n\
\r\n\
--MIX\r\n\
Content-Type: text/html\r\n\
\r\n\
<html><body><img src=\"cid:logo123\"></body></html>\r\n\
--MIX\r\n\
Content-Type: image/png; name=\"photo.png\"\r\n\
Content-Disposition: attachment; filename=\"photo.png\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgo=\r\n\
--MIX\r\n\
Content-Type: image/png\r\n\
Content-ID: <logo123>\r\n\
Content-Disposition: inline\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
iVBORw0KGgo=\r\n\
--MIX\r\n\
Content-Type: image/gif\r\n\
Content-Disposition: inline\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
R0lGODlhAQABAAAAACw=\r\n\
--MIX--\r\n".to_vec()
    }

    fn maildir_with(files: &[(u32, &[u8])]) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let cur = dir.path().join("cur");
        fs::create_dir_all(&cur).unwrap();
        for (uid, raw) in files {
            fs::write(cur.join(format!("{}{INFO_PREFIX}S", uid)), raw).unwrap();
        }
        (dir, cur, dir_path_cache())
    }

    fn eml_at(cur: &Path, uid: u32) -> Vec<u8> {
        fs::read(find_by_uid(cur, uid).unwrap()).unwrap()
    }

    fn dir_path_cache() -> PathBuf {
        tempfile::tempdir().unwrap().keep().join("attachment_cache")
    }

    fn leaf(p: &Path) -> String {
        p.file_name().unwrap().to_string_lossy().to_string()
    }

    #[test]
    fn cache_attachment_writes_the_part_once() {
        let (_d, cur, cache) = maildir_with(&[(7, &multipart_with_attachment())]);
        let path = cache_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap();
        // The file keeps the sender's name: a drag to Finder or into another
        // email carries this leaf, so the cache key lives in its folder.
        assert_eq!(leaf(&path), "report.pdf");
        assert_eq!(leaf(path.parent().unwrap()), "acct_INBOX_7_0");
        assert_eq!(fs::read(&path).unwrap(), b"%PDF-1.4\n");

        let again = cache_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap();
        assert_eq!(again, path);
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    }

    #[test]
    fn cache_attachment_keeps_a_hostile_filename_inside_the_cache() {
        let raw = String::from_utf8(multipart_with_attachment()).unwrap()
            .replace("filename=\"report.pdf\"", "filename=\"../../escape.pdf\"");
        let (_d, cur, cache) = maildir_with(&[(7, raw.as_bytes())]);
        let path = cache_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap();
        assert_eq!(path.parent().unwrap().parent().unwrap(), cache);
        assert_eq!(leaf(&path), "escape.pdf");
    }

    #[test]
    fn cached_attachment_in_reports_only_what_exists() {
        let (_d, cur, cache) = maildir_with(&[(7, &multipart_with_attachment())]);
        assert_eq!(cached_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap(), None);
        let path = cache_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap();
        assert_eq!(cached_attachment_in(&cache, &eml_at(&cur, 7), "acct", "INBOX", 7, 0).unwrap(), Some(path));
    }

    #[test]
    fn read_attachments_matches_the_single_read_per_slot_and_nulls_a_bad_index() {
        let root = tempfile::tempdir().unwrap();
        let cur = cur_path(root.path(), "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(build_maildir_filename(9, &[])), photo_with_inline_and_pixel()).unwrap();

        // Parts: 0 photo, 1 inline logo, 2 tracking pixel. Request order, a
        // repeat and an out-of-range index all keep their own slot.
        let (_app, reg) = registry(root.path());
        let got = read_attachments(&reg, root.path(), "acct", "INBOX", 9, &[2, 1, 7, 1]).unwrap();

        let one = |i| read_attachment(&reg, root.path(), "acct", "INBOX", 9, i).unwrap();
        assert_eq!(got, vec![Some(one(2)), Some(one(1)), None, Some(one(1))]);
        assert_eq!(got[1].as_deref(), Some("iVBORw0KGgo="));
        assert!(read_attachment(&reg, root.path(), "acct", "INBOX", 9, 7).is_err());

        let missing = read_attachments(&reg, root.path(), "acct", "INBOX", 8, &[0]).unwrap_err();
        assert_eq!(missing, "Email UID 8 not found");
    }

    #[test]
    fn stale_attachment_cache_files_are_the_old_unclaimed_ones_of_a_listed_mailbox() {
        let dir = tempfile::tempdir().unwrap();
        for (part, leaf) in [("acct_INBOX_5_0", "a.pdf"), ("acct_INBOX_7_0", "b.pdf"), ("acct_Sent_5_1", "c.pdf"), ("other_INBOX_5_0", "d.pdf"), ("acct_INBOX_x_0", "e.pdf"), ("junk", "f.pdf")] {
            fs::create_dir_all(dir.path().join(part)).unwrap();
            fs::write(dir.path().join(part).join(leaf), b"x").unwrap();
        }
        // The old flat layout: nothing looks a file up by that name any more,
        // so it goes whoever holds its message.
        fs::write(dir.path().join("acct_INBOX_7_1_old.pdf"), b"x").unwrap();
        let mailboxes = [("acct".to_string(), "INBOX".to_string()), ("acct".to_string(), "Sent".to_string())];
        let mut asked = Vec::new();
        let mut keep = |a: &str, m: &str, uid: u32| {
            asked.push(format!("{a}/{m}/{uid}"));
            uid == 7
        };
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);

        let mut stale: Vec<String> = stale_attachment_cache_files(dir.path(), &mailboxes, later, &mut keep)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        stale.sort();

        // uid 7 is claimed; `other` is no listed account; `x` is no uid; junk
        // has no place; a flat file is the old layout's.
        assert_eq!(stale, vec!["acct_INBOX_5_0".to_string(), "acct_INBOX_7_1_old.pdf".to_string(), "acct_Sent_5_1".to_string()]);
        asked.sort();
        assert_eq!(asked, vec!["acct/INBOX/5", "acct/INBOX/7", "acct/Sent/5"]);
        // Nothing is older than the epoch.
        assert!(stale_attachment_cache_files(dir.path(), &mailboxes, std::time::UNIX_EPOCH, &mut |_, _, _| false).is_empty());
        assert!(stale_attachment_cache_files(&dir.path().join("missing"), &mailboxes, later, &mut |_, _, _| false).is_empty());
    }

    #[test]
    fn export_writes_the_listed_parts_into_a_folder_of_their_own() {
        let (_d, cur, _c) = maildir_with(&[(9, &photo_with_inline_and_pixel())]);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Photo attachments");

        // Index 0 is the photo; 1 and 2 are the inline logo and the tracking
        // pixel the viewer filters out and therefore never asks for.
        let r = export_attachments(&eml_at(&cur, 9), 9, &[0], &dest, &mut |_, _| {}).unwrap();

        assert_eq!(r.files, vec!["photo.png".to_string()]);
        assert_eq!(Path::new(&r.dir), dest);
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 1);
        assert_eq!(fs::read(dest.join("photo.png")).unwrap(), b"\x89PNG\r\n\x1a\n".to_vec());
    }

    #[test]
    fn a_bulk_export_writes_only_real_attachments_and_skips_what_it_cannot_read() {
        let root = tempfile::tempdir().unwrap();
        let cur = cur_path(root.path(), "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(build_maildir_filename(9, &[])), photo_with_inline_and_pixel()).unwrap();
        fs::write(cur.join(build_maildir_filename(7, &[])), multipart_with_attachment()).unwrap();
        let (_app, reg) = registry(root.path());
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Invoices - Attachments");
        let messages = [9, 7, 8].map(|uid| ("acct".to_string(), "INBOX".to_string(), uid));

        let r = export_many_attachments(&messages, &dest, &mut |a, m, uid| read_body_eml(&reg, root.path(), a, m, uid), &mut |_| {}).unwrap();

        // The photo and the PDF; not the inline logo, not the pixel, and uid 8
        // is not in the vault at all.
        assert_eq!((r.files, r.skipped), (2, 1));
        let mut names: Vec<_> = fs::read_dir(&dest).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, vec!["photo.png".to_string(), "report.pdf".to_string()]);
    }

    #[test]
    fn a_bulk_export_that_found_nothing_leaves_no_folder() {
        let root = tempfile::tempdir().unwrap();
        let (_app, reg) = registry(root.path());
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Empty");
        let r = export_many_attachments(&[("acct".into(), "INBOX".into(), 1)], &dest, &mut |a, m, uid| read_body_eml(&reg, root.path(), a, m, uid), &mut |_| {}).unwrap();
        assert_eq!((r.files, r.skipped), (0, 1));
        assert!(!dest.exists());
    }

    #[test]
    fn a_second_export_never_writes_into_the_first_ones_folder() {
        let (_d, cur, _c) = maildir_with(&[(7, &multipart_with_attachment())]);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Attachments");

        let first = export_attachments(&eml_at(&cur, 7), 7, &[0], &dest, &mut |_, _| {}).unwrap();
        let second = export_attachments(&eml_at(&cur, 7), 7, &[0], &dest, &mut |_, _| {}).unwrap();

        assert_eq!(Path::new(&first.dir), dest);
        assert_eq!(leaf(Path::new(&second.dir)), "Attachments (1)");
        assert!(dest.join("report.pdf").exists());
        assert!(Path::new(&second.dir).join("report.pdf").exists());
    }

    #[test]
    fn two_parts_sharing_one_name_both_survive() {
        let raw = String::from_utf8(photo_with_inline_and_pixel()).unwrap()
            .replace("Content-ID: <logo123>\r\nContent-Disposition: inline",
                     "Content-Disposition: attachment; filename=\"photo.png\"");
        let (_d, cur, _c) = maildir_with(&[(9, raw.as_bytes())]);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Photo");

        let r = export_attachments(&eml_at(&cur, 9), 9, &[0, 1], &dest, &mut |_, _| {}).unwrap();

        assert_eq!(r.files, vec!["photo.png".to_string(), "photo (1).png".to_string()]);
    }

    /// The export's progress bar moves once per file, and names the file as
    /// it is on disk.
    #[test]
    fn export_reports_each_file_as_it_lands() {
        let raw = String::from_utf8(photo_with_inline_and_pixel()).unwrap()
            .replace("Content-ID: <logo123>\r\nContent-Disposition: inline",
                     "Content-Disposition: attachment; filename=\"photo.png\"");
        let (_d, cur, _c) = maildir_with(&[(9, raw.as_bytes())]);
        let out = tempfile::tempdir().unwrap();
        let mut seen = Vec::new();

        export_attachments(&eml_at(&cur, 9), 9, &[0, 1], &out.path().join("P"), &mut |done, name| seen.push((done, name.to_string()))).unwrap();

        assert_eq!(seen, vec![(1, "photo.png".to_string()), (2, "photo (1).png".to_string())]);
    }

    /// A bulk export counts messages, read or skipped, so its bar reaches the
    /// end even when a message could not be read.
    #[test]
    fn a_bulk_export_reports_every_message_it_went_through() {
        let root = tempfile::tempdir().unwrap();
        let cur = cur_path(root.path(), "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(build_maildir_filename(7, &[])), multipart_with_attachment()).unwrap();
        let (_app, reg) = registry(root.path());
        let out = tempfile::tempdir().unwrap();
        let messages = [7, 8].map(|uid| ("acct".to_string(), "INBOX".to_string(), uid));
        let mut seen = Vec::new();

        export_many_attachments(&messages, &out.path().join("B"), &mut |a, m, uid| read_body_eml(&reg, root.path(), a, m, uid), &mut |done| seen.push(done)).unwrap();

        assert_eq!(seen, vec![1, 2]);
    }

    #[test]
    fn a_hostile_filename_cannot_escape_the_export_folder() {
        let raw = String::from_utf8(multipart_with_attachment()).unwrap()
            .replace("filename=\"report.pdf\"", "filename=\"../../escape.pdf\"");
        let (_d, cur, _c) = maildir_with(&[(7, raw.as_bytes())]);
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Attachments");

        let r = export_attachments(&eml_at(&cur, 7), 7, &[0], &dest, &mut |_, _| {}).unwrap();

        assert_eq!(r.files, vec!["escape.pdf".to_string()]);
        assert!(dest.join("escape.pdf").exists());
        assert!(!out.path().parent().unwrap().join("escape.pdf").exists());
    }

    #[test]
    fn export_refuses_an_index_the_message_does_not_have() {
        let (_d, cur, _c) = maildir_with(&[(7, &multipart_with_attachment())]);
        let out = tempfile::tempdir().unwrap();
        let err = export_attachments(&eml_at(&cur, 7), 7, &[5], &out.path().join("A"), &mut |_, _| {}).unwrap_err();
        assert!(err.contains("out of range"), "{err}");
    }

    #[test]
    fn prefetch_walks_newest_first_and_skips_what_is_not_an_attachment() {
        let (_d, cur, cache) = maildir_with(&[
            (5, &multipart_with_attachment()),
            (9, &photo_with_inline_and_pixel()),
            (3, PLAIN_EMAIL),
        ]);
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let (written, seen) = prefetch_attachments_in(&cache, &cur, "acct", "INBOX", Marks::default(), &noop_gate).unwrap();
        let names: Vec<String> = written.iter().map(|p| leaf(p.parent().unwrap())).collect();
        // The photo only: the cid: logo is part of the HTML and the unnamed
        // 1x1 gif is a tracking pixel — neither is something the user attached.
        assert_eq!(names, vec!["acct_INBOX_9_0", "acct_INBOX_5_0"]);
        assert_eq!(seen, Marks { server: 9, import: 0 });
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 2);

        let (again, _) = prefetch_attachments_in(&cache, &cur, "acct", "INBOX", Marks::default(), &noop_gate).unwrap();
        assert!(again.is_empty());
    }

    #[test]
    fn prefetch_sweeps_only_above_the_uid_it_already_saw() {
        let (_d, cur, cache) = maildir_with(&[
            (5, &multipart_with_attachment()),
            (9, &photo_with_inline_and_pixel()),
        ]);
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let (written, _) = prefetch_attachments_in(&cache, &cur, "acct", "INBOX", Marks { server: 5, import: 0 }, &noop_gate).unwrap();
        assert_eq!(written.iter().map(|p| leaf(p.parent().unwrap())).collect::<Vec<_>>(), vec!["acct_INBOX_9_0"]);
    }

    /// An mbox import numbers from `IMPORT_UID_BASE`. Its uid sorting first
    /// must not become the mark that hides newer server mail below it.
    #[test]
    fn prefetch_keeps_imports_from_hiding_newer_server_mail() {
        let base = maildir::IMPORT_UID_BASE;
        let (_d, cur, cache) = maildir_with(&[
            (base, &multipart_with_attachment()),
            (9, &photo_with_inline_and_pixel()),
        ]);
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let (written, seen) = prefetch_attachments_in(&cache, &cur, "acct", "INBOX", Marks { server: 5, import: 0 }, &noop_gate).unwrap();
        assert_eq!(written.len(), 2, "the import and server uid 9 above the server mark");
        assert_eq!(seen, Marks { server: 9, import: base });

        let (_d2, cur2, cache2) = maildir_with(&[
            (base, &multipart_with_attachment()),
            (12, &photo_with_inline_and_pixel()),
        ]);
        let (written, _) = prefetch_attachments_in(&cache2, &cur2, "acct", "INBOX", seen, &noop_gate).unwrap();
        assert_eq!(written.iter().map(|p| leaf(p.parent().unwrap())).collect::<Vec<_>>(), vec!["acct_INBOX_12_0"], "new server mail is swept; the seen import is not");
    }

    // Task 2.6 fix round 1, I1: the per-file gate must hold each file's
    // *entire* read+parse+write, not just check-then-let-it-run unguarded.
    // Order probe (not timing): the fake gate flips "closed" only after the
    // first file's `work` has fully returned, simulating `vault_close`'s
    // flag landing between files, never mid-write. If `work` ran outside the
    // gate (the pre-fix shape), this test could not tell the difference —
    // the fix is what makes "closed flips right after work() returns, and
    // the next file's gate call sees it before its own work runs" observable
    // at all, since the signature no longer allows a bare pre-check.
    #[test]
    fn a_gate_error_between_files_stops_the_sweep_and_leaves_the_high_water_mark_untouched() {
        let root_dir = tempfile::tempdir().unwrap();
        let root = root_dir.path();
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}S")), multipart_with_attachment()).unwrap();
        fs::write(cur.join(format!("9{INFO_PREFIX}S")), photo_with_inline_and_pixel()).unwrap();

        let closed = std::sync::atomic::AtomicBool::new(false);
        let gate = |work: &mut dyn FnMut() -> Result<(), String>| -> Result<(), String> {
            if closed.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("E_VAULT_UNAVAILABLE: Mail storage folder unavailable: the vault is being moved".to_string());
            }
            let r = work();
            // Flip only after `work` (this file's whole read+parse+write)
            // has returned — never mid-write.
            closed.store(true, std::sync::atomic::Ordering::SeqCst);
            r
        };
        let high_water = std::sync::Mutex::new(Vec::new());
        let err = prefetch_attachments(root, "acct", "INBOX", &high_water, &gate).unwrap_err();
        assert!(err.starts_with("E_VAULT_UNAVAILABLE:"), "{err}");

        // Only uid 9 (processed first, newest-first) was cached; uid 5's
        // gate call never ran, so no attachment_cache write happened after
        // the flag flipped.
        let cache = root.join("attachment_cache");
        let mut entries: Vec<String> = fs::read_dir(&cache).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        entries.sort();
        assert_eq!(entries, vec!["acct_INBOX_9_0"]);

        // The high-water mark is not advanced on error — same contract as
        // before this fix, the next sweep starts from scratch.
        assert!(high_water.lock().unwrap().is_empty());
    }

    // ── Task 2.8: clear_cache / migrate_json_to_eml / migrate_email_dirs,
    // each per-file/per-mailbox gated (never one gate call around the whole
    // walk) ──────────────────────────────────────────────────────────────

    #[test]
    fn clear_cache_deletes_non_archived_skips_archived_and_orphaned() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();
        fs::write(cur.join(format!("2{INFO_PREFIX}AS.eml")), b"b").unwrap(); // archived: kept
        let orphan_dir = cur.parent().unwrap().join(maildir::ORPHAN_DIR);
        fs::create_dir_all(&orphan_dir).unwrap();
        fs::write(orphan_dir.join(format!("3{INFO_PREFIX}S.eml")), b"c").unwrap(); // orphaned: kept

        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let result = clear_cache(&reg, root, &noop_gate).unwrap();
        assert_eq!(result.deleted_count, 1);
        assert_eq!(result.skipped_archived, 1);
        assert!(!cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join(format!("2{INFO_PREFIX}AS.eml")).exists());
        assert!(orphan_dir.join(format!("3{INFO_PREFIX}S.eml")).exists());
    }

    // ── H3: evict_files / cache_copies (the eviction worker's disk side) ──

    /// The vault fixture every eviction test starts from: one mailbox with a
    /// cache copy (uid 1) and its `.decrypted` sidecar, an archived copy
    /// (uid 2), a draft (uid 3, `AD` as `DRAFT_FLAGS` writes it) and a bare
    /// `D` copy (uid 4), plus an orphaned copy that reuses uid 1.
    fn eviction_fixture(root: &Path) -> PathBuf {
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), b"Message-ID: <one@x>\r\nDate: Thu, 01 Jan 2015 00:00:00 +0000\r\n\r\nbody").unwrap();
        fs::write(cur.join(format!("2{INFO_PREFIX}AS.eml")), b"Message-ID: <two@x>\r\n\r\nb").unwrap();
        fs::write(cur.join(format!("3{INFO_PREFIX}AD.eml")), b"Message-ID: <three@x>\r\n\r\nc").unwrap();
        fs::write(cur.join(format!("4{INFO_PREFIX}D.eml")), b"Message-ID: <four@x>\r\n\r\nd").unwrap();
        crate::pgp::write_copy(&cur, 1, b"decrypted").unwrap();
        let orphan_dir = cur.parent().unwrap().join(maildir::ORPHAN_DIR);
        fs::create_dir_all(&orphan_dir).unwrap();
        fs::write(orphan_dir.join(format!("1{INFO_PREFIX}S.eml")), b"orphan").unwrap();
        cur
    }

    #[test]
    fn evict_files_removes_the_cache_copy_and_its_decrypted_sidecar_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = eviction_fixture(root);
        let sidecar = crate::pgp::copy_path(&cur, 1);
        assert!(sidecar.exists());

        // Every uid passed, archived and drafts included "by mistake": the
        // delete re-reads each current name and refuses A and D.
        let uids: HashSet<u32> = [1, 2, 3, 4].into_iter().collect();
        let gone = evict_files(&reg, root, "acct", "INBOX", &uids).unwrap();

        assert_eq!(gone, vec![1]);
        assert!(!cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(!sidecar.exists(), "the .decrypted copy goes with its original");
        assert!(cur.join(format!("2{INFO_PREFIX}AS.eml")).exists(), "an archived copy is never evicted");
        assert!(cur.join(format!("3{INFO_PREFIX}AD.eml")).exists(), "a draft is never evicted");
        assert!(cur.join(format!("4{INFO_PREFIX}D.eml")).exists(), "a D copy is never evicted");
        let orphan = cur.parent().unwrap().join(maildir::ORPHAN_DIR).join(format!("1{INFO_PREFIX}S.eml"));
        assert!(orphan.exists(), "orphaned/ is never touched, even under an evicted uid");
    }

    /// The sidecar serves the uid's remaining archived duplicate: it stays
    /// until the uid's last file goes.
    #[test]
    fn evict_files_keeps_the_decrypted_sidecar_while_an_archived_duplicate_remains() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}S.eml")), b"Message-ID: <five@x>\r\n\r\nc").unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}AS.eml")), b"Message-ID: <five@x>\r\n\r\na").unwrap();
        crate::pgp::write_copy(&cur, 5, b"decrypted").unwrap();

        let uids: HashSet<u32> = [5].into_iter().collect();
        assert_eq!(evict_files(&reg, root, "acct", "INBOX", &uids).unwrap(), vec![5]);
        assert!(!cur.join(format!("5{INFO_PREFIX}S.eml")).exists(), "the cache copy goes");
        assert!(cur.join(format!("5{INFO_PREFIX}AS.eml")).exists(), "the archived duplicate stays");
        assert!(crate::pgp::copy_path(&cur, 5).exists(), "and so does the sidecar it reads through");
    }

    /// An evicted message's extracted attachments leave `attachment_cache`
    /// with it; another message's, and one kept by an archived copy, stay.
    #[test]
    fn evict_files_removes_the_evicted_messages_extracted_attachments() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let with_attachment = |id: &str| {
            format!(
                "Message-ID: <{id}@x>\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"a.txt\"\r\n\r\nattached\r\n--b--\r\n"
            )
        };
        // uid 1: cache copy (evicted); uid 2: archived (kept); uid 10: cache
        // copy not asked for (kept) - its name shares the "..._1" prefix.
        for (uid, flags) in [(1, "S"), (2, "AS"), (10, "S")] {
            let raw = with_attachment(&format!("m{uid}"));
            fs::write(cur.join(format!("{uid}{INFO_PREFIX}{flags}.eml")), &raw).unwrap();
        }
        let cached: Vec<PathBuf> = [1u32, 2, 10]
            .iter()
            .map(|uid| PathBuf::from(cache_attachment(root, with_attachment(&format!("m{uid}")).as_bytes(), "acct", "INBOX", *uid, 0).unwrap()))
            .collect();
        assert!(cached.iter().all(|p| p.exists()));

        let uids: HashSet<u32> = [1, 2].into_iter().collect();
        assert_eq!(evict_files(&reg, root, "acct", "INBOX", &uids).unwrap(), vec![1]);
        assert!(!cached[0].exists(), "the evicted message's extracted attachment goes");
        assert!(!cached[0].parent().unwrap().exists(), "and the folder it was kept in");
        assert!(cached[1].exists(), "an archived message's stays");
        assert!(cached[2].exists(), "another message's stays");
    }

    /// One pass over many uids judges each on its own: a uid with an
    /// archived duplicate left keeps its extracted attachment, a uid whose
    /// last file went loses it (one listing after the removals, I4).
    #[test]
    fn evict_files_judges_each_uid_left_behind_on_its_own() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let raw = |id: u32| {
            format!(
                "Message-ID: <m{id}@x>\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"a.txt\"\r\n\r\nattached\r\n--b--\r\n"
            )
        };
        for (uid, flags) in [(5, "S"), (5, "AS"), (6, "S"), (7, "S")] {
            fs::write(cur.join(format!("{uid}{INFO_PREFIX}{flags}.eml")), raw(uid)).unwrap();
        }
        let cached: Vec<PathBuf> =
            [5u32, 6, 7].iter().map(|uid| PathBuf::from(cache_attachment(root, raw(*uid).as_bytes(), "acct", "INBOX", *uid, 0).unwrap())).collect();

        let uids: HashSet<u32> = [5, 6, 7].into_iter().collect();
        assert_eq!(evict_files(&reg, root, "acct", "INBOX", &uids).unwrap(), vec![5, 6, 7]);
        assert!(cached[0].exists(), "uid 5 still has its archived copy");
        assert!(!cached[1].exists() && !cached[2].exists(), "uids 6 and 7 are gone");
        assert!(cur.join(format!("5{INFO_PREFIX}AS.eml")).exists());
    }

    /// Every vault writer keeps the registry current (vault_registry_guard):
    /// once the cache copy is gone, a verified mailbox no longer lists it,
    /// with no relisting in between.
    #[test]
    fn remove_cache_copy_drops_the_uid_from_the_registry() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let name = format!("8{INFO_PREFIX}S.eml");
        fs::write(cur.join(&name), b"Message-ID: <eight@x>\r\n\r\nb").unwrap();
        fs::write(cur.join(format!("9{INFO_PREFIX}S.eml")), b"Message-ID: <nine@x>\r\n\r\nb").unwrap();
        assert_eq!(reg.uid_sets(root, "acct", "INBOX").unwrap().0, vec![8, 9], "listed once: verified");

        assert!(remove_cache_copy(&cur.join(&name), &name, Some((&reg, "acct", "INBOX", false))).unwrap());
        assert_eq!(reg.uid_sets(root, "acct", "INBOX").unwrap().0, vec![9]);
    }

    /// The cache copy of a uid whose archived copy stays: the registry keeps
    /// the uid, so no reader sees a message the vault still holds as gone.
    #[test]
    fn remove_cache_copy_keeps_a_uid_whose_archived_duplicate_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let cache = format!("5{INFO_PREFIX}S.eml");
        fs::write(cur.join(&cache), b"Message-ID: <five@x>\r\n\r\nc").unwrap();
        fs::write(cur.join(format!("5{INFO_PREFIX}AS.eml")), b"Message-ID: <five@x>\r\n\r\na").unwrap();
        assert_eq!(reg.uid_sets(root, "acct", "INBOX").unwrap().0, vec![5], "listed once: verified");

        assert!(remove_cache_copy(&cur.join(&cache), &cache, Some((&reg, "acct", "INBOX", true))).unwrap());
        assert!(!cur.join(&cache).exists());
        assert_eq!(reg.uid_sets(root, "acct", "INBOX").unwrap().0, vec![5], "the archived copy keeps it");
    }

    #[test]
    fn evict_files_leaves_uids_it_was_not_given() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = eviction_fixture(root);
        let gone = evict_files(&reg, root, "acct", "INBOX", &HashSet::new()).unwrap();
        assert!(gone.is_empty());
        assert!(cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(crate::pgp::copy_path(&cur, 1).exists());
    }

    #[test]
    fn evict_files_on_a_missing_folder_removes_nothing_and_is_not_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let (_app, reg) = registry(tmp.path());
        let uids: HashSet<u32> = [1].into_iter().collect();
        assert_eq!(evict_files(&reg, tmp.path(), "acct", "Nowhere", &uids).unwrap(), Vec::<u32>::new());
    }

    #[test]
    fn cache_copies_reads_id_and_date_of_cache_copies_and_marks_archived_and_drafts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        eviction_fixture(root);
        let uids: HashSet<u32> = [1, 2, 3, 4].into_iter().collect();
        let mut copies = cache_copies(root, "acct", "INBOX", &uids).unwrap();
        copies.sort_by_key(|c| c.file.uid);
        let summary: Vec<(u32, bool, Option<String>, Option<i64>)> =
            copies.iter().map(|c| (c.file.uid, c.file.archived, c.message_id.clone(), c.file.date_ms)).collect();
        assert_eq!(
            summary,
            vec![
                (1, false, Some("one@x".to_string()), Some(1_420_070_400_000)),
                (2, true, None, None),
                (3, true, None, None),
                (4, true, None, None),
            ],
            "the orphaned uid 1 is not listed twice"
        );
        let only_one: HashSet<u32> = [2].into_iter().collect();
        assert_eq!(cache_copies(root, "acct", "INBOX", &only_one).unwrap().len(), 1);
    }

    /// Same order-probe shape as prefetch's I1 test: the gate must wrap each
    /// file's own delete, not the whole walk, so a vault-close between files
    /// stops the sweep leaving earlier deletes done and later ones untouched.
    #[test]
    fn clear_cache_gate_error_between_files_stops_the_walk() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();
        fs::write(cur.join(format!("2{INFO_PREFIX}S.eml")), b"b").unwrap();

        let calls = std::sync::atomic::AtomicUsize::new(0);
        let gate = |work: &mut dyn FnMut() -> Result<(), String>| -> Result<(), String> {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                return Err("E_VAULT_UNAVAILABLE: Mail storage folder unavailable: the vault is being moved".to_string());
            }
            work()
        };
        let err = clear_cache(&reg, root, &gate).unwrap_err();
        assert!(err.starts_with("E_VAULT_UNAVAILABLE:"), "{err}");
        let remaining: Vec<String> = fs::read_dir(&cur).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(remaining.len(), 1, "exactly one file must survive the interrupted walk: {:?}", remaining);
    }

    #[test]
    fn migrate_json_to_eml_writes_the_eml_and_removes_the_sidecar() {
        use base64::Engine;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let raw_b64 = base64::engine::general_purpose::STANDARD.encode(b"From: a@b.com\r\n\r\nbody");
        fs::write(cur.join("7.json"), serde_json::json!({"rawSource": raw_b64}).to_string()).unwrap();
        // A sidecar with no rawSource is removed, not migrated.
        fs::write(cur.join("8.json"), serde_json::json!({}).to_string()).unwrap();

        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let summary = migrate_json_to_eml(&reg, root, &noop_gate).unwrap();
        assert!(summary.contains("Migrated: 1"), "{summary}");
        assert!(summary.contains("Skipped (no rawSource): 1"), "{summary}");
        assert!(cur.join(format!("7{INFO_PREFIX}AS.eml")).exists());
        assert!(!cur.join("7.json").exists());
        assert!(!cur.join("8.json").exists());
    }

    #[test]
    fn migrate_email_dirs_moves_files_onto_the_uuid_dir_and_removes_the_source() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let src_cur = cur_path(root, "user@example.com", "INBOX");
        fs::create_dir_all(&src_cur).unwrap();
        fs::write(src_cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();

        let mut map = HashMap::new();
        map.insert("user@example.com".to_string(), "uuid-123".to_string());
        let noop_gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        let migrated = migrate_email_dirs(&reg, root, &map, &noop_gate).unwrap();
        assert_eq!(migrated, 1);
        let dst_cur = cur_path(root, "uuid-123", "INBOX");
        assert!(dst_cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(!root.join("Maildir").join("user@example.com").exists());
    }

    /// The mailbox move and the final `remove_dir_all` are separate gate
    /// calls: a vault-close after the mailbox move but before the cleanup
    /// leaves the files moved and the (now empty) source dir behind, rather
    /// than losing the move or forcing the whole account through one gate.
    #[test]
    fn migrate_email_dirs_gate_error_after_the_move_leaves_the_source_dir_but_not_the_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let src_cur = cur_path(root, "user@example.com", "INBOX");
        fs::create_dir_all(&src_cur).unwrap();
        fs::write(src_cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();

        let calls = std::sync::atomic::AtomicUsize::new(0);
        let gate = |work: &mut dyn FnMut() -> Result<(), String>| -> Result<(), String> {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                return Err("E_VAULT_UNAVAILABLE: Mail storage folder unavailable: the vault is being moved".to_string());
            }
            work()
        };
        let mut map = HashMap::new();
        map.insert("user@example.com".to_string(), "uuid-123".to_string());
        let err = migrate_email_dirs(&reg, root, &map, &gate).unwrap_err();
        assert!(err.starts_with("E_VAULT_UNAVAILABLE:"), "{err}");
        let dst_cur = cur_path(root, "uuid-123", "INBOX");
        assert!(dst_cur.join(format!("1{INFO_PREFIX}S.eml")).exists(), "the mailbox move itself already committed");
        assert!(root.join("Maildir").join("user@example.com").exists(), "the source dir cleanup never ran");
    }

    // ── The vault registry after the whole-vault walkers: each leaves a
    // verified mailbox unverified, so the next read lists it again and
    // answers the disk's truth.

    fn refuse_after_first() -> impl Fn(&mut dyn FnMut() -> Result<(), String>) -> Result<(), String> {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        move |work| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                return Err("E_VAULT_UNAVAILABLE: closed for a move".to_string());
            }
            work()
        }
    }

    #[test]
    fn clear_cache_makes_a_verified_mailbox_list_again_even_when_the_gate_stops_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        for uid in [1, 2] {
            store(&reg, root, "acct", "INBOX", uid, b"x", &[], true).unwrap();
        }
        store(&reg, root, "acct", "INBOX", 3, b"x", &["archived".to_string()], true).unwrap();
        assert_eq!(sets(&reg, root), (vec![1, 2, 3], vec![3]));
        assert_eq!(reg.listing_count(), 1);

        // One file goes, then the vault closes: the walk still invalidates.
        let gate = refuse_after_first();
        clear_cache(&reg, root, &gate).unwrap_err();
        let (saved, archived) = sets(&reg, root);
        assert_eq!(reg.listing_count(), 2, "the next read relisted");
        assert_eq!(saved.len(), 2, "one of uids 1/2 is gone, the archived 3 stays: {saved:?}");
        assert_eq!(archived, vec![3]);

        clear_cache(&reg, root, &|work| work()).unwrap();
        assert_eq!(sets(&reg, root), (vec![3], vec![3]));
        assert_eq!(reg.listing_count(), 3);
    }

    #[test]
    fn a_clear_cache_that_deletes_nothing_keeps_the_mailbox_verified() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        store(&reg, root, "acct", "INBOX", 3, b"x", &["archived".to_string()], true).unwrap();
        assert_eq!(sets(&reg, root), (vec![3], vec![3]));
        clear_cache(&reg, root, &|work| work()).unwrap();
        assert_eq!(sets(&reg, root), (vec![3], vec![3]));
        assert_eq!(reg.listing_count(), 1);
    }

    #[test]
    fn migrate_json_to_eml_makes_a_verified_mailbox_list_again() {
        use base64::Engine;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let cur = cur_path(root, "acct", "INBOX");
        fs::create_dir_all(&cur).unwrap();
        let raw_b64 = base64::engine::general_purpose::STANDARD.encode(b"From: a@b.com\r\n\r\nbody");
        fs::write(cur.join("7.json"), serde_json::json!({"rawSource": raw_b64}).to_string()).unwrap();
        assert_eq!(sets(&reg, root), (vec![], vec![]), "a sidecar is not a vault message");

        migrate_json_to_eml(&reg, root, &|work| work()).unwrap();
        assert_eq!(sets(&reg, root), (vec![7], vec![7]));
        assert_eq!(reg.listing_count(), 2);
    }

    #[test]
    fn migrate_email_dirs_makes_both_accounts_mailboxes_list_again() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (_app, reg) = registry(root);
        let src_cur = cur_path(root, "user@example.com", "INBOX");
        fs::create_dir_all(&src_cur).unwrap();
        fs::write(src_cur.join(format!("1{INFO_PREFIX}S.eml")), b"a").unwrap();
        let uid_sets = |account: &str| reg.uid_sets(root, account, "INBOX").unwrap().0;
        assert_eq!(uid_sets("user@example.com"), vec![1]);
        assert_eq!(uid_sets("uuid-123"), Vec::<u32>::new());
        assert_eq!(reg.listing_count(), 2);

        let map = HashMap::from([("user@example.com".to_string(), "uuid-123".to_string())]);
        migrate_email_dirs(&reg, root, &map, &|work| work()).unwrap();
        assert_eq!(uid_sets("user@example.com"), Vec::<u32>::new());
        assert_eq!(uid_sets("uuid-123"), vec![1]);
        assert_eq!(reg.listing_count(), 4);
    }

    // ── Task 7b: the cache walks and on-disk reads hold JMAP records too ──

    /// Eviction, the cache listing, the purge, the storage count, the
    /// no-index batch read and Clear cached emails, alike in both formats; a
    /// record's blob is never removed.
    #[test]
    fn cache_walks_and_on_disk_reads_answer_alike_in_both_formats() {
        run_both(|root, format| {
            let (_app, reg) = registry(root);
            let s = |f: &[&str]| f.iter().map(|x| x.to_string()).collect::<Vec<String>>();
            for (uid, subject, flags) in [(1, "one", s(&["seen"])), (2, "two", s(&["archived"])), (3, "three", s(&["draft"])), (4, "four", s(&[]))] {
                assert!(store(&reg, root, "acct", "INBOX", uid, &light_batch_eml(subject), &flags, true).unwrap());
            }
            let all: HashSet<u32> = [1, 2, 3, 4].into_iter().collect();
            let mut copies = cache_copies(root, "acct", "INBOX", &all).unwrap();
            copies.sort_by_key(|c| c.file.uid);
            let seen: Vec<(u32, bool, Option<String>, bool)> =
                copies.iter().map(|c| (c.file.uid, c.file.archived, c.message_id.clone(), c.file.date_ms.is_some())).collect();
            assert_eq!(seen, vec![
                (1, false, Some("one@x.test".to_string()), true),
                (2, true, None, false),
                (3, true, None, false),
                (4, false, Some("four@x.test".to_string()), true),
            ]);

            let stats = storage_stats(root, Some("acct"));
            assert_eq!(stats.email_count, 4);
            let sizes: u64 = ["one", "two", "three", "four"].iter().map(|s| light_batch_eml(s).len() as u64).sum();
            // What the disk holds: the Maildir files, or the records and their blobs.
            let records: u64 = (1..=4)
                .filter_map(|uid| fs::metadata(crate::message_store::mailbox_dir(root, "acct", "INBOX").join(format!("jmap/{uid}.json"))).ok())
                .map(|m| m.len())
                .sum();
            assert_eq!(format == Format::Jmap, records > 0);
            assert_eq!(stats.total_bytes, sizes + records, "the messages' files");

            let read = read_light_batch_on_disk(root, "acct", "INBOX", &[2, 9, 1]);
            assert_eq!(read.iter().map(|e| e.as_ref().map(|e| (e.uid, e.is_archived))).collect::<Vec<_>>(), vec![Some((2, true)), None, Some((1, false))]);

            assert_eq!(evict_files(&reg, root, "acct", "INBOX", &[1, 2].into_iter().collect()).unwrap(), vec![1], "the archived copy stays");
            assert_eq!(held_bytes(root, 1), None);
            assert_eq!(held_bytes(root, 2), Some(light_batch_eml("two")));

            let gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
            let cleared = clear_cache(&reg, root, &gate).unwrap();
            assert_eq!((cleared.deleted_count, cleared.skipped_archived), (1, 2), "4 goes, the archived and the draft stay");
            assert_eq!(held_bytes(root, 4), None);

            assert_eq!(delete_maildir_files(&reg, root, "acct", "INBOX", &[2, 9].into_iter().collect()).0, 1);
            assert_eq!(held_bytes(root, 2), None);
            assert_eq!(sets(&reg, root), (vec![3], vec![]));
            assert_eq!(storage_stats(root, None).email_count, 1);
            if format == Format::Jmap {
                for subject in ["one", "two", "three", "four"] {
                    let id = crate::jmap_store::blobs::blob_id(&light_batch_eml(subject));
                    assert!(crate::jmap_store::blobs::blob_path(root, &id).exists(), "never a blob");
                }
            }
        });
    }

    #[test]
    fn prefetch_reads_a_records_blob() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, Format::Jmap).unwrap();
        crate::message_store::write(root, "acct", "INBOX", 5, &multipart_with_attachment(), &[]).unwrap();
        let marks = std::sync::Mutex::new(Vec::new());
        let gate = |work: &mut dyn FnMut() -> Result<(), String>| work();
        assert_eq!(prefetch_attachments(root, "acct", "INBOX", &marks, &gate).unwrap(), 1);
        assert_eq!(prefetch_attachments(root, "acct", "INBOX", &marks, &gate).unwrap(), 0, "above the mark");
    }

    #[test]
    fn more_than_a_thousand_files_of_one_name_all_get_a_name_of_their_own() {
        let tmp = tempfile::tempdir().unwrap();
        let wanted = tmp.path().join("scan.pdf");
        for _ in 0..1005 {
            let free = next_free(&wanted);
            assert!(!free.exists(), "{free:?} is taken");
            std::fs::write(free, b"x").unwrap();
        }
        assert!(tmp.path().join("scan (1004).pdf").exists());
    }
}
