//! What an account's backup keeps, and where.
//!
//! A full copy (the default) mirrors every folder on this computer and in the
//! backup folder. `only_all_mail` leaves the label folders out: Gmail's All
//! Mail holds each email once. An **archive** lives in the backup folder
//! alone:
//!
//! - a message goes straight to the backup folder, this computer keeps none;
//! - nothing is deleted there. A marker file beside the account's folders
//!   (`MARKER`) makes every purge a no-op, also one queued while the drive was
//!   away, until the account goes back to a full copy;
//! - what the folder holds decides what is missing, so a drive that was away
//!   for a year, or is read by another computer, goes on where it stopped.
//!   Uids say what is what: an IMAP folder's UIDVALIDITY and a Graph or JMAP
//!   mailbox's uid ledger are kept beside its messages. A folder the server
//!   numbered anew starts afresh, its old files set aside under another name;
//! - `free_up` removes this computer's archived copies, each one only after
//!   the backup folder was read back and holds the same bytes.

use super::*;
use crate::graph_ledger::{self, Ledger};
use crate::maildir::{mirror_cur, mirror_file_map, read_generation, write_generation};
use crate::mirror_mutation::{mutate_at, MirrorRoot};
use crate::records::drive;
use std::collections::HashMap;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BackupPlan {
    pub only_all_mail: bool,
    /// Spam and Bin too, which All Mail leaves out.
    pub junk: bool,
    pub archive: bool,
    /// An archive only.
    pub free_up: bool,
}

/// The backup folder stopped answering.
const SILENT: &str = "errors.backupFolderSilent";
/// An archive with nowhere to go.
const NEEDS_FOLDER: &str = "errors.backupArchiveNeedsFolder";
/// The backup folder numbers the account's messages another way than this
/// computer does.
const OTHER_ARCHIVE: &str = "errors.backupArchiveOther";
const MARKER: &str = ".mailvault-archive.json";
/// Freed copies whose entries are dropped in one go.
const FREED: usize = 100;

impl BackupPlan {
    /// Which of the account's folders are backed up, given their attributes.
    /// An All Mail the account hides from IMAP leaves every folder.
    pub(super) fn covers<'a>(&self, folders: impl Iterator<Item = &'a imap::MailboxInfo> + Clone) -> impl Fn(&imap::MailboxInfo) -> bool {
        let is = |folder: &imap::MailboxInfo, attr| imap::abd_cmds::has_attr(&folder.flags, attr);
        let every = !self.only_all_mail || !folders.clone().any(|f| !f.noselect && is(f, "All"));
        let junk = self.junk;
        move |f| every || is(f, "All") || (junk && (is(f, "Junk") || is(f, "Trash")))
    }
}

/// `work` on the backup folder, which an archive cannot go on without.
async fn on_archive<T: Send + 'static>(
    ctx: &BackupRunContext,
    what: &str,
    work: impl FnOnce(&Path, &Steps) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let root = PathBuf::from(ctx.live_mirror().ok_or(if ctx.mirror_root.is_some() { SILENT } else { NEEDS_FOLDER })?);
    match ctx.on_drive(what, move |steps| work(&root, steps)).await? {
        Some(done) => done.map_err(|e| in_words(&e)),
        None => Err(SILENT.to_string()),
    }
}

/// A failure of the backup folder as the user reads it.
pub(crate) fn in_words(error: &str) -> String {
    if error.starts_with("E_RECORDS_") {
        return if error == crate::records::E_LOCKED { "errors.recordsLocked" } else { "errors.recordsDamaged" }.to_string();
    }
    if error.starts_with("errors.") { error.to_string() } else { why_not_copied(error).to_string() }
}

// ── Nothing deleted ─────────────────────────────────────────────────────────

fn marker(root: &Path, email: &str) -> Result<PathBuf, String> {
    let cur = mirror_cur(root, email, "INBOX")?;
    Ok(cur.parent().and_then(Path::parent).unwrap_or(root).join(MARKER))
}

/// Whether `email`'s mail in the backup folder is an archive. Not known is yes.
pub(super) fn is_archive(root: &Path, email: &str) -> bool {
    marker(root, email).is_ok_and(|marker| marker.try_exists().unwrap_or(true))
}

/// Marks the account's mail in the backup folder as an archive, before a run
/// deletes or writes anything there.
pub(super) async fn mark(ctx: &BackupRunContext) -> Result<(), String> {
    let email = ctx.account.email.clone();
    on_archive(ctx, "archive mark", move |root, _| set_mark(root, &email, true)).await
}

