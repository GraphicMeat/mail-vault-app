//! Restore engine, re-upload locally-stored Maildir emails to a (new, empty)
//! IMAP server. Source = local disk, dest = live IMAP. Reuses migration.rs
//! helpers for folder-create, dedup, and Message-ID extraction.
//!
//! A JMAP account (`uses_jmap`) is restored with `import_raw` instead of
//! APPEND (`restore_folder_jmap`): never through the IMAP pool.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tracing::{info, warn};

use crate::imap::{self, ImapConfig};
use crate::migration;
use crate::state::DaemonState;
use mailvault_core::jmap::client::received_at_of;
use mailvault_core::jmap::headers::flags_to_keywords;
use mailvault_core::jmap::ImportResult;
use mailvault_core::maildir::{info_flags, is_info_sep};

#[derive(Clone, Debug, Serialize)]
pub struct RestoreProgress {
    pub account_id: String,
    pub email: String,
    pub total_emails: u32,
    pub uploaded_emails: u32,
    pub skipped_emails: u32,
    pub failed_emails: u32,
    pub current_folder: Option<String>,
    pub folder_progress: Option<String>,
    pub status: String, // "running" | "completed" | "cancelled" | "failed"
}

// Cancel token: `handlers::common::RunGuard`, registered under kind "restore"
// (decision 7), replaces the single-slot `RestoreCancelToken` this file used
// to define here.

/// One local message ready to upload.
#[derive(Debug, Clone)]
pub struct LocalMsg {
    pub uid: u32,
    pub imap_flags: String, // e.g. "\\Seen \\Flagged", possibly empty
    pub path: PathBuf,
    /// Kept in the vault, not only downloaded.
    pub archived: bool,
}

/// Parse Maildir flags from a filename in EITHER format and return a
/// space-joined IMAP flag string. archived/trashed are local-only and dropped.
///
/// Tauri format:  `{uid}:2,{LETTERS}.eml`  (letters: S F R D A T)
/// Core format:   `{uid}:{word,word}:{ts}.eml`  (words: seen,flagged,replied,draft,...)
pub fn parse_local_flags(filename: &str) -> String {
    let name = filename.strip_suffix(".eml").unwrap_or(filename);

    let mut out: Vec<&str> = Vec::new();
    let push = |out: &mut Vec<&str>, flag: &'static str| {
        if !out.contains(&flag) {
            out.push(flag);
        }
    };

    if let Some(letters) = info_flags(name) {
        let letters = letters.split(is_info_sep).next().unwrap_or("");
        for c in letters.chars() {
            match c {
                'S' => push(&mut out, "\\Seen"),
                'F' => push(&mut out, "\\Flagged"),
                'R' => push(&mut out, "\\Answered"),
                'D' => push(&mut out, "\\Draft"),
                _ => {}
            }
        }
    } else {
        let parts: Vec<&str> = name.splitn(3, is_info_sep).collect();
        if let Some(words) = parts.get(1) {
            for w in words.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                match w.to_lowercase().as_str() {
                    "seen" => push(&mut out, "\\Seen"),
                    "flagged" => push(&mut out, "\\Flagged"),
                    "replied" | "answered" => push(&mut out, "\\Answered"),
                    "draft" => push(&mut out, "\\Draft"),
                    _ => {}
                }
            }
        }
    }
    out.join(" ")
}

/// List uploadable messages in the mailbox directory `mailbox_dir`
/// (`message_store::named_files_at`). Skips trashed messages and non-message
/// files. Returns messages sorted by UID.
pub fn list_messages_in_dir(mailbox_dir: &std::path::Path) -> Vec<LocalMsg> {
    let mut msgs: Vec<LocalMsg> = Vec::new();
    for (uid, name, path) in mailvault_core::message_store::named_files_at(mailbox_dir) {
        let is_trashed = info_flags(&name)
            .map(|l| l.split(is_info_sep).next().unwrap_or("").contains('T'))
            .unwrap_or(false)
            || name.split(is_info_sep).nth(1).map(|w| w.split(',').any(|x| x.trim() == "trashed")).unwrap_or(false);
        if is_trashed {
            continue;
        }
        msgs.push(LocalMsg {
            uid,
            imap_flags: parse_local_flags(&name),
            path,
            archived: mailvault_core::maildir::carries_archived(&name),
        });
    }
    msgs.sort_by_key(|m| m.uid);
    msgs
}

