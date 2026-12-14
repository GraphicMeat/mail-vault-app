//! Reading mail out of other clients' stores: Outlook PST/OST files, Mac
//! Outlook `.olm` exports and Thunderbird profiles (mbox and maildir stores).
//!
//! The SOURCE side of the import: each reader walks its store and yields one
//! [`ImportedMessage`] at a time (folder path, raw RFC 822 bytes, flags). The
//! daemon's import sink decides where each message lands; nothing here
//! touches the vault. Everything is blocking and single-threaded: the PST
//! reader holds `Rc` values, so a store is opened, walked and dropped inside
//! the one call, never across threads or an `.await`.

use std::path::Path;

use crate::takeout::Role;

pub mod discover;
pub mod lzfu;
pub mod mapi_mime;
pub mod olm;
pub mod pst;
pub mod rtf;
pub mod thunderbird;

/// The file or folder is none of the formats below.
pub const E_MAIL_IMPORT_UNKNOWN_FORMAT: &str = "E_MAIL_IMPORT_UNKNOWN_FORMAT";
/// The source could not be opened or read (corrupt, truncated, vanished).
pub const E_MAIL_IMPORT_UNREADABLE: &str = "E_MAIL_IMPORT_UNREADABLE";
/// Another program holds the file open (Windows: Outlook running keeps its OST/PST locked).
pub const E_MAIL_IMPORT_LOCKED: &str = "E_MAIL_IMPORT_LOCKED";
/// The operating system refused access (sandbox, snap confinement, permissions).
pub const E_MAIL_IMPORT_ACCESS_DENIED: &str = "E_MAIL_IMPORT_ACCESS_DENIED";

/// What a source is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    /// Outlook personal folders file (`.pst`), ANSI or Unicode.
    Pst,
    /// Outlook offline store (`.ost`), including the Outlook 2013+ 4 KiB layout.
    Ost,
    /// Mac Outlook export archive (`.olm`).
    Olm,
    /// A Thunderbird profile directory (`prefs.js`, `Mail/`, `ImapMail/`).
    ThunderbirdProfile,
    /// One Thunderbird account or local-folders directory (mbox files with `.msf` siblings,
    /// or maildir folders).
    ThunderbirdFolder,
}

impl SourceKind {
    /// Stable lowercase name for RPC payloads.
    pub fn as_str(self) -> &'static str {
        match self {
            SourceKind::Pst => "pst",
            SourceKind::Ost => "ost",
            SourceKind::Olm => "olm",
            SourceKind::ThunderbirdProfile => "thunderbirdProfile",
            SourceKind::ThunderbirdFolder => "thunderbirdFolder",
        }
    }
}

/// One account inside a source (a Thunderbird server directory, an OLM
/// `Local` or `Accounts/<name>` tree). PST/OST sources have none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceAccount {
    pub id: String,
    pub label: String,
}

/// One folder of the source. `path` is the display path from the store's
/// top (never including the account), `role` comes from the store's own
/// special-folder markers (PST entry IDs, Thunderbird's well-known file
/// names), never from a localized display name. `count` is the folder's
/// message count when it is cheap to know (PST content count, OLM and maildir
/// files), `None` for mbox files (counting would read the whole file).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFolder {
    pub path: Vec<String>,
    pub role: Option<Role>,
    pub count: Option<u32>,
    pub account: Option<String>,
}

/// What `scan` finds. `total` is the sum of the known folder counts, `None`
/// when any mail folder's count is unknown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scan {
    pub kind: SourceKind,
    pub accounts: Vec<SourceAccount>,
    pub folders: Vec<SourceFolder>,
    pub total: Option<u64>,
}

/// One message to import. `raw` is a complete RFC 822 message. `converted`
/// is true when the bytes were rebuilt from a non-MIME store (PST/OST/OLM),
/// so they never equal another copy byte for byte; false when they are the
/// source's original bytes (Thunderbird).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedMessage {
    pub folder: Vec<String>,
    pub account: Option<String>,
    pub role: Option<Role>,
    pub raw: Vec<u8>,
    pub seen: bool,
    pub flagged: bool,
    pub draft: bool,
    pub converted: bool,
}