/// An archive, or a copy again.
pub(super) fn set_mark(root: &Path, email: &str, archive: bool) -> Result<(), String> {
    if archive == is_archive(root, email) {
        return Ok(());
    }
    mutate_at(root, &marker(root, email)?, |marker| {
        let done = if archive {
            std::fs::create_dir_all(marker.parent().unwrap_or(marker)).and_then(|()| crate::fsx::write_atomic(marker, b"{\"archive\":true}"))
        } else {
            std::fs::remove_file(marker)
        };
        done.map_err(|e| e.to_string())
    })
}

// ── Whose uids they are ─────────────────────────────────────────────────────

/// Notes that the backup folder's mailbox `cur` is numbered by `now`. Files
/// numbered otherwise (`known`: by what, when the folder does not say) are set
/// aside first, and `true` returned.
pub(super) fn settle_generation(root: &Path, cur: &Path, known: Option<u32>, now: u32) -> Result<bool, String> {
    let Some(mailbox) = cur.parent() else { return Ok(false) };
    mutate_at(root, mailbox, |mailbox| {
        let noted = read_generation(mailbox);
        if noted == Some(now) {
            return Ok(false);
        }
        let old = noted.or(known).filter(|old| *old != now);
        let moved = old.is_some_and(|_| holds_files(&mailbox.join("cur")));
        if let Some(old) = old.filter(|_| moved) {
            set_aside(mailbox, &old.to_string())?;
        }
        write_generation(mailbox, now)?;
        Ok(moved)
    })
}

fn holds_files(cur: &Path) -> bool {
    std::fs::read_dir(cur).is_ok_and(|mut files| files.next().is_some())
}

/// Moves the files of `mailbox` to a folder of their own: `<name> (<why>)`.
fn set_aside(mailbox: &Path, why: &str) -> Result<(), String> {
    let name = mailbox.file_name().unwrap_or_default().to_string_lossy();
    let free = (1..)
        .map(|n| if n == 1 { format!("{name} ({why})") } else { format!("{name} ({why}-{n})") })
        .map(|name| mailbox.with_file_name(name).join("cur"))
        .find(|cur| !cur.exists())
        .unwrap_or_default();
    warn!("backup: the server numbered {:?} anew; its old files are kept in {:?}", mailbox, free);
    std::fs::create_dir_all(free.parent().unwrap_or(&free))
        .and_then(|()| std::fs::rename(mailbox.join("cur"), &free))
        .map_err(|e| e.to_string())?;
    drive::files_moved(&mailbox.join("cur"), &free)
}

/// The account goes over another transport from now on, and its archive's
/// numbers mean nothing there. The archive starts afresh, as for a folder the
/// server numbered anew: what each numbered folder holds is set aside under
/// another name. `false`: the backup folder holds no archive of the account.
pub(super) fn start_afresh(root: &Path, email: &str) -> Result<bool, String> {
    let handle = MirrorRoot::resolve(root)?;
    let root = handle.path();
    if !is_archive(root, email) {
        return Ok(false);
    }
    let account = marker(root, email)?;
    let numbers = |mailbox: &Path| {
        let ledger = |jmap| graph_ledger::ledger_path(mailbox, jmap);
        [mailbox.join(crate::maildir::GENERATION_FILE), ledger(false), ledger(true)].into_iter().filter(|file| file.exists()).collect::<Vec<_>>()
    };
    let mut mailboxes = Vec::new();
    for entry in walkdir::WalkDir::new(account.parent().unwrap_or(root)).min_depth(1) {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().is_dir() && !numbers(entry.path()).is_empty() {
            mailboxes.push(entry.into_path());
        }
    }
    for mailbox in mailboxes {
        mutate_at(root, &mailbox, |mailbox| {
            if holds_files(&mailbox.join("cur")) {
                set_aside(mailbox, "old")?;
            }
            // Last: a folder cut short here is found again by them.
            numbers(mailbox).iter().try_for_each(std::fs::remove_file).map_err(|e| e.to_string())
        })?;
    }
    Ok(true)
}

fn ledger_name(ctx: &BackupRunContext) -> Option<bool> {
    match ctx.account.transport() {
        crate::imap::Transport::Imap => None,
        transport => Some(transport == crate::imap::Transport::Jmap),
    }
}

/// The mailbox's uid ledger on this computer and beside its archive.
fn ledgers(ctx: &BackupRunContext, root: &Path, mailbox: &str, jmap: bool) -> Result<(PathBuf, PathBuf), String> {
    let here = crate::header_cache::sidecar_dir(&ctx.archive_ctx.root, &ctx.account_id, mailbox);
    let cur = mirror_cur(root, &ctx.account.email, mailbox)?;
    Ok((graph_ledger::ledger_path(&here, jmap), graph_ledger::ledger_path(cur.parent().unwrap_or(&cur), jmap)))
}