/// List uploadable messages for an account mailbox (real mailbox name).
/// Forward-maps the real name to its sanitized on-disk mailbox directory. Read-only:
/// a single `common::vault_root` resolution, no write gate (decision 10 --
/// this never writes the vault).
pub fn list_local_messages(
    state: &Arc<DaemonState>,
    account_id: &str,
    mailbox: &str,
) -> Result<Vec<LocalMsg>, String> {
    let root = crate::handlers::common::vault_root(state)?;
    let mailbox_dir = mailvault_core::message_store::mailbox_dir(&root, account_id, mailbox);
    Ok(list_messages_in_dir(&mailbox_dir))
}

/// Re-upload local Maildir messages for `folders` (real mailbox names) to the
/// dest IMAP server. Idempotent: per folder, server Message-IDs are fetched
/// first and matching local messages are skipped (safe re-runs / partial-run
/// resume). Each APPEND is wrapped in a timeout to avoid the known Hostinger
/// APPEND hang stalling the whole run.
pub async fn run_restore(
    state: Arc<DaemonState>,
    account: ImapConfig,
    account_id: String,
    folders: Vec<String>,
    cancel: Arc<AtomicBool>,
    mailbox_concurrency: usize,
    owner: crate::account_lifecycle::OperationPermit,
) -> Result<(), String> {
    let email = account.email.clone();

    // One directory listing per folder, each reading every message file in it:
    // `run_restore` is a spawned task, so this belongs on a blocking thread,
    // not on a tokio worker. One hop for the whole scan, folder by folder.
    let per_folder: Vec<(String, Vec<LocalMsg>)> = {
        let state = Arc::clone(&state);
        let account = account_id.clone();
        let folders = folders.clone();
        let owner = owner.clone();
        tokio::task::spawn_blocking(move || -> Result<Vec<(String, Vec<LocalMsg>)>, String> {
            let _owner = owner;
            let mut out = Vec::new();
            for folder in &folders {
                let msgs = list_local_messages(&state, &account, folder)?;
                if !msgs.is_empty() {
                    out.push((folder.clone(), msgs));
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| format!("local message scan failed: {e}"))??
    };
    let total_emails: u32 = per_folder.iter().map(|(_, m)| m.len() as u32).sum();

    let emit = |status: &str, current_folder: Option<String>, uploaded: u32, skipped: u32, failed: u32| {
        let payload = RestoreProgress {
            account_id: account_id.clone(),
            email: email.clone(),
            total_emails,
            uploaded_emails: uploaded,
            skipped_emails: skipped,
            failed_emails: failed,
            current_folder,
            folder_progress: None,
            status: status.to_string(),
        };
        state.events.emit("restore-progress", serde_json::to_value(&payload).unwrap_or_default());
    };

    emit("running", None, 0, 0, 0);
    let permit = Arc::new(tokio::sync::Semaphore::new(mailbox_concurrency.clamp(1, 5)));
    let mut tasks = tokio::task::JoinSet::new();
    for (folder, msgs) in per_folder {
        let state = Arc::clone(&state);
        let (account, account_id) = (account.clone(), account_id.clone());
        let cancel = Arc::clone(&cancel);
        let permit = Arc::clone(&permit);
        let owner = owner.clone();
        tasks.spawn(async move {
            let _owner = owner;
            let _permit = permit.acquire_owned().await.map_err(|e| e.to_string())?;
            let counts = restore_folder(&state, &account_id, account, &folder, &msgs, &cancel).await;
            Ok::<_, String>((folder, counts))
        });
    }

    let (mut uploaded, mut skipped, mut failed) = (0, 0, 0);
    while let Some(result) = tasks.join_next().await {
        let (folder, (u, s, f)) = result.map_err(|e| format!("restore worker panicked: {e}"))??;
        uploaded += u;
        skipped += s;
        failed += f;
        emit("running", Some(folder), uploaded, skipped, failed);
    }

    if cancel.load(Ordering::Relaxed) {
        emit("cancelled", None, uploaded, skipped, failed);
        return Ok(());
    }

    info!(
        "[restore] done account={} uploaded={} skipped={} failed={}",
        account_id, uploaded, skipped, failed
    );
    emit("completed", None, uploaded, skipped, failed);
    Ok(())
}

async fn restore_folder(
    state: &Arc<DaemonState>,
    account_id: &str,
    mut account: ImapConfig,
    folder: &str,
    msgs: &[LocalMsg],
    cancel: &AtomicBool,
) -> (u32, u32, u32) {
    if cancel.load(Ordering::Relaxed) { return (0, 0, 0); }
    // A long restore outlives a token.
    if let Some(fresh) = migration::renewed_config(state, account_id, &account, false).await {
        account = fresh;
    }
    if account.uses_jmap() {
        return restore_folder_jmap(state, account_id, account, folder, msgs, cancel).await;
    }
    let pool = &state.imap_pool;
    let mut dest = match open_dest(state, account_id, &mut account, folder).await {
        Ok(d) => Some(d),
        Err(e) => {
            warn!("[restore] {} cannot be written, skipping folder: {}", folder, e);
            return (0, 0, msgs.len() as u32);
        }
    };
    let (mut uploaded, mut skipped, mut failed) = (0, 0, 0);
    'msgs: for (i, msg) in msgs.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) { break; }
        let raw = match std::fs::read(&msg.path) {
            Ok(b) => b,
            Err(e) => { warn!("[restore] read {:?} failed: {}", msg.path, e); failed += 1; continue; }
        };
        let mid = migration::extract_message_id(&raw).and_then(|m| mailvault_core::maildir::message_id_value_key(&m));
        let internal_date = imap::internal_date_from_raw(&raw);
        // A connection that dies under the APPEND may have delivered it: the
        // second pass looks at the folder again, on a new connection, and
        // sends once more only what is not there.
        let mut sent = false;
        loop {
            if dest.is_none() {
                match open_dest(state, account_id, &mut account, folder).await {
                    Ok(d) => dest = Some(d),
                    Err(e) => {
                        warn!("[restore] lost {} and could not reconnect: {}", folder, e);
                        failed += (msgs.len() - i) as u32;
                        break 'msgs;
                    }
                }
            }
            let Some(Dest { guard, folder, ids: dest_ids }) = dest.as_mut() else { break };
            if mid.as_ref().is_some_and(|mid| dest_ids.contains(mid)) {
                if sent { uploaded += 1 } else { skipped += 1 }
                break;
            }
            // Without a Message-ID nothing says whether it arrived.
            if sent && mid.is_none() { failed += 1; break; }
            let lost = match tokio::time::timeout(
                std::time::Duration::from_secs(30),
                imap::append_email(&mut guard.session, folder, &raw, &msg.imap_flags, internal_date.as_deref()),
            ).await {
                Ok(Ok(_)) => { uploaded += 1; break; }
                Ok(Err(e)) if !imap::pool::is_connection_lost(&e) => {
                    warn!("[restore] APPEND uid {} to {} failed: {}", msg.uid, folder, e);
                    failed += 1;
                    break;
                }
                Ok(Err(e)) => e,
                Err(_) => "timed out".to_string(),
            };
            warn!("[restore] APPEND uid {} to {}: {}", msg.uid, folder, lost);
            dest = None;
            if sent { failed += 1; break; }
            sent = true;
        }
    }
    if let Some(Dest { guard, .. }) = dest {
        pool.return_priority(&account, guard).await;
    }
    (uploaded, skipped, failed)
}

/// A connection for writing to `folder`, the path it has on this server
/// (`migration::ensure_dest_folder_imap`), and the Message-IDs it holds.
struct Dest {
    guard: imap::pool::PooledSessionGuard,
    folder: String,
    ids: std::collections::HashSet<String>,
}

/// `try_open_dest`, once more on a dead socket, and once more with a new
/// token when the sign-in is refused. A folder that does not list is an
/// error: taken as empty, all it holds would be uploaded again.
async fn open_dest(state: &Arc<DaemonState>, account_id: &str, account: &mut ImapConfig, folder: &str) -> Result<Dest, String> {
    let pool = &state.imap_pool;
    let opened = imap::pool::retry_once_on_dead_socket(|_| try_open_dest(pool, account, folder)).await;
    if let Err(e) = &opened {
        if migration::is_sign_in_refused(e) {
            if let Some(fresh) = migration::renewed_config(state, account_id, account, true).await {
                *account = fresh;
                return try_open_dest(pool, account, folder).await;
            }
        }
    }
    opened
}

async fn try_open_dest(pool: &imap::ImapPool, account: &ImapConfig, folder: &str) -> Result<Dest, String> {
    let mut guard = pool.get_priority(account).await?;
    let opened = async {
        let folder = migration::ensure_dest_folder_imap(&mut guard.session, folder).await?;
        let ids = migration::fetch_dest_message_ids_imap(&mut guard.session, &folder).await?;
        Ok((folder, ids))
    }
    .await;
    match opened {
        Ok((folder, ids)) => Ok(Dest { guard, folder, ids }),
        Err(e) => {
            pool.discard(account, guard).await;
            Err(e)
        }
    }
}

/// `restore_folder` for a JMAP account: the mailbox at `folder` (made with
/// `Mailbox/set` when missing, `migration::ensure_dest_folder_jmap`), then
/// each message through `JmapSessions::import_raw` with its flags as
/// keywords and its Date as `receivedAt`. Counted as the IMAP path counts:
/// a new email is uploaded; one the mailbox already holds by Message-ID, or
/// that the server dedupes itself (`AlreadyExists`), is skipped, never
/// failed; the copy the server names also gets this mailbox's label, so the
/// folder lists it. Each new id is this daemon's own, so the sync never announces it.
async fn restore_folder_jmap(
    state: &Arc<DaemonState>,
    account_id: &str,
    mut account: ImapConfig,
    folder: &str,
    msgs: &[LocalMsg],
    cancel: &AtomicBool,
) -> (u32, u32, u32) {
    let made = match state.jmap.get(&account).await {
        Ok(acct) => migration::ensure_dest_folder_jmap(&acct, folder).await.map(|id| (acct, id)),
        Err(e) => Err(e),
    };
    let (acct, mailbox_id) = match made {
        Ok(made) => made,
        Err(e) => {
            warn!("[restore] JMAP mailbox {} unavailable, skipping folder: {}", folder, e);
            return (0, 0, msgs.len() as u32);
        }
    };
    let (mut uploaded, mut skipped, mut failed) = (0, 0, 0);
    for msg in msgs {
        if cancel.load(Ordering::Relaxed) { break; }
        let raw = match tokio::fs::read(&msg.path).await {
            Ok(b) => b,
            Err(e) => { warn!("[restore] read {:?} failed: {}", msg.path, e); failed += 1; continue; }
        };
        let keywords = flags_to_keywords(msg.imap_flags.split_whitespace());
        let received_at = received_at_of(&raw);
        let mut imported = state.jmap.import_raw(&account, &raw, &mailbox_id, &keywords, received_at.as_deref()).await;
        if imported.as_ref().is_err_and(|e| migration::is_sign_in_refused(&e.to_string())) {
            if let Some(fresh) = migration::renewed_config(state, account_id, &account, true).await {
                account = fresh;
                imported = state.jmap.import_raw(&account, &raw, &mailbox_id, &keywords, received_at.as_deref()).await;
            }
        }
        match imported {
            Ok(ImportResult::Created(_)) => uploaded += 1,
            // The server holds it already, maybe only in another mailbox: that
            // copy gets this folder's label, and the message counts as present.
            Ok(ImportResult::AlreadyExists { existing_id }) => {
                match crate::handlers::jmap_bridge::adopt_deduped(&acct, &existing_id, &mailbox_id, folder).await {
                    Ok(()) => skipped += 1,
                    Err(e) => { warn!("[restore] could not label the copy of uid {} in {}: {}", msg.uid, folder, e); failed += 1; }
                }
            }
            Err(e) => { warn!("[restore] import of uid {} to {} failed: {}", msg.uid, folder, e); failed += 1; }
        }
    }
    (uploaded, skipped, failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_local_flags_tauri_format() {
        assert_eq!(parse_local_flags("123:2,FS.eml"), "\\Flagged \\Seen");
        assert_eq!(parse_local_flags("9:2,R.eml"), "\\Answered");
        assert_eq!(parse_local_flags("9:2,AS.eml"), "\\Seen");
        assert_eq!(parse_local_flags("9:2,.eml"), "");
    }

    /// Task 1b: the `;2,` (Windows) spelling of the same Tauri-format names
    /// above must parse identically -- `info_flags` in place of the old
    /// `split(":2,")`.
    #[test]
    fn test_parse_local_flags_tauri_format_semicolon() {
        assert_eq!(parse_local_flags("123;2,FS.eml"), "\\Flagged \\Seen");
        assert_eq!(parse_local_flags("9;2,R.eml"), "\\Answered");
        assert_eq!(parse_local_flags("9;2,AS.eml"), "\\Seen");
        assert_eq!(parse_local_flags("9;2,.eml"), "");
    }

    #[test]
    fn test_parse_local_flags_core_format() {
        assert_eq!(parse_local_flags("123:seen,flagged:1700000000.eml"), "\\Seen \\Flagged");
        assert_eq!(parse_local_flags("123:replied:1700000000.eml"), "\\Answered");
        assert_eq!(parse_local_flags("123::1700000000.eml"), "");
    }

    /// Task 1b: not in the brief's enumeration, but the same defect --
    /// `maildir.rs`'s `with_uid` doc confirms the legacy `{uid}:{flags}:{ts}`
    /// name also ships with `;` on Windows, and the `else` branch here
    /// (`splitn(3, ':')`) hardcoded the colon exactly like the sites the
    /// brief lists. Fixed alongside them with `splitn(3, is_info_sep)`.
    #[test]
    fn test_parse_local_flags_core_format_semicolon() {
        assert_eq!(parse_local_flags("123;seen,flagged;1700000000.eml"), "\\Seen \\Flagged");
        assert_eq!(parse_local_flags("123;replied;1700000000.eml"), "\\Answered");
        assert_eq!(parse_local_flags("123;;1700000000.eml"), "");
    }

    #[test]
    fn test_parse_local_flags_none() {
        assert_eq!(parse_local_flags("123.eml"), "");
        assert_eq!(parse_local_flags("123:.eml"), "");
    }

    #[test]
    fn test_list_messages_in_dir() {
        use mailvault_core::maildir::{INFO_PREFIX, INFO_SEP};
        let mailbox = std::env::temp_dir().join("mailvault-test-restore-list");
        let dir = mailbox.join("cur");
        let _ = std::fs::remove_dir_all(&mailbox);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("10{INFO_PREFIX}S.eml")), b"a").unwrap();
        std::fs::write(dir.join(format!("2{INFO_PREFIX}.eml")), b"b").unwrap();
        std::fs::write(dir.join(format!("30{INFO_SEP}seen,flagged{INFO_SEP}1700000000.eml")), b"c").unwrap();
        std::fs::write(dir.join(format!("40{INFO_PREFIX}T.eml")), b"d").unwrap();
        std::fs::write(dir.join("local-index.json"), b"{}").unwrap();

        let msgs = list_messages_in_dir(&mailbox);
        let uids: Vec<u32> = msgs.iter().map(|m| m.uid).collect();
        assert_eq!(uids, vec![2, 10, 30]);
        let m30 = msgs.iter().find(|m| m.uid == 30).unwrap();
        assert_eq!(m30.imap_flags, "\\Seen \\Flagged");

        let _ = std::fs::remove_dir_all(&mailbox);
    }

    /// Task 1b: the `;`-spelled sibling of `test_list_messages_in_dir`,
    /// covering three sites at once: the uid-prefix split (line ~97, was
    /// `split(|c| c == ':' || c == '.')` -- not in the brief's enumeration,
    /// but the same defect, since a `;`-named file's uid would otherwise
    /// fail to parse and the whole message would be silently dropped), and
    /// the trashed-flag filter (lines ~101-104, both the Tauri-format and
    /// legacy-Core-format spellings, which the brief does list).
    #[test]
    fn test_list_messages_in_dir_semicolon() {
        let mailbox = std::env::temp_dir().join("mailvault-test-restore-list-semicolon");
        let dir = mailbox.join("cur");
        let _ = std::fs::remove_dir_all(&mailbox);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("10;2,S.eml"), b"a").unwrap();
        std::fs::write(dir.join("2;2,.eml"), b"b").unwrap();
        std::fs::write(dir.join("30;seen,flagged;1700000000.eml"), b"c").unwrap();
        std::fs::write(dir.join("40;2,T.eml"), b"d").unwrap();
        std::fs::write(dir.join("local-index.json"), b"{}").unwrap();

        let msgs = list_messages_in_dir(&mailbox);
        let uids: Vec<u32> = msgs.iter().map(|m| m.uid).collect();
        assert_eq!(uids, vec![2, 10, 30], "uid 40 (trashed) must still be excluded, and every uid must parse");
        let m30 = msgs.iter().find(|m| m.uid == 30).unwrap();
        assert_eq!(m30.imap_flags, "\\Seen \\Flagged");

        let _ = std::fs::remove_dir_all(&mailbox);
    }

    /// Task 7: a restore uploads a JMAP record's blob under the record's
    /// flags, and skips a trashed one, as it does Maildir files.
    #[test]
    fn restore_lists_records_with_their_blob_and_flags() {
        use mailvault_core::message_store::{self, Format};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        message_store::set_vault_format(root, Format::Jmap).unwrap();
        message_store::write(root, "acct", "INBOX", 10, b"Subject: ten\r\n\r\nx", &["seen".to_string(), "flagged".to_string()]).unwrap();
        message_store::write(root, "acct", "INBOX", 40, b"Subject: forty\r\n\r\ny", &["trashed".to_string()]).unwrap();
        let msgs = list_messages_in_dir(&message_store::mailbox_dir(root, "acct", "INBOX"));
        assert_eq!(msgs.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![10]);
        assert_eq!(msgs[0].imap_flags, "\\Flagged \\Seen");
        assert_eq!(std::fs::read(&msgs[0].path).unwrap(), b"Subject: ten\r\n\r\nx", "the blob, not the record");
    }
}