/// Source-side progress, handed with every message. `total` is the scan's
/// estimate (`None` when unknown). `skipped_non_mail` counts calendar,
/// contact, task and note items, `expunged` Thunderbird messages marked
/// deleted, `failed` messages that could not be read or converted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Progress {
    pub folders_done: u32,
    pub folders_total: u32,
    pub completed: u64,
    pub total: Option<u64>,
    pub skipped_non_mail: u64,
    pub expunged: u64,
    pub failed: u64,
    /// Thunderbird messages it downloaded only in part (`X-Mozilla-Status`
    /// 0x0400): their bodies are not on disk, so they are not imported.
    pub partial: u64,
    pub current_folder: Vec<String>,
}

/// The final counts of a `for_each_message` run. `stopped` is true when the
/// callback asked to stop.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Summary {
    pub messages: u64,
    pub skipped_non_mail: u64,
    pub expunged: u64,
    pub failed: u64,
    pub partial: u64,
    pub folders: u32,
    pub stopped: bool,
}

/// Work out what `path` is from its content, never its extension.
/// PST/OST: the `!BDN` magic and `wMagicClient` (`SM` or `SO`). OLM: a zip
/// holding a `com.microsoft.__Messages` tree. A directory with `prefs.js`,
/// `Mail/` or `ImapMail/` is a Thunderbird profile; one holding mbox files
/// with `.msf` siblings or maildir folders is a Thunderbird folder store.
pub fn detect(path: &Path) -> Result<SourceKind, String> {
    let meta = std::fs::metadata(path).map_err(|e| io_error(path, &e))?;
    if meta.is_dir() {
        // A directory the OS will not let us list is refused as that, never
        // read as "none of the formats" (every probe below would say no).
        std::fs::read_dir(path).map_err(|e| io_error(path, &e))?;
        if path.join("prefs.js").is_file() || path.join("Mail").is_dir() || path.join("ImapMail").is_dir() {
            return Ok(SourceKind::ThunderbirdProfile);
        }
        if thunderbird::is_folder_store(path) {
            return Ok(SourceKind::ThunderbirdFolder);
        }
        return Err(format!("{E_MAIL_IMPORT_UNKNOWN_FORMAT}: {} holds no Thunderbird folders", path.display()));
    }
    let mut head = [0u8; 12];
    let n = {
        use std::io::Read;
        let mut file = std::fs::File::open(path).map_err(|e| io_error(path, &e))?;
        let mut n = 0;
        while n < head.len() {
            match file.read(&mut head[n..]) {
                Ok(0) => break,
                Ok(k) => n += k,
                Err(e) => return Err(io_error(path, &e)),
            }
        }
        n
    };
    let head = &head[..n];
    if head.len() >= 10 && &head[..4] == b"!BDN" {
        match &head[8..10] {
            b"SM" => return Ok(SourceKind::Pst),
            b"SO" => return Ok(SourceKind::Ost),
            _ => {}
        }
    }
    if head.starts_with(b"PK\x03\x04") && olm::is_olm(path) {
        return Ok(SourceKind::Olm);
    }
    Err(format!("{E_MAIL_IMPORT_UNKNOWN_FORMAT}: {} is not a PST, OST or OLM file", path.display()))
}

/// An I/O failure as one of the error codes: locked by another program,
/// refused by the OS, or simply unreadable.
pub(crate) fn io_error(path: &Path, e: &std::io::Error) -> String {
    // ERROR_SHARING_VIOLATION (32) and ERROR_LOCK_VIOLATION (33): Outlook holds the file.
    let code = if cfg!(windows) && matches!(e.raw_os_error(), Some(32) | Some(33)) {
        E_MAIL_IMPORT_LOCKED
    } else if e.kind() == std::io::ErrorKind::PermissionDenied {
        E_MAIL_IMPORT_ACCESS_DENIED
    } else {
        E_MAIL_IMPORT_UNREADABLE
    };
    format!("{code}: {}: {e}", path.display())
}