/// Both numberings in one. An error where they disagree: a uid would stand for
/// two messages, and one of them would never be archived.
fn merged(mut here: Ledger, there: Ledger) -> Result<Ledger, String> {
    let uid_of: HashMap<String, u32> = here.iter().map(|(uid, id)| (id.clone(), *uid)).collect();
    for (uid, id) in there {
        if here.get(&uid).is_some_and(|held| *held != id) || uid_of.get(&id).is_some_and(|held| *held != uid) {
            return Err(OTHER_ARCHIVE.to_string());
        }
        here.insert(uid, id);
    }
    Ok(here)
}

/// Keeps the mailbox's uid ledger beside its archive too.
pub(super) async fn keep_ledger(ctx: &BackupRunContext, mailbox: &str) -> Result<(), String> {
    let Some(jmap) = ledger_name(ctx).filter(|_| ctx.plan.archive) else { return Ok(()) };
    let (run, mailbox) = (ctx.clone(), mailbox.to_string());
    on_archive(ctx, "uid ledger", move |root, _| {
        let (here, there) = ledgers(&run, root, &mailbox, jmap)?;
        let ledger = graph_ledger::load(&here)?;
        if ledger == graph_ledger::load(&there)? {
            return Ok(());
        }
        mutate_at(root, &there, |there| graph_ledger::persist(there, &ledger))
    })
    .await
}

// ── What the archive holds ──────────────────────────────────────────────────

/// The uids of `mailbox` in the archive, after this computer's own copies went
/// there. Nothing comes back: this computer holds what it holds.
pub(super) async fn archived_uids(ctx: &BackupRunContext, mailbox: &str) -> Result<HashSet<u32>, String> {
    let (run, name) = (ctx.clone(), mailbox.to_string());
    let uids = on_archive(ctx, "pre-sync", move |root, steps| {
        let archive = &run.archive_ctx;
        let vault = crate::message_store::mailbox_dir(&archive.root, &run.account_id, &name);
        let cur = mirror_cur(root, &run.account.email, &name)?;
        MirrorRoot::resolve(root)?;
        let ours = read_generation(&vault);
        match ledger_name(&run) {
            Some(jmap) => {
                let (here, there) = ledgers(&run, root, &name, jmap)?;
                let (mine, theirs) = (graph_ledger::load(&here)?, graph_ledger::load(&there)?);
                if mine.is_empty() && theirs.is_empty() && holds_files(&cur) {
                    // Nothing says which message is which.
                    mutate_at(root, cur.parent().unwrap_or(&cur), |mailbox| set_aside(mailbox, "old"))?;
                }
                let both = merged(mine.clone(), theirs)?;
                if both != mine {
                    (archive.gate)(&mut || graph_ledger::persist(&here, &both))?;
                }
            }
            None => {
                if let (Some(ours), None) = (ours, cur.parent().and_then(read_generation)) {
                    settle_generation(root, &cur, None, ours)?;
                }
            }
        }
        // Copies numbered another way than the archive are not its messages.
        let theirs = cur.parent().and_then(read_generation);
        if ours.is_none() || theirs.is_none() || ours == theirs {
            let failed = std::cell::RefCell::new(None);
            let cur_here = crate::message_store::maildir_messages_dir(&vault);
            copy_to_backup_at(
                root,
                &cur_here,
                &cur,
                &mut |_| {
                    (steps.step)();
                    !(steps.stop)() && failed.borrow().is_none()
                },
                &|checked, total| {
                    if !run.drive_stuck() {
                        run.verifying(&name, checked, total);
                    }
                },
                &|_, why| {
                    if !why.is_empty() {
                        failed.borrow_mut().get_or_insert_with(|| why.to_string());
                    }
                },
            );
            if let Some(why) = failed.into_inner() {
                return Err(why);
            }
        }
        let mut uids = scan_external_uids(root, &run.account.email, &name)?;
        uids.extend(drive::deleted_in(&cur));
        Ok(uids)
    })
    .await?;
    ctx.compared(mailbox, uids.len(), Some(BTreeSet::new()));
    Ok(uids)
}

/// The server's UIDVALIDITY of `mailbox`. `true`: the archive's files are of
/// another numbering and were set aside, it holds none now.
pub(super) async fn archive_numbered(ctx: &BackupRunContext, mailbox: &str, known: Option<u32>, now: Option<u32>) -> Result<bool, String> {
    let Some(now) = now else { return Ok(false) };
    let (email, name) = (ctx.account.email.clone(), mailbox.to_string());
    let moved = on_archive(ctx, "numbering", move |root, _| settle_generation(root, &mirror_cur(root, &email, &name)?, known, now)).await?;
    if moved {
        ctx.compared(mailbox, 0, Some(BTreeSet::new()));
    }
    Ok(moved)
}

