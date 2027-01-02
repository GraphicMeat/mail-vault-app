//! What a migration wrote at its destination, and taking exactly that back.
//!
//! "Remove emails" on a stopped migration may only touch copies the migration
//! made itself, so every write is one line in `migration_copies.jsonl`, named
//! as the destination named it: UIDVALIDITY and uid (APPENDUID), or the JMAP
//! or Graph id. Nothing is ever found again by Message-ID or subject: a copy
//! the server gave no name for is reported as left, never searched for.
//!
//! Gmail files an APPEND of mail it already holds as a label on that older
//! message. `All Mail`'s UIDNEXT from the start of the run tells the two apart:
//! only a message that is newer there is ours to remove.

use crate::graph::GraphClient;
use crate::handlers::jmap_bridge::role_mailbox;
use crate::imap::{self, abd_cmds, ImapConfig};
use crate::migration::{FolderMapping, Side, WriteAck};
use crate::state::DaemonState;
use mailvault_core::jmap::ops::remove_from;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::warn;

const UIDS_PER_COMMAND: usize = 500;

/// Gmail's `All Mail` as a run found it: its UIDVALIDITY and UIDNEXT.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(crate) struct GmailMark {
    validity: u32,
    next: u32,
}

/// One copy at the destination account (`email`, `host`).
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Copied {
    email: String,
    host: String,
    folder: String,
    /// The source folder it came from.
    #[serde(default)]
    source: String,
    folder_id: Option<String>,
    /// UIDVALIDITY and uid.
    uid: Option<(u32, u32)>,
    id: Option<String>,
    gmail: Option<GmailMark>,
    /// Its content, when it has no Message-ID to be found again by.
    #[serde(default)]
    fingerprint: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Removal {
    pub removed: u32,
    /// Copies still at the destination, or that nothing names.
    pub left: u32,
}

fn path(app_dir: &Path) -> PathBuf {
    app_dir.join("migration_copies.jsonl")
}

pub(crate) fn forget(app_dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(path(app_dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("Failed to delete migration copies: {e}")),
        _ => Ok(()),
    }
}

pub(crate) fn record(app_dir: &Path, dest: &Side, folder: &FolderMapping, ack: &WriteAck, gmail: Option<GmailMark>, fingerprint: Option<u64>) {
    let (uid, id) = match ack {
        WriteAck::Uid { validity, uid } => (Some((*validity, *uid)), None),
        WriteAck::Id(id) => (None, Some(id.clone())),
        WriteAck::Unconfirmed => (None, None),
    };
    let copy = Copied {
        email: dest.email.clone(),
        host: dest.config.host.clone(),
        folder: folder.dest_path.clone(),
        source: folder.source_path.clone(),
        folder_id: folder.dest_folder_id.clone(),
        uid,
        id,
        gmail,
        fingerprint,
    };
    let written = std::fs::create_dir_all(app_dir)
        .and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(path(app_dir)))
        .and_then(|mut f| f.write_all(format!("{}\n", serde_json::to_string(&copy)?).as_bytes()));
    if let Err(e) = written {
        warn!("[migration] copy in {} not recorded, it cannot be removed later: {}", folder.dest_path, e);
    }
}

/// The copies recorded for `dest`. A line cut short by a crash is skipped.
fn recorded(app_dir: &Path, dest: &Side) -> Result<Vec<Copied>, String> {
    let text = match std::fs::read_to_string(path(app_dir)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        read => read.map_err(|e| format!("Failed to read migration copies: {e}"))?,
    };
    Ok(text
        .lines()
        .filter_map(|line| serde_json::from_str::<Copied>(line).ok())
        .filter(|c| c.email.eq_ignore_ascii_case(&dest.email) && c.host.eq_ignore_ascii_case(&dest.config.host))
        .collect())
}

/// The content fingerprints recorded for `dest`, by source folder.
pub(crate) fn fingerprints(app_dir: &Path, dest: &Side) -> HashMap<String, HashSet<u64>> {
    let mut by_folder: HashMap<String, HashSet<u64>> = HashMap::new();
    for copy in recorded(app_dir, dest).unwrap_or_default() {
        by_folder.entry(copy.source).or_default().extend(copy.fingerprint);
    }
    by_folder
}

