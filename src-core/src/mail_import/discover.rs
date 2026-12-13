//! Where Outlook and Thunderbird keep their stores. Pure over the base
//! directories it is given: the daemon passes this machine's
//! (`discover_base_from_env`), tests pass their own. Discovery returns
//! candidate paths only; on the sandboxed Mac build the daemon cannot read
//! them until the user picks them, so the UI uses them as picker defaults.

use std::path::{Path, PathBuf};

use super::SourceKind;

/// The base directories discovery looks under.
#[derive(Debug, Clone, Default)]
pub struct DiscoverBase {
    pub home: Option<PathBuf>,
    /// Windows `%LOCALAPPDATA%`.
    pub local_app_data: Option<PathBuf>,
    /// Windows `%APPDATA%`.
    pub app_data: Option<PathBuf>,
    /// Windows `%USERPROFILE%`.
    pub user_profile: Option<PathBuf>,
}

/// A source found on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub path: PathBuf,
    pub kind: SourceKind,
    pub label: String,
}

/// Every Thunderbird profile root to look in, whether or not it exists:
/// macOS `~/Library/Thunderbird/Profiles`, Windows
/// `%APPDATA%\Thunderbird\Profiles`, Linux `~/.thunderbird` and the snap's
/// `~/snap/thunderbird/common/.thunderbird`.
pub fn thunderbird_roots(base: &DiscoverBase) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = &base.home {
        roots.push(home.join("Library").join("Thunderbird").join("Profiles"));
        roots.push(home.join(".thunderbird"));
        roots.push(home.join("snap").join("thunderbird").join("common").join(".thunderbird"));
    }
    if let Some(app_data) = &base.app_data {
        roots.push(app_data.join("Thunderbird").join("Profiles"));
    }
    roots
}

/// Where classic Outlook for Windows keeps its data files:
/// `%LOCALAPPDATA%\Microsoft\Outlook` (OSTs, older PSTs) and
/// `%USERPROFILE%\Documents\Outlook Files` (PSTs).
pub fn outlook_dirs(base: &DiscoverBase) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(local) = &base.local_app_data {
        dirs.push(local.join("Microsoft").join("Outlook"));
    }
    if let Some(profile) = &base.user_profile {
        dirs.push(profile.join("Documents").join("Outlook Files"));
    }
    dirs
}

fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    entries.sort();
    entries
}

fn file_label(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Outlook data files and Thunderbird profiles that exist under `base`.
pub fn discover(base: &DiscoverBase) -> Vec<Candidate> {
    let mut found = Vec::new();
    for dir in outlook_dirs(base) {
        for path in sorted_entries(&dir) {
            if !path.is_file() {
                continue;
            }
            let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase());
            let kind = match ext.as_deref() {
                Some("pst") => SourceKind::Pst,
                Some("ost") => SourceKind::Ost,
                _ => continue,
            };
            found.push(Candidate { label: file_label(&path), path, kind });
        }
    }
    for root in thunderbird_roots(base) {
        for path in sorted_entries(&root) {
            let profile = path.is_dir() && (path.join("prefs.js").is_file() || path.join("Mail").is_dir() || path.join("ImapMail").is_dir());
            if profile {
                found.push(Candidate { label: file_label(&path), path, kind: SourceKind::ThunderbirdProfile });
            }
        }
    }
    found.sort_by(|a, b| a.path.cmp(&b.path));
    found.dedup_by(|a, b| a.path == b.path);
    found
}

/// This machine's base directories (`%LOCALAPPDATA%`, `%APPDATA%` and
/// `%USERPROFILE%` are read on every platform and are simply unset off Windows).
pub fn discover_base_from_env() -> DiscoverBase {
    let env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    DiscoverBase { home: dirs::home_dir(), local_app_data: env("LOCALAPPDATA"), app_data: env("APPDATA"), user_profile: env("USERPROFILE") }
}
