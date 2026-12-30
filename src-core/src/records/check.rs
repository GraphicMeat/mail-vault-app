//! Check archive: the log's chain, seals and timestamps, then every file against its hash.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;

use super::{seal, stamp, Archive, Event, Fault, Log, Records, E_CODE};

pub const E_CHANGED: &str = "E_RECORDS_CHANGED: This mail is not the one that was archived";
pub const E_STOPPED: &str = "E_RECORDS_STOPPED: The check was stopped";

/// One mail in a report.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub folder: String,
    pub uid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seals {
    /// Lines whose seal was checked with the recovery code.
    pub right: usize,
    /// The first line whose seal is wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broken: Option<u64>,
    /// Lines no code was given for, or that another code sealed.
    pub unchecked: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Nothing is wrong.
    pub good: bool,
    pub lines: usize,
    pub faults: Vec<Fault>,
    /// The line this computer wrote and no longer finds: the log was cut or replaced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lost_line: Option<u64>,
    pub seals: Seals,
    /// The newest good timestamp, and how many are wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp: Option<stamp::Stamp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamped_line: Option<u64>,
    pub bad_stamps: usize,
    pub files: usize,
    pub unchanged: usize,
    pub changed: Vec<Item>,
    pub missing: Vec<Item>,
    /// Files in the archive's folders that the log does not know.
    pub unknown: Vec<Item>,
    /// Files the drive would not give.
    pub unreadable: Vec<Item>,
    /// Mail that was already on the drive when records began.
    pub found: usize,
    /// The newest line's hash: kept elsewhere, it proves the log up to that line.
    pub head: String,
}

impl Report {
    pub fn log_ok(&self) -> bool {
        self.faults.is_empty() && self.lost_line.is_none() && self.seals.broken.is_none() && self.bad_stamps == 0
    }

    pub fn ok(&self) -> bool {
        self.log_ok() && [&self.changed, &self.missing, &self.unknown, &self.unreadable].iter().all(|l| l.is_empty())
    }
}