/// Where Gmail's `All Mail` stands now; `None` on any other server, or when
/// the account hides `All Mail` from IMAP.
pub(crate) async fn gmail_mark(state: &Arc<DaemonState>, dest: &Side) -> Option<GmailMark> {
    if dest.transport != "imap" {
        return None;
    }
    let read = state
        .imap_pool
        .run_read(&dest.config, true, |mut session| async move {
            let mut mark = None;
            if abd_cmds::capabilities(&mut session).await?.gmail_ext {
                if let Some(all) = all_mail(&mut session).await? {
                    let mbox = imap::select_mailbox(&mut session, &all).await?;
                    mark = mbox.uid_validity.zip(mbox.uid_next).map(|(validity, next)| GmailMark { validity, next });
                }
            }
            Ok((mark, session, None))
        })
        .await;
    read.unwrap_or_else(|e| {
        warn!("[migration] All Mail of the destination could not be read: {}", e);
        None
    })
}

async fn all_mail(session: &mut imap::ImapSession) -> Result<Option<String>, String> {
    Ok(imap::list_mailboxes(session).await?.into_iter().find(|b| !b.noselect && abd_cmds::has_attr(&b.flags, "All")).map(|b| b.path))
}

/// Moves every copy recorded for `dest` to its Trash (out for good where the
/// copy is in Trash itself). The record goes once nothing is left. `expected`:
/// what the run said it copied; copies no record names count as left.
pub(crate) async fn remove(state: &Arc<DaemonState>, dest: &Side, expected: u32) -> Result<Removal, String> {
    let copies = recorded(&state.app_dir, dest)?;
    let total = (copies.len() as u32).max(expected);
    let removed = match dest.transport.as_str() {
        "imap" => remove_imap(state, &dest.config, &copies).await,
        "jmap" => remove_jmap(state, &dest.config, &copies).await?,
        "graph" => remove_graph(&dest.graph()?, &copies).await,
        other => return Err(format!("Unsupported transport: {other}")),
    };
    if removed == total {
        forget(&state.app_dir)?;
    }
    Ok(Removal { removed, left: total - removed })
}

async fn remove_imap(state: &Arc<DaemonState>, config: &ImapConfig, copies: &[Copied]) -> u32 {
    let mut groups: BTreeMap<(&str, u32, Option<GmailMark>), Vec<u32>> = BTreeMap::new();
    for c in copies {
        if let Some((validity, uid)) = c.uid {
            groups.entry((&c.folder, validity, c.gmail)).or_default().push(uid);
        }
    }
    let mut removed = 0;
    for ((folder, validity, mark), uids) in groups {
        for chunk in uids.chunks(UIDS_PER_COMMAND) {
            let done = state
                .imap_pool
                .run_uid_delete(config, true, |mut session| async move {
                    let n = remove_uids(&mut session, folder, validity, mark, chunk).await?;
                    Ok((n, session, None))
                })
                .await;
            match done {
                Ok(n) => removed += n,
                Err(e) => warn!("[migration] {} copies in {} not removed: {}", chunk.len(), folder, e),
            }
        }
    }
    removed
}

async fn remove_uids(session: &mut imap::ImapSession, folder: &str, validity: u32, mark: Option<GmailMark>, uids: &[u32]) -> Result<u32, String> {
    let caps = abd_cmds::capabilities(session).await?;
    let uids = if caps.gmail_ext { new_on_gmail(session, folder, validity, mark, uids).await? } else { uids.to_vec() };
    let trash = imap::ensure_trash_path(session).await?;
    if trash.eq_ignore_ascii_case(folder) {
        abd_cmds::expunge_exact(session, folder, &uids, caps.uidplus, Some(validity)).await?;
    } else {
        abd_cmds::move_uids_scoped(session, folder, &trash, &uids, caps.move_cmd, caps.uidplus, Some(validity)).await?;
    }
    Ok(uids.len() as u32)
}

