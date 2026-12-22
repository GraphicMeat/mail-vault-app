//! The vault's copy of a message goes where a move put the message, so the
//! folder it left no longer lists it. Best effort: the server moved the
//! message already, and a copy that cannot follow stays where it was.

use crate::account_lifecycle::{AccountStamp, LifecycleError};
use crate::handlers::common::{blocking, vault_root, with_mailbox_write, with_vault_write};
use crate::handlers::imap::with_priority;
use crate::state::DaemonState;
use mailvault_core::{custody::entries, graph_ledger, header_cache, imap, imap::ImapConfig, import_rehome, vault_files};
use std::sync::Arc;
use tracing::warn;

/// One message's place: the folder and its uid there.
pub(crate) type Place = (String, u32);

/// Moves the vault's copy of each message from its old place to its new one.
/// A message with no copy is skipped.
pub(crate) async fn follow(state: &Arc<DaemonState>, stamp: Result<AccountStamp, LifecycleError>, moved: Vec<(Place, Place)>) {
    if moved.is_empty() {
        return;
    }
    let state = Arc::clone(state);
    let done = blocking(move || {
        for (from, to) in &moved {
            if let Err(e) = refile(&state, &stamp, from, to) {
                warn!("[move] the saved copy of {}/{} did not follow to {}: {}", from.0, from.1, to.0, e);
            }
        }
    })
    .await;
    if let Err(e) = done {
        warn!("[move] saved copies did not follow: {}", e);
    }
}

/// `follow` of an IMAP move into `target`, whose new uid is `None` where the
/// server named none (no UIDPLUS): the copy's own Message-ID is looked for in
/// the target then, and one that is there twice, or not at all, stays put.
pub(crate) async fn follow_imap(
    state: &Arc<DaemonState>,
    account: &ImapConfig,
    stamp: Result<AccountStamp, LifecycleError>,
    target: &str,
    moved: Vec<(Place, Option<u32>)>,
) {
    let Ok(id) = stamp.as_ref().map(|s| s.id().to_owned()) else { return };
    let (mut known, mut unnamed) = (Vec::new(), Vec::new());
    for (from, uid) in moved {
        match uid {
            Some(uid) => known.push((from, (target.to_string(), uid))),
            None => unnamed.push(from),
        }
    }
    let st = Arc::clone(state);
    let wanted: Vec<(Place, String)> = blocking(move || {
        let Ok(root) = vault_root(&st) else { return Vec::new() };
        let copy = |(mailbox, uid): &Place| vault_files::read_resolved(&st.vault_registry, &root, &id, mailbox, *uid).ok().flatten();
        // A sender writes the id: one with a control character would end the SEARCH line.
        let usable = |mid: &String| !mid.chars().any(char::is_control);
        unnamed.into_iter().filter_map(|from| copy(&from).and_then(|(_, raw)| import_rehome::head_of(&raw).id).filter(usable).map(|mid| (from, mid))).collect()
    })
    .await
    .unwrap_or_default();
    if !wanted.is_empty() {
        let found = with_priority(&state.imap_pool, account, |mut session| async move {
            let mut found = Vec::new();
            for (from, mid) in wanted {
                if let [uid] = imap::abd_cmds::uids_by_message_id(&mut session, target, &mid).await?[..] {
                    found.push((from, (target.to_string(), uid)));
                }
            }
            Ok((found, session, Some(target.to_string())))
        })
        .await;
        match found {
            Ok(found) => known.extend(found),
            Err(e) => warn!("[move] could not look for the moved messages in {}: {}", target, e),
        }
    }
    follow(state, stamp, known).await;
}

/// The new file first, the old one after it: a stop in between leaves two
/// copies, never none. One folder's lock at a time. `vault_files::delete`
/// records the removal, so a backup run does not bring the old copy back.
fn refile(state: &Arc<DaemonState>, stamp: &Result<AccountStamp, LifecycleError>, from: &Place, to: &Place) -> Result<(), String> {
    if from == to {
        return Ok(());
    }
    let stamp = stamp.as_ref().map_err(|_| "errors.keychainBusy".to_owned())?;
    let _permit = state.account_lifecycle.try_commit(std::slice::from_ref(stamp)).map_err(|_| "errors.keychainBusy".to_owned())?;
    let (id, reg) = (stamp.id(), &state.vault_registry);
    let root = vault_root(state)?;
    // Two folders can share a directory ("A/B" and "A_B", or "Work" and "work"
    // on a case-insensitive disk): under one uid the file is already in place,
    // and storing it then deleting the source would lose it.
    let dir = |mailbox: &str| mailvault_core::message_store::mailbox_dir(&root, id, mailbox).to_string_lossy().to_lowercase();
    if from.1 != to.1 || dir(&from.0) != dir(&to.0) {
        let Some(copy) = vault_files::read_moving(reg, &root, id, &from.0, from.1)? else { return Ok(()) };
        with_mailbox_write(state, id, &to.0, |root| vault_files::store_moved(reg, root, id, &to.0, to.1, &copy))?;
        with_mailbox_write(state, id, &from.0, |root| vault_files::delete(reg, root, id, &from.0, from.1))?;
    }
    crate::custody::with_conn(state, |c| entries::refile(c, id, (from.0.as_str(), from.1), (to.0.as_str(), to.1)))?;
    Ok(())
}

/// `follow` of an Outlook move: each message's uid in `source` with the id it
/// has now. Its uid in `target` is the one the folder's ledger gives that id,
/// which the next listing reads back. Asked only for a message with a copy.
pub(crate) async fn follow_outlook(
    state: &Arc<DaemonState>,
    stamp: Result<AccountStamp, LifecycleError>,
    source: String,
    target: String,
    moved: Vec<(u32, String)>,
) {
    let (st, owner) = (Arc::clone(state), stamp.clone());
    let placed = blocking(move || -> Result<Vec<(Place, Place)>, String> {
        let owner = owner.map_err(|_| "errors.keychainBusy".to_owned())?;
        let _permit = st.account_lifecycle.try_commit(std::slice::from_ref(&owner)).map_err(|_| "errors.keychainBusy".to_owned())?;
        let (id, root) = (owner.id(), vault_root(&st)?);
        let (mut uids, mut listed) = (Vec::new(), Vec::new());
        for (uid, graph_id) in moved {
            if let Some((_, raw)) = vault_files::read_resolved(&st.vault_registry, &root, id, &source, uid)? {
                uids.push(uid);
                listed.push((graph_id, import_rehome::head_of(&raw).id));
            }
        }
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let ledger = graph_ledger::ledger_path(&header_cache::sidecar_dir(&root, id, &target), false);
        let new = with_vault_write(&st, |root| graph_ledger::allocate_in(&ledger, root, id, &target, &listed))?;
        Ok(uids.into_iter().zip(new).map(|(uid, new)| ((source.clone(), uid), (target.clone(), new))).collect())
    })
    .await
    .and_then(|r| r);
    match placed {
        Ok(placed) => follow(state, stamp, placed).await,
        Err(e) => warn!("[move] saved copies did not follow: {}", e),
    }
}
