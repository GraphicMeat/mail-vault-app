//! What a backup run knows about an account's copies: per folder, how many
//! emails the vault holds, how many are still to download, and which vault
//! copies the backup folder lacks. The screen shows these numbers between
//! runs too, so a failed copy stays counted until a later run writes it.

use super::*;
use std::collections::{BTreeMap, BTreeSet};

/// Beside the account's folders in the vault: it moves and goes with them.
const FILE: &str = ".backup-coverage.json";

#[derive(Clone, Debug, Default, PartialEq, Serialize, serde::Deserialize)]
pub(super) struct FolderCopies {
    pub vault: usize,
    /// On the server, not in the vault yet.
    pub left: usize,
    /// In the vault, not in the backup folder.
    pub uncopied: BTreeSet<u32>,
}

#[derive(Clone, Debug, Default, Serialize, serde::Deserialize)]
pub(super) struct Coverage {
    /// The backup folder `uncopied` was compared with.
    mirror: Option<String>,
    /// Why a copy failed last, as a catalog key.
    pub why: Option<String>,
    pub folders: BTreeMap<String, FolderCopies>,
    /// How many folders the account has.
    #[serde(default)]
    pub of_folders: usize,
    /// The emails are in the backup folder alone (`BackupPlan::archive`):
    /// `FolderCopies::vault` counts that one.
    #[serde(default)]
    archive: bool,
}

/// The totals the app shows.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct CoverageTotals {
    /// In the vault or still to download.
    pub emails: usize,
    pub vault: usize,
    /// In the backup folder. `None`: there is none.
    pub copied: Option<usize>,
    /// The backup folder is the only place: `vault` is `copied`.
    pub archive: bool,
    /// Every folder of the account is counted.
    pub complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl Coverage {
    /// What the last run left, for a run against `mirror`.
    pub fn load(root: &Path, account_id: &str, mirror: Option<&str>, archive: bool) -> Self {
        // Numbers of the other kind count something else.
        let mut kept = read(root, account_id).filter(|kept| kept.archive == archive).unwrap_or_default();
        kept.archive = archive;
        match mirror {
            // Nothing is missing from a backup folder nobody has.
            None => {
                kept.why = None;
                kept.folders.values_mut().for_each(|f| f.uncopied.clear());
            }
            // Another folder: nothing is known about what it holds.
            Some(_) if kept.mirror.as_deref() != mirror => kept = Self { archive, ..Default::default() },
            Some(_) => {}
        }
        kept.mirror = mirror.map(str::to_string);
        kept
    }

    pub fn totals(&self) -> CoverageTotals {
        let vault = self.folders.values().map(|f| f.vault).sum();
        let left: usize = self.folders.values().map(|f| f.left).sum();
        let uncopied = self.uncopied();
        CoverageTotals {
            emails: vault + left,
            vault,
            copied: self.mirror.as_ref().map(|_| vault.saturating_sub(uncopied)),
            archive: self.archive,
            complete: self.of_folders > 0 && self.folders.len() >= self.of_folders,
            why: self.why.clone().filter(|_| uncopied > 0),
        }
    }

    pub fn uncopied(&self) -> usize {
        self.folders.values().map(|f| f.uncopied.len()).sum()
    }

    pub fn save(&self, root: &Path, account_id: &str) -> Result<(), String> {
        let path = file(root, account_id);
        let json = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(path.parent().unwrap_or(root)).and_then(|()| crate::fsx::write_atomic(&path, &json)).map_err(|e| e.to_string())
    }
}

fn account_dir(root: &Path, account_id: &str) -> PathBuf {
    crate::vault_files::account_dir(&root.join("Maildir"), &crate::search_index::text::vault_dir_name(account_id))
}

fn file(root: &Path, account_id: &str) -> PathBuf {
    account_dir(root, account_id).join(FILE)
}

fn read(root: &Path, account_id: &str) -> Option<Coverage> {
    serde_json::from_slice(&std::fs::read(file(root, account_id)).ok()?).ok()
}

/// The account's numbers after its last run. `None` before the first one.
/// `folder_since`: when the user chose the backup folder (epoch ms), `None`
/// without one. A run before that says nothing about what the folder holds.
pub fn coverage_of(root: &Path, account_id: &str, folder_since: Option<u64>) -> Option<CoverageTotals> {
    let mut kept = read(root, account_id)?;
    let ran = std::fs::metadata(file(root, account_id)).and_then(|m| m.modified()).ok()?;
    let ran = ran.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    if folder_since.is_none_or(|since| ran < since) {
        kept.mirror = None;
        kept.why = None;
    }
    Some(kept.totals())
}

/// The first `limit` vault emails the backup folder lacks, newest first in
/// each folder, and how many there are.
pub fn uncopied_emails(root: &Path, account_id: &str, limit: usize) -> (usize, Vec<serde_json::Value>) {
    let Some(kept) = read(root, account_id) else { return (0, Vec::new()) };
    let mut emails = Vec::new();
    for (mailbox, folder) in kept.folders.iter().filter(|(_, f)| !f.uncopied.is_empty()) {
        let room = limit - emails.len();
        if room == 0 {
            break;
        }
        let paths = crate::message_store::raw_paths_at(&crate::message_store::mailbox_dir(root, account_id, mailbox));
        for uid in folder.uncopied.iter().rev().take(room) {
            let head = paths.get(uid).and_then(|path| crate::maildir::read_header_text(path)).unwrap_or_default();
            let entry = archive::custody_entry_from_raw(*uid, head.as_bytes(), &[]);
            emails.push(serde_json::json!({
                "mailbox": mailbox, "uid": uid, "subject": entry["subject"], "from": entry["from"], "date": entry["date"],
            }));
        }
    }
    (kept.uncopied(), emails)
}

/// A failed copy's error in words the user can act on.
pub(super) fn why_not_copied(error: &str) -> &'static str {
    let error = error.to_ascii_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| error.contains(w));
    if says(&["no space", "disk full", "not enough space", "quota"]) {
        "errors.backupFolderFull"
    } else if says(&["permission denied", "access is denied", "read-only", "not permitted"]) {
        "errors.backupFolderReadOnly"
    } else if says(&["not responding", "unavailable", "backupdrivestuck"]) {
        "errors.backupFolderSilent"
    } else {
        "errors.backupCopyFailed"
    }
}