/// The folder a file directory belongs to, as the log names it: `<mail root>/<folder>/cur`, or
/// `<folder>/orphaned` for mail the backup set aside.
pub fn folder_of(mail_root: &Path, dir: &Path) -> Option<String> {
    let name = dir.file_name()?;
    let mailbox = if name == "cur" { dir.parent()? } else if name == crate::maildir::ORPHAN_DIR { dir } else { return None };
    let folder = mailbox.strip_prefix(mail_root).ok()?;
    Some(folder.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
}

/// Every mail file under the account's folder on the drive, by folder and uid.
pub fn files_on_drive(mail_root: &Path) -> std::io::Result<HashMap<(String, u32), Vec<PathBuf>>> {
    let mut files: HashMap<(String, u32), Vec<PathBuf>> = HashMap::new();
    if !mail_root.exists() {
        return Ok(files);
    }
    for entry in walkdir::WalkDir::new(mail_root) {
        let entry = entry?;
        let path = entry.path();
        let (Some(name), Some(cur)) = (path.file_name().and_then(|n| n.to_str()), path.parent()) else { continue };
        if !entry.file_type().is_file() || name.starts_with('.') {
            continue;
        }
        let Some(folder) = folder_of(mail_root, cur) else { continue };
        if let Some(uid) = crate::maildir::mirror_filename_uid(name) {
            files.entry((folder, uid)).or_default().push(path.to_path_buf());
        }
    }
    Ok(files)
}

fn check_seals(log: &Log, code: Option<&str>) -> Seals {
    let mut out = Seals::default();
    // A key begins with its `sealed` line, or with `opened` just before it at the very start.
    let mut starts: Vec<(usize, Option<&str>)> = Vec::new();
    for (i, line) in log.lines.iter().enumerate() {
        if let Event::Sealed { salt, code } = &line.event {
            let first = if i == 1 && matches!(log.lines[0].event, Event::Opened { .. }) { 0 } else { i };
            starts.push((first, code.then_some(salt.as_str())));
        }
    }
    out.unchecked = starts.first().map_or(log.lines.len(), |s| s.0);
    for (k, (from, salt)) in starts.iter().enumerate() {
        let to = starts.get(k + 1).map_or(log.lines.len(), |next| next.0);
        let lines = &log.lines[*from..to];
        let key = code.zip(*salt).map(|(code, salt)| seal::first_key(code, salt)).filter(|key| lines.first().is_some_and(|l| l.seal == seal::seal(key, &l.hash)));
        let Some(mut key) = key else {
            out.unchecked += lines.len();
            continue;
        };
        for line in lines {
            if line.seal != seal::seal(&key, &line.hash) {
                out.broken = out.broken.or(Some(line.n));
                break;
            }
            out.right += 1;
            key = seal::next(&key);
        }
    }
    out
}

/// Check the whole archive. `step(done, total)` is told after each file and answers whether to go
/// on. Nothing is written but one `checked` line at the end.
pub fn run(archive: &Archive, code: Option<&str>, mut step: impl FnMut(usize, usize) -> bool) -> Result<Report, String> {
    let code = code.map(|c| seal::read_code(c).ok_or(E_CODE)).transpose()?;
    let log = archive.read()?;
    let now = crate::clock::now_secs();
    let mut report = Report { lines: log.lines.len(), faults: log.faults.clone(), head: log.lines.last().map(|l| l.hash.clone()).unwrap_or_default(), ..Default::default() };

    // The line this computer wrote last, and one it missed before.
    if let Some(state) = archive.state() {
        let last = (state.n > 0).then(|| (state.n, state.hash.clone()));
        let written = state.lost.iter().chain(&last);
        report.lost_line = written.filter(|(n, hash)| !log.lines.iter().any(|l| l.n == *n && l.hash == *hash)).map(|(n, _)| *n).min();
    }
    report.seals = check_seals(&log, code.as_deref());
    if code.is_some() && report.seals.right == 0 && report.seals.broken.is_none() {
        return Err(E_CODE.into());
    }
    let hashes: HashMap<u64, &str> = log.lines.iter().map(|l| (l.n, l.hash.as_str())).collect();
    for line in &log.lines {
        let Event::Stamped { line: about, token } = &line.event else { continue };
        let found = hashes.get(about).and_then(|hash| stamp::verify(&B64.decode(token).ok()?, hash, now)).filter(|s| s.good);
        match found {
            Some(stamp) => (report.stamp, report.stamped_line) = (Some(stamp), Some(*about)),
            None => report.bad_stamps += 1,
        }
    }

    let records = Records::of(&log);
    let mut on_drive = files_on_drive(&archive.root.join(&archive.email)).map_err(|e| format!("records: {e}"))?;
    let mut kept: Vec<_> = records.kept.values().collect();
    // Folder by folder, so a hard disk reads forward.
    kept.sort_by(|a, b| (&a.mail.folder, a.mail.uid).cmp(&(&b.mail.folder, b.mail.uid)));
    let total = kept.len();
    report.found = kept.iter().filter(|k| k.found).count();
    for (i, kept) in kept.iter().enumerate() {
        let item = || Item { folder: kept.mail.folder.clone(), uid: kept.mail.uid, line: Some(kept.line) };
        match on_drive.remove(&(kept.mail.folder.clone(), kept.mail.uid)) {
            None => report.missing.push(item()),
            Some(paths) => {
                report.files += paths.len();
                let hashes: Vec<Option<String>> = paths.iter().map(|p| std::fs::read(p).ok().map(|b| seal::sha256(&b))).collect();
                let right = hashes.iter().filter(|h| h.as_deref() == Some(kept.mail.file_hash())).count();
                if right > 0 {
                    report.unchanged += 1;
                } else if hashes.contains(&None) {
                    report.unreadable.push(item());
                } else {
                    report.changed.push(item());
                }
                // A second file under the same number is one the log says nothing about.
                if right > 0 && right < paths.len() {
                    report.unknown.push(Item { line: None, ..item() });
                }
            }
        }
        if !step(i + 1, total) {
            return Err(E_STOPPED.into());
        }
    }
    let left: HashSet<(String, u32)> = on_drive.into_keys().collect();
    report.files += left.len();
    report.unknown.extend(left.into_iter().map(|(folder, uid)| Item { folder, uid, line: None }));
    report.unknown.sort_by(|a, b| (&a.folder, a.uid).cmp(&(&b.folder, b.uid)));

    report.good = report.ok();
    archive.keep_report(&report)?;
    archive.append(&[Event::Checked { files: report.files, changed: report.changed.len() + report.unreadable.len(), missing: report.missing.len(), unknown: report.unknown.len(), log_ok: report.log_ok() }])?;
    Ok(report)
}