/// The numbering the archive of `mailbox` notes.
pub(super) async fn archive_numbering(ctx: &BackupRunContext, mailbox: &str) -> Result<Option<u32>, String> {
    let (email, name) = (ctx.account.email.clone(), mailbox.to_string());
    on_archive(ctx, "numbering", move |root, _| Ok(mirror_cur(root, &email, &name)?.parent().and_then(read_generation))).await
}

/// Writes `raw` to the archive, over the damaged file of the uid when there is
/// one, and returns where. An archive has no second place for the message, so
/// a failure ends the run.
pub(super) async fn store_archived(ctx: &BackupRunContext, mailbox: &str, uid: u32, raw: Vec<u8>, flags: &[String], replace: bool) -> Result<PathBuf, String> {
    let (email, name, filename) = (ctx.account.email.clone(), mailbox.to_string(), crate::maildir::mirror_filename(uid, flags));
    on_archive(ctx, "message copy", move |root, _| {
        let cur = mirror_cur(root, &email, &name)?;
        let path = replace.then(|| mirror_file_map(&cur).remove(&uid)).flatten().unwrap_or_else(|| cur.join(filename));
        mutate_at(root, &path, |path| {
            std::fs::create_dir_all(path.parent().unwrap_or(path)).map_err(|e| e.to_string())?;
            if path.exists() { drive::put_again(path, path, &raw) } else { drive::put(path, &raw, crate::fsx::write_atomic) }
        })?;
        Ok(path)
    })
    .await
}

/// The archive's copy of `uid`.
pub(super) async fn read_archived(ctx: &BackupRunContext, mailbox: &str, uid: u32) -> Result<Option<Vec<u8>>, String> {
    let (email, name) = (ctx.account.email.clone(), mailbox.to_string());
    on_archive(ctx, "message read", move |root, _| {
        let Some(path) = mirror_file_map(&mirror_cur(root, &email, &name)?).remove(&uid) else { return Ok(None) };
        std::fs::read(path).map(Some).map_err(|e| e.to_string())
    })
    .await
}

// ── Freeing this computer ───────────────────────────────────────────────────

/// The archive's files under Gmail's message ids.
pub(super) type ByGmailId = HashMap<u64, PathBuf>;

/// Removes this computer's archived copies of `mailbox` that the archive holds
/// byte for byte, under the same uid or as the file `elsewhere` names. A
/// message that left the server stays: here is where the app shows it.
pub(super) async fn free(ctx: &BackupRunContext, mailbox: &str, on_server: HashMap<u32, Option<PathBuf>>) -> Result<usize, String> {
    let (run, name) = (ctx.clone(), mailbox.to_string());
    on_archive(ctx, "freeing space", move |root, steps| {
        let archive = &run.archive_ctx;
        let there = mirror_file_map(&mirror_cur(root, &run.account.email, &name)?);
        let mut freed = Vec::new();
        let mut count = 0;
        for (uid, path) in crate::message_store::archived_paths(&archive.root, &run.account_id, &name) {
            if (steps.stop)() {
                break;
            }
            (steps.step)();
            let Some(elsewhere) = on_server.get(&uid) else { continue };
            let Ok(raw) = crate::message_store::read_path(&path) else { continue };
            if !there.get(&uid).into_iter().chain(elsewhere).any(|copy| holds_for_good(copy, &raw)) {
                continue;
            }
            let removed = crate::vault_files::free(&archive.registry, &archive.root, &run.account_id, &name, uid, &raw, &archive.gate);
            match removed {
                Ok(true) => freed.push(uid),
                Ok(false) => {}
                Err(e) => warn!("backup: {}: UID {} not freed: {}", name, uid, e),
            }
            if freed.len() >= FREED {
                count += freed.len();
                (run.custody_forget)(&name, std::mem::take(&mut freed));
            }
        }
        count += freed.len();
        if !freed.is_empty() {
            (run.custody_forget)(&name, freed);
        }
        Ok(count)
    })
    .await
}

/// `copy` holds exactly `raw`, and the disk was told to keep it.
fn holds_for_good(copy: &Path, raw: &[u8]) -> bool {
    if drive::mail_size(copy, raw.len() as u64) != Some(raw.len() as u64) {
        return false;
    }
    let kept = std::fs::OpenOptions::new().read(true).write(true).open(copy).and_then(|f| match f.sync_all() {
        Err(e) if !sync_unsupported(&e) => Err(e),
        _ => Ok(()),
    });
    kept.is_ok() && drive::proves(copy, raw)
}
