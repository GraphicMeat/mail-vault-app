//! Thunderbird profiles. A profile holds one directory per account:
//! `Mail/<server>/` (POP and Local Folders) and `ImapMail/<server>/` (IMAP's
//! offline copies: only what Thunderbird downloaded, counted as it is).
//! A folder is an mbox file (with its `.msf` index beside it), its
//! subfolders in `<Name>.sbd/`; with the maildir store a folder is a
//! directory holding `cur/`. Messages keep their original bytes
//! (`converted = false`); the mbox splitter is the daemon's MBOX import's
//! (`crate::mbox_stream`). Messages Thunderbird marked expunged
//! (`X-Mozilla-Status` bit 0x0008) are not imported.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::{account_selected, io_error, ImportedMessage, Progress, Scan, SourceAccount, SourceFolder, SourceKind, Summary};
use crate::mbox_stream::{for_each_mbox_message, looks_like_mbox, mbox_unescape_from};
use crate::takeout::Role;

const MOZ_READ: u16 = 0x0001;
const MOZ_MARKED: u16 = 0x0004;
const MOZ_EXPUNGED: u16 = 0x0008;
const MAX_FOLDER_DEPTH: usize = 64;

/// Files and directories in an account directory that are never folders.
fn is_bookkeeping(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with('.')
        || [".msf", ".dat", ".json", ".html", ".htm", ".sqlite", ".log", ".mozmsgs", ".sbd", ".tmp", ".bak"].iter().any(|ext| lower.ends_with(ext))
}

/// The `X-Mozilla-Status` value of a message's header block (hex), `None`
/// when the header is absent. Only the header block is read.
pub fn mozilla_status(raw: &[u8]) -> Option<u16> {
    for line in raw.split(|&b| b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            return None;
        }
        let Some(colon) = line.iter().position(|&b| b == b':') else { continue };
        if line[..colon].eq_ignore_ascii_case(b"x-mozilla-status") {
            let value = std::str::from_utf8(&line[colon + 1..]).ok()?.trim();
            return u16::from_str_radix(value, 16).ok();
        }
    }
    None
}

/// Whether `dir` itself is a store of Thunderbird folders.
pub(crate) fn is_folder_store(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if is_bookkeeping(&name) {
            return false;
        }
        if path.is_dir() {
            path.join("cur").is_dir()
        } else {
            dir.join(format!("{name}.msf")).is_file()
        }
    })
}

struct Account {
    id: String,
    label: String,
    dir: PathBuf,
}

struct TbFolder {
    path: Vec<String>,
    location: PathBuf,
    maildir: bool,
    count: Option<u32>,
    role: Option<Role>,
}

/// `prefs.js` server entries: directory (as written) -> display label.
fn prefs_labels(profile: &Path) -> BTreeMap<String, String> {
    let Ok(text) = std::fs::read_to_string(profile.join("prefs.js")) else { return BTreeMap::new() };
    let re = regex::Regex::new(r#"user_pref\("mail\.server\.([A-Za-z0-9_]+)\.([A-Za-z_.-]+)",\s*"((?:[^"\\]|\\.)*)"\);"#).expect("prefs pattern");
    let mut servers: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for cap in re.captures_iter(&text) {
        servers.entry(cap[1].to_string()).or_default().insert(cap[2].to_string(), cap[3].replace("\\\\", "\\").replace("\\\"", "\""));
    }
    let mut out = BTreeMap::new();
    for prefs in servers.values() {
        let Some(dir) = prefs.get("directory-rel").map(|d| d.trim_start_matches("[ProfD]").replace('\\', "/")) else { continue };
        let label = prefs
            .get("name")
            .filter(|n| !n.is_empty())
            .cloned()
            .or_else(|| match (prefs.get("userName"), prefs.get("hostname")) {
                (Some(u), Some(h)) if !u.contains('@') => Some(format!("{u}@{h}")),
                (Some(u), _) => Some(u.clone()),
                (None, Some(h)) => Some(h.clone()),
                _ => None,
            });
        if let Some(label) = label {
            out.insert(dir.trim_end_matches('/').to_string(), label);
        }
    }
    out
}

fn dir_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    entries.sort();
    entries
}