/// Those of `uids` whose message came into `All Mail` after `mark`, or that
/// are gone already. The rest was Gmail's before the migration.
async fn new_on_gmail(session: &mut imap::ImapSession, folder: &str, validity: u32, mark: Option<GmailMark>, uids: &[u32]) -> Result<Vec<u32>, String> {
    let (Some(mark), Some(all)) = (mark, all_mail(session).await?) else { return Ok(Vec::new()) };
    if abd_cmds::uid_validity(session, &all).await? != Some(mark.validity) {
        return Ok(Vec::new());
    }
    // `n:*` always answers the newest message, even one below `n`.
    let newer: Vec<u32> =
        abd_cmds::uid_search(session, &all, &format!("UID {}:*", mark.next)).await?.into_iter().filter(|uid| *uid >= mark.next).collect();
    let mut ours = HashSet::new();
    for page in newer.chunks(UIDS_PER_COMMAND) {
        ours.extend(abd_cmds::list_rows(session, &all, page, true, false).await?.into_iter().filter_map(|r| r.gm_msgid));
    }
    let (now, rows) = abd_cmds::list_rows_in_generation(session, folder, uids, true, false).await?;
    if now != Some(validity) {
        return Ok(Vec::new());
    }
    let older: HashSet<u32> = rows.iter().filter(|r| !r.gm_msgid.is_some_and(|g| ours.contains(&g))).map(|r| r.uid).collect();
    Ok(uids.iter().copied().filter(|uid| !older.contains(uid)).collect())
}

async fn remove_jmap(state: &Arc<DaemonState>, config: &ImapConfig, copies: &[Copied]) -> Result<u32, String> {
    let acct = state.jmap.get(config).await.map_err(|e| e.to_string())?;
    let boxes = acct.current().await.map_err(|e| e.to_string())?;
    let trash = role_mailbox(&boxes, "trash").map(|(_, id)| id);
    let mut removed = 0;
    for c in copies {
        let (Some(id), Some(mailbox)) = (c.id.as_deref(), c.folder_id.as_deref()) else { continue };
        match remove_from(&acct.client, id, mailbox, trash.as_deref(), trash.as_deref() == Some(mailbox)).await {
            Ok(_) => removed += 1,
            Err(e) => warn!("[migration] copy in {} not removed: {}", c.folder, e),
        }
    }
    Ok(removed)
}

async fn remove_graph(client: &GraphClient, copies: &[Copied]) -> u32 {
    let mut removed = 0;
    for id in copies.iter().filter_map(|c| c.id.as_deref()) {
        let mut tries = 0;
        loop {
            match client.delete_message(id).await {
                Ok(()) => removed += 1,
                Err(e) if GraphClient::is_rate_limited(&e) && tries < 5 => {
                    tries += 1;
                    let wait = mailvault_core::sync_core::throttle::retry_after_from(&e).unwrap_or(tries * 5);
                    tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                    continue;
                }
                Err(e) => warn!("[migration] copy not removed: {}", e),
            }
            break;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Graph: each recorded id is asked to go to Deleted Items; one already
    /// gone counts as gone, a refused one as left.
    #[tokio::test(flavor = "multi_thread")]
    async fn graph_copies_go_by_their_recorded_ids() {
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![
            (204, String::new()),
            (404, json!({"error": {"code": "ErrorItemNotFound"}}).to_string()),
            (403, json!({"error": {"code": "ErrorAccessDenied"}}).to_string()),
        ]);
        let (vault, app_dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), true);
        let config = serde_json::from_value(json!({"email": "dest@example.com", "imapHost": "outlook.office365.com", "oauth2AccessToken": "tok"})).unwrap();
        let dest = Side::new(config, "graph");
        let folder: FolderMapping = serde_json::from_value(json!({
            "source_path": "INBOX", "dest_path": "Archive", "source_special_use": null, "dest_folder_id": "fld",
            "email_count": 0, "status": "", "migrated": 0, "skipped": 0, "failed": 0,
        }))
        .unwrap();
        for id in ["m1", "m2", "m3"] {
            record(app_dir.path(), &dest, &folder, &WriteAck::Id(id.into()), None, None);
        }

        let done = remove(&s, &dest, 3).await.unwrap();

        assert_eq!(done, Removal { removed: 2, left: 1 });
        let asked: Vec<String> = crate::handlers::graph::test_graph_requests().iter().map(|r| format!("{} {}", r.method, r.path)).collect();
        assert_eq!(asked, ["DELETE /me/messages/m1", "DELETE /me/messages/m2", "DELETE /me/messages/m3"]);
        assert!(path(app_dir.path()).exists(), "what is left can be asked for again");
    }
}