/// Folder walk and counts, no message bodies.
pub fn scan(path: &Path) -> Result<Scan, String> {
    let kind = detect(path)?;
    match kind {
        SourceKind::Pst | SourceKind::Ost => pst::scan(path, kind),
        SourceKind::Olm => olm::scan(path),
        SourceKind::ThunderbirdProfile | SourceKind::ThunderbirdFolder => thunderbird::scan(path, kind),
    }
}

/// Stream every mail message of `path` to `f`, one at a time. With
/// `account_filter`, only the listed source accounts are read (PST/OST
/// sources have no accounts and ignore it). `f` returns `false` to stop;
/// what was handed over stays handed over. A message that cannot be read or
/// converted is counted in `failed` and skipped; only a source that cannot
/// be opened at all is an error.
pub fn for_each_message(
    path: &Path,
    account_filter: Option<&[String]>,
    mut f: impl FnMut(ImportedMessage, &Progress) -> bool,
) -> Result<Summary, String> {
    let kind = detect(path)?;
    match kind {
        SourceKind::Pst | SourceKind::Ost => pst::for_each(path, kind, &mut f),
        SourceKind::Olm => olm::for_each(path, account_filter, &mut f),
        SourceKind::ThunderbirdProfile | SourceKind::ThunderbirdFolder => thunderbird::for_each(path, kind, account_filter, &mut f),
    }
}

impl Progress {
    pub(crate) fn summary(&self, stopped: bool) -> Summary {
        Summary {
            messages: self.completed,
            skipped_non_mail: self.skipped_non_mail,
            expunged: self.expunged,
            failed: self.failed,
            partial: self.partial,
            folders: self.folders_done,
            stopped,
        }
    }
}

/// Whether `account` passes `filter` (no filter passes everything).
pub(crate) fn account_selected(filter: Option<&[String]>, account: &str) -> bool {
    filter.is_none_or(|ids| ids.iter().any(|id| id == account))
}

/// The WHATWG label of a Windows code page, where one exists.
fn codepage_label(cpid: u32) -> Option<&'static str> {
    Some(match cpid {
        65001 => "utf-8",
        1200 => "utf-16le",
        1201 => "utf-16be",
        874 => "windows-874",
        1250 => "windows-1250",
        1251 => "windows-1251",
        1252 | 20127 | 28591 => "windows-1252",
        1253 => "windows-1253",
        1254 => "windows-1254",
        1255 => "windows-1255",
        1256 => "windows-1256",
        1257 => "windows-1257",
        1258 => "windows-1258",
        866 => "ibm866",
        932 => "shift_jis",
        936 => "gbk",
        949 | 51949 => "euc-kr",
        950 => "big5",
        54936 => "gb18030",
        20866 => "koi8-r",
        21866 => "koi8-u",
        28592 => "iso-8859-2",
        28593 => "iso-8859-3",
        28594 => "iso-8859-4",
        28595 => "iso-8859-5",
        28596 => "iso-8859-6",
        28597 => "iso-8859-7",
        28598 => "iso-8859-8",
        28603 => "iso-8859-13",
        28605 => "iso-8859-15",
        50220..=50222 => "iso-2022-jp",
        51932 => "euc-jp",
        10000 => "macintosh",
        10007 => "x-mac-cyrillic",
        _ => return None,
    })
}

/// Decode `bytes` in the Windows code page `cpid` (`PR_INTERNET_CPID`,
/// `PR_MESSAGE_CODEPAGE`), windows-1252 when unknown. Trailing NULs dropped.
pub fn decode_codepage(bytes: &[u8], cpid: Option<u32>) -> String {
    let label = cpid.and_then(codepage_label).unwrap_or("windows-1252");
    let mut end = bytes.len();
    if label.starts_with("utf-16") {
        while end >= 2 && bytes[end - 2] == 0 && bytes[end - 1] == 0 {
            end -= 2;
        }
    } else {
        while end > 0 && bytes[end - 1] == 0 {
            end -= 1;
        }
    }
    let charset = charset::Charset::for_label(label.as_bytes()).unwrap_or_else(|| charset::Charset::for_label(b"windows-1252").expect("windows-1252"));
    charset.decode_without_bom_handling(&bytes[..end]).0.into_owned()
}