fn accounts(path: &Path, kind: SourceKind) -> Vec<Account> {
    if kind == SourceKind::ThunderbirdFolder {
        let name = dir_name(path);
        return vec![Account { id: name.clone(), label: name, dir: path.to_path_buf() }];
    }
    let labels = prefs_labels(path);
    let mut out = Vec::new();
    for top in ["ImapMail", "Mail"] {
        for dir in sorted_entries(&path.join(top)) {
            if !dir.is_dir() {
                continue;
            }
            let name = dir_name(&dir);
            let id = format!("{top}/{name}");
            let label = labels.get(&id).cloned().unwrap_or_else(|| name.clone());
            out.push(Account { id, label, dir });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// A role from Thunderbird's well-known top-level folder names.
fn role_of(name: &str) -> Option<Role> {
    match name.to_ascii_lowercase().as_str() {
        "inbox" => Some(Role::Inbox),
        "sent" => Some(Role::Sent),
        "drafts" => Some(Role::Drafts),
        "trash" => Some(Role::Trash),
        "junk" => Some(Role::Spam),
        _ => None,
    }
}

fn maildir_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for sub in ["cur", "new"] {
        files.extend(sorted_entries(&dir.join(sub)).into_iter().filter(|p| p.is_file()));
    }
    files
}

fn is_mbox_folder(file: &Path, dir: &Path, name: &str) -> bool {
    if dir.join(format!("{name}.msf")).is_file() {
        return true;
    }
    let Ok(f) = std::fs::File::open(file) else { return false };
    let mut head = Vec::new();
    let _ = f.take(64 * 1024).read_to_end(&mut head);
    !head.is_empty() && looks_like_mbox(&head) && head.iter().any(|b| !b.is_ascii_whitespace())
}

fn walk(dir: &Path, prefix: &[String], depth: usize, out: &mut Vec<TbFolder>) {
    if depth > MAX_FOLDER_DEPTH {
        return;
    }
    let mut seen_names: Vec<String> = Vec::new();
    for entry in sorted_entries(dir) {
        let name = dir_name(&entry);
        if is_bookkeeping(&name) {
            continue;
        }
        let folder = if entry.is_dir() {
            entry.join("cur").is_dir().then(|| TbFolder {
                path: [prefix, &[name.clone()]].concat(),
                location: entry.clone(),
                maildir: true,
                count: Some(maildir_files(&entry).len() as u32),
                role: None,
            })
        } else if is_mbox_folder(&entry, dir, &name) {
            let empty = entry.metadata().map(|m| m.len() == 0).unwrap_or(false);
            Some(TbFolder { path: [prefix, &[name.clone()]].concat(), location: entry.clone(), maildir: false, count: empty.then_some(0), role: None })
        } else {
            None
        };
        let Some(mut folder) = folder else { continue };
        if depth == 0 {
            folder.role = role_of(&name);
        }
        let child_path = folder.path.clone();
        out.push(folder);
        seen_names.push(name.clone());
        let sbd = dir.join(format!("{name}.sbd"));
        if sbd.is_dir() {
            walk(&sbd, &child_path, depth + 1, out);
        }
    }
    // Subfolder directories whose parent has no folder file of its own.
    for entry in sorted_entries(dir) {
        let name = dir_name(&entry);
        let Some(base) = name.strip_suffix(".sbd") else { continue };
        if entry.is_dir() && !seen_names.iter().any(|s| s == base) {
            walk(&entry, &[prefix, &[base.to_string()]].concat(), depth + 1, out);
        }
    }
}

pub(crate) fn scan(path: &Path, kind: SourceKind) -> Result<Scan, String> {
    std::fs::read_dir(path).map_err(|e| io_error(path, &e))?;
    let accounts = accounts(path, kind);
    let mut folders = Vec::new();
    for account in &accounts {
        let mut found = Vec::new();
        walk(&account.dir, &[], 0, &mut found);
        folders.extend(found.into_iter().map(|f| SourceFolder { path: f.path, role: f.role, count: f.count, account: Some(account.id.clone()) }));
    }
    let total = folders.iter().map(|f| f.count.map(u64::from)).sum::<Option<u64>>();
    Ok(Scan { kind, accounts: accounts.into_iter().map(|a| SourceAccount { id: a.id, label: a.label }).collect(), folders, total })
}

/// The flags of one message, or `None` when Thunderbird expunged it.
fn flags(raw: &[u8], seen_default: bool) -> Option<(bool, bool)> {
    match mozilla_status(raw) {
        Some(status) if status & MOZ_EXPUNGED != 0 => None,
        Some(status) => Some((status & MOZ_READ != 0, status & MOZ_MARKED != 0)),
        None => Some((seen_default, false)),
    }
}

pub(crate) fn for_each(path: &Path, kind: SourceKind, filter: Option<&[String]>, f: &mut dyn FnMut(ImportedMessage, &Progress) -> bool) -> Result<Summary, String> {
    std::fs::read_dir(path).map_err(|e| io_error(path, &e))?;
    let mut plan: Vec<(String, TbFolder)> = Vec::new();
    for account in accounts(path, kind).into_iter().filter(|a| account_selected(filter, &a.id)) {
        let mut found = Vec::new();
        walk(&account.dir, &[], 0, &mut found);
        plan.extend(found.into_iter().map(|folder| (account.id.clone(), folder)));
    }
    let mut progress = Progress {
        folders_total: plan.len() as u32,
        total: plan.iter().map(|(_, f)| f.count.map(u64::from)).sum::<Option<u64>>(),
        ..Default::default()
    };
    for (account, folder) in &plan {
        progress.current_folder = folder.path.clone();
        let draft = folder.role == Some(Role::Drafts);
        let mut emit = |raw: Vec<u8>, seen_default: bool, progress: &mut Progress| -> bool {
            let Some((seen, flagged)) = flags(&raw, seen_default) else {
                progress.expunged += 1;
                return true;
            };
            let message = ImportedMessage { folder: folder.path.clone(), account: Some(account.clone()), role: folder.role, raw, seen, flagged, draft, converted: false };
            progress.completed += 1;
            f(message, progress)
        };
        if folder.maildir {
            for file in maildir_files(&folder.location) {
                let raw = match std::fs::read(&file) {
                    Ok(raw) => raw,
                    Err(e) => {
                        tracing::warn!("[mail-import] {} unreadable: {e}", file.display());
                        progress.failed += 1;
                        continue;
                    }
                };
                // Maildir's own seen flag (`:2,S`) stands in when there is no X-Mozilla-Status.
                let seen = file.file_name().map(|n| n.to_string_lossy().rsplit_once(":2,").is_some_and(|(_, fl)| fl.contains('S'))).unwrap_or(false);
                if !emit(raw, seen, &mut progress) {
                    return Ok(progress.summary(true));
                }
            }
        } else {
            let file = match std::fs::File::open(&folder.location) {
                Ok(file) => file,
                Err(e) => {
                    tracing::warn!("[mail-import] {} unreadable: {e}", folder.location.display());
                    progress.failed += 1;
                    progress.folders_done += 1;
                    continue;
                }
            };
            let mut stopped = false;
            let read = for_each_mbox_message(std::io::BufReader::with_capacity(1 << 20, file), |msg, _| {
                if emit(mbox_unescape_from(msg), false, &mut progress) {
                    true
                } else {
                    stopped = true;
                    false
                }
            });
            if stopped {
                return Ok(progress.summary(true));
            }
            if let Err(e) = read {
                tracing::warn!("[mail-import] {} read failed: {e}", folder.location.display());
                progress.failed += 1;
            }
        }
        progress.folders_done += 1;
    }
    Ok(progress.summary(false))
}
