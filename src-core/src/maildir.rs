//! Maildir filename and repair helpers: uid parsing (`vault_filename_uid`,
//! `find_by_uid`, `uid_file_map`), the external-mirror uid rule, copy
//! verification, generation repair and orphan handling. The vault file
//! writer and readers (`store`, `read`, `list`, `delete`, `set_flags`, …)
//! live in `vault_files`, not here.
//! Layout: {root}/Maildir/{account_id}/{mailbox}/cur/{uid}:2,{flags}.eml
//! (the app's own format). Beside `cur/`, `.decrypted/{uid}.eml` holds an
//! OpenPGP message's decrypted copy (`crate::pgp`): never a vault row.

use std::fs;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

/// Find a file by UID in a Maildir/cur directory. Matches a name that starts
/// with the canonical decimal uid followed by an info separator (`:`, or `;`
/// on Windows) — under either spelling, on every platform, since a vault
/// written on one OS is routinely read on another.
pub fn find_by_uid(cur_dir: &Path, uid: u32) -> Option<PathBuf> {
    let prefix = uid.to_string();
    if let Ok(entries) = fs::read_dir(cur_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix(prefix.as_str()) {
                if rest.starts_with(is_info_sep) {
                    return Some(entry.path());
                }
            }
        }
    }
    None
}

/// The Maildir info separator. `:` everywhere except Windows, where Win32
/// reads a colon in a filename as the alternate-data-stream marker and rejects
/// the name outright. `;` is Dovecot's own substitute on such filesystems.
///
/// Writers use this constant. **Readers must accept both spellings on every
/// platform** (`is_info_sep`, `info_flags`, `has_info`): a vault written on one
/// OS is routinely read on another, and existing mac and Linux vaults are full
/// of colons that no migration is going to rewrite.
pub const INFO_SEP: char = if cfg!(windows) { ';' } else { ':' };

/// `INFO_SEP` followed by the Maildir version marker: what a vault filename
/// carries between the uid and its flag letters.
pub const INFO_PREFIX: &str = if cfg!(windows) { ";2," } else { ":2," };

/// Either spelling of the info separator, on any platform.
pub fn is_info_sep(c: char) -> bool {
    c == ':' || c == ';'
}

/// The part of a vault filename after `<sep>2,` — the flag letters and the
/// extension — under either spelling. `None` when the name carries no info
/// part at all (a legacy `12.eml` / `12_S.eml` name, or a stray file).
pub fn info_flags(name: &str) -> Option<&str> {
    name.split_once(":2,").or_else(|| name.split_once(";2,")).map(|(_, rest)| rest)
}

/// Whether the name carries an info part under either spelling. The test every
/// vault scan uses to tell a vault row from a stray file.
pub fn has_info(name: &str) -> bool {
    info_flags(name).is_some()
}

/// Re-spell an externally supplied vault filename's info separator to this
/// platform's own (`INFO_PREFIX`), keeping the uid prefix and the flags/
/// extension untouched. A name with no info part (`has_info`) is returned
/// unchanged — nothing to respell.
///
/// Used wherever a vault filename arrives from outside this process (an
/// imported backup ZIP, a restore source) instead of being built fresh by
/// `vault_files::build_maildir_filename`. Written verbatim, a `:2,`-spelled
/// name landing on Windows does not error — NTFS reads the `:` as an
/// alternate-data-stream separator and silently creates a hidden stream
/// under the bare uid instead of a real file, so the message looks imported
/// (no error) but is not actually on disk under any name a listing will
/// find. Read side of the same fact: `is_info_sep`/`info_flags` already
/// accept both spellings, since a vault written on one OS is routinely read
/// on another; this is the write-side counterpart for a name this process
/// did not build itself.
pub fn respell_for_platform(name: &str) -> String {
    match name.split_once(":2,").or_else(|| name.split_once(";2,")) {
        Some((prefix, rest)) => format!("{prefix}{INFO_PREFIX}{rest}"),
        None => name.to_string(),
    }
}

/// First uid of the range mbox import numbers its messages from. An IMAP
/// server hands out uids from 1 up and never gets near here, so an imported
/// message cannot take a number a real server message will have (it did at
/// `max local + 1`: the server row then hid the import, and that server
/// message opened the imported body). Watermarks and allocators over vault
/// files skip this range.
pub const IMPORT_UID_BASE: u32 = 0xC000_0000;

/// No uid this app gives a copy of its own (`vault_files::free_local_uid`, the
/// clock in seconds) lies below this; a server's uids stay far under it.
pub const LOCAL_UID_BASE: u32 = 1_500_000_000;

/// The uid a vault filename carries, by `find_by_uid`'s exact rule: the name
/// starts with the canonical decimal uid and an info separator (`:`, or `;`
/// on Windows — either spelling parses on every platform). `u32::parse` alone
/// would also take `07:` and `+7:`, which `find_by_uid(7)` never matches.
pub fn vault_filename_uid(name: &str) -> Option<u32> {
    let (digits, _) = name.split_once(is_info_sep)?;
    let canonical = !digits.is_empty()
        && digits.bytes().all(|b| b.is_ascii_digit())
        && (digits == "0" || !digits.starts_with('0'));
    if canonical { digits.parse().ok() } else { None }
}

/// Every `<uid>:…` file in a Maildir `cur/` directory, keyed by uid, in ONE
/// directory pass. `find_by_uid` rescans the directory per call, which is
/// quadratic when a caller resolves a whole folder. Same matching rule as
/// `find_by_uid` (`vault_filename_uid`): legacy `12.eml` / `12_S.eml` names
/// are not vault rows. If two files carry the same uid the first one
/// `read_dir` yields wins, exactly as `find_by_uid` behaves.
pub fn uid_file_map(cur_dir: &Path) -> std::collections::HashMap<u32, PathBuf> {
    let mut map = std::collections::HashMap::new();
    let Ok(entries) = fs::read_dir(cur_dir) else { return map };
    for entry in entries.flatten() {
        let Some(uid) = vault_filename_uid(&entry.file_name().to_string_lossy()) else { continue };
        map.entry(uid).or_insert_with(|| entry.path());
    }
    map
}

/// The path an earlier `uid_file_map` listed for `uid`, if it is still there.
/// A flag change renames the file after the listing is taken, so a listed
/// path that is gone gets one `find_by_uid` rescan before the uid counts as
/// absent. A caller never looks up uids the listing did not have: that is
/// what keeps a whole selection linear.
pub fn find_listed_by_uid(cur_dir: &Path, uid: u32, listed: &Path) -> Option<PathBuf> {
    if listed.exists() {
        Some(listed.to_path_buf())
    } else {
        find_by_uid(cur_dir, uid)
    }
}

/// `<mirror_root>/<email>/<mailbox>/cur`: the external backup mirror's
/// message directory for one mailbox, the one builder for mirror paths. The
/// mirror keys a folder by the account's email and the mailbox's own name
/// (no `vault_dir_name`), and stays Maildir `.eml` whatever the vault's format.
pub fn mirror_cur(mirror_root: &Path, email: &str, mailbox: &str) -> Result<PathBuf, String> {
    if !mirror_component_safe(email)
        || !mirror_safe(mailbox)
        || !mailbox.split(['/', '\\']).all(mirror_component_safe)
    {
        return Err("errors.backupUnsafePath".to_string());
    }
    Ok(mirror_cur_in(&mirror_root.join(email).join(mailbox)))
}

/// Whether a mailbox avoids traversal on either separator. Kept compatible
/// with folder operations; mirror_cur also validates each target component.
pub fn mirror_safe(mailbox: &str) -> bool {
    let b = mailbox.as_bytes();
    if b.is_empty() || mailbox.contains('\0') || b[0] == b'/' || b[0] == b'\\' {
        return false;
    }
    if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
        return false;
    }
    mailbox.split(['/', '\\']).all(|step| !step.is_empty() && step != "." && step != "..")
}

fn mirror_component_safe(component: &str) -> bool {
    let b = component.as_bytes();
    if component.is_empty()
        || component == "."
        || component == ".."
        || component.contains(['/', '\\', '\0'])
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
    {
        return false;
    }
    // On Unix these are literal names with no path-redirection semantics.
    // Win32 aliases and alternate streams must be refused before Windows IO.
    if !cfg!(windows) {
        return true;
    }
    if component.ends_with(['.', ' '])
        || component.chars().any(|c| c < ' ' || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let stem = component.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|digit| matches!(digit, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
        })
}

/// The message directory of the mirror's mailbox directory
/// `mirror_mailbox_dir` (`<mirror_root>/<email>/<mailbox>`), for a caller that
/// already holds that directory.
pub fn mirror_cur_in(mirror_mailbox_dir: &Path) -> PathBuf {
    mirror_mailbox_dir.join("cur")
}

/// The Maildir flag letter a flag names (`archived` or `a` → `A`, `draft` →
/// `D`, `flagged` → `F`, `replied` → `R`, `seen` → `S`, `trashed` → `T`, any
/// case), `None` for a flag no letter carries (`\Seen`, a keyword). The one
/// word-to-letter mapping: `build_maildir_filename` and
/// `message_store::flag_letters` both use it.
pub(crate) fn flag_letter(flag: &str) -> Option<char> {
    match flag.to_lowercase().as_str() {
        "archived" | "a" => Some('A'),
        "draft" | "d" => Some('D'),
        "flagged" | "f" => Some('F'),
        "replied" | "r" => Some('R'),
        "seen" | "s" => Some('S'),
        "trashed" | "t" => Some('T'),
        _ => None,
    }
}

/// Build a vault filename from UID and flags: `{uid}:2,{letters}.eml` (`;2,`
/// on Windows, see `maildir::INFO_SEP`), letters sorted and deduped (A D F R S T).
pub fn build_maildir_filename(uid: u32, flags: &[String]) -> String {
    let mut flag_chars: Vec<char> = flags.iter().filter_map(|f| flag_letter(f)).collect();
    flag_chars.sort();
    flag_chars.dedup();
    let flag_str: String = flag_chars.into_iter().collect();
    format!("{}{}{}.eml", uid, crate::maildir::INFO_PREFIX, flag_str)
}

/// The flags a vault file name carries, as the Maildir words AND as the IMAP
/// names — `seen` and `\Seen` both, for a file named `12:2,AS.eml`.
///
/// Every row in the app asks `flags.includes('\Seen')`; a row built from its
/// .eml used to get the words alone and render unread whatever the file said.
/// The words stay, because `build_maildir_filename` and the archived checks
/// read them; the names are what the rest of the app reads.
pub fn parse_flags_from_filename(filename: &str) -> Vec<String> {
    let Some(flags_part) = crate::maildir::info_flags(filename) else { return Vec::new() };
    let mut flags = Vec::new();
    for c in flags_part.chars() {
        match c {
            'A' => flags.push("archived".to_string()),
            'D' => flags.push("draft".to_string()),
            'F' => flags.push("flagged".to_string()),
            'R' => flags.push("replied".to_string()),
            'S' => flags.push("seen".to_string()),
            'T' => flags.push("trashed".to_string()),
            _ => {}
        }
    }
    for (word, name) in [("seen", "\\Seen"), ("flagged", "\\Flagged"), ("replied", "\\Answered")] {
        if flags.iter().any(|f| f == word) {
            flags.push(name.to_string());
        }
    }
    flags
}

/// The mirror's file name for `uid` under `flags`: the vault's Maildir name
/// (`<uid>:2,<FLAGS>.eml`), so the flags survive a restore from the mirror.
/// The mirror stays Maildir `.eml` whatever the vault's format.
pub fn mirror_filename(uid: u32, flags: &[String]) -> String {
    build_maildir_filename(uid, flags)
}

/// The flags a mirror file's name holds, read as a vault name's
/// (`<uid>:2,<FLAGS>[.eml]`; a legacy `<uid>.eml` holds none).
pub fn mirror_flags(name: &str) -> Vec<String> {
    parse_flags_from_filename(name)
}

/// Every entry of the mirror folder `dir` whose name carries a uid by the
/// mirror's rule (`mirror_filename_uid`), as `(uid, name, path)` in `read_dir`
/// order, directories included. A folder that will not list holds none.
pub fn mirror_files(dir: &Path) -> Vec<(u32, String, PathBuf)> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            mirror_filename_uid(&name).map(|uid| (uid, name, entry.path()))
        })
        .collect()
}

/// A complete external-mirror inventory, preserving the names, paths and
/// duplicate uids returned by `read_dir`, including directory entries.
/// Opening or iterating the directory must succeed before any entries return.
pub fn try_mirror_files(dir: &Path) -> std::io::Result<Vec<(u32, String, PathBuf)>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(uid) = mirror_filename_uid(&name) {
            files.push((uid, name, entry.path()));
        }
    }
    Ok(files)
}

/// The uid a message filename carries by the external mirror's rule: the text
/// before the first `:`, `;`, `.` or `_`. The mirror has held
/// `<uid>:2,<flags>[.eml]` (`;`-spelled on Windows, same as every other vault
/// name), legacy `<uid>.eml` and `<uid>_<flags>.eml`. Looser than
/// `vault_filename_uid` (it also takes `07.eml` and `+7.eml`), which is what
/// every mirror check has always matched.
pub fn mirror_filename_uid(name: &str) -> Option<u32> {
    name.split(|c: char| c == ':' || c == ';' || c == '.' || c == '_').next()?.parse().ok()
}

/// Every file in `dir` keyed by `mirror_filename_uid`, in ONE directory pass,
/// first entry per uid wins. The per-uid mirror lookup rescans the directory
/// on every call, and on the external drive that is the slowest disk the app
/// touches.
pub fn mirror_file_map(dir: &Path) -> HashMap<u32, PathBuf> {
    let mut map = HashMap::new();
    let Ok(entries) = fs::read_dir(dir) else { return map };
    for entry in entries.flatten() {
        let Some(uid) = mirror_filename_uid(&entry.file_name().to_string_lossy()) else { continue };
        map.entry(uid).or_insert_with(|| entry.path());
    }
    map
}

/// Which copies of a fetched message a backup still has to write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopiesToWrite {
    /// The vault holds the uid: neither side is written, and the message does
    /// not count as backed up.
    Nothing,
    /// The vault copy only: no mirror is configured, or it holds the uid.
    Vault,
    VaultAndMirror,
}

/// A backup's per-message decision, from uid sets instead of a directory
/// rescan of each side per message. `vault` holds the keys of a
/// `uid_file_map` listing of `cur/`, `mirror` those of a `mirror_file_map`
/// listing of the mirror folder (`None` when no mirror is configured), each
/// plus every uid the run has written there since. The vault gates both
/// sides, as the rescans did.
pub fn copies_to_write(uid: u32, vault: &HashSet<u32>, mirror: Option<&HashSet<u32>>) -> CopiesToWrite {
    if vault.contains(&uid) {
        CopiesToWrite::Nothing
    } else if matches!(mirror, Some(mirrored) if !mirrored.contains(&uid)) {
        CopiesToWrite::VaultAndMirror
    } else {
        CopiesToWrite::Vault
    }
}


#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct EmlMigrationStats {
    pub renamed: u64,
    pub already_ok: u64,
    pub skipped_non_message: u64,
    pub errors: u64,
}

const MAILDIR_VERSION_FILE: &str = ".maildir_version";
const MAILDIR_CURRENT_VERSION: u32 = 3;

/// One-time migration: append `.eml` to every Maildir message file that lacks
/// the extension. Idempotent — guarded by `{data_dir}/Maildir/.maildir_version`.
///
/// Walks `{data_dir}/Maildir/*/*/{cur,new,tmp}/` and renames files whose name
/// looks like a Maildir message (`{uid}:...`) but does not already end in
/// `.eml`. Files that don't match the pattern (a stray JSON file, say) are
/// left alone.
pub fn migrate_add_eml_extension(data_dir: &Path) -> EmlMigrationStats {
    let mut stats = EmlMigrationStats::default();
    let maildir_root = data_dir.join("Maildir");
    if !maildir_root.exists() {
        return stats;
    }

    let version_path = maildir_root.join(MAILDIR_VERSION_FILE);
    if let Ok(s) = fs::read_to_string(&version_path) {
        if s.trim().parse::<u32>().unwrap_or(0) >= MAILDIR_CURRENT_VERSION {
            return stats;
        }
    }

    let account_dirs = match fs::read_dir(&maildir_root) {
        Ok(d) => d,
        Err(e) => {
            warn!("migrate_add_eml_extension: read Maildir root failed: {}", e);
            return stats;
        }
    };

    for account_entry in account_dirs.flatten() {
        if !account_entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let mailbox_dirs = match fs::read_dir(account_entry.path()) {
            Ok(d) => d,
            Err(_) => continue,
        };
        for mailbox_entry in mailbox_dirs.flatten() {
            if !mailbox_entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            for sub in ["cur", "new", "tmp"] {
                let dir = mailbox_entry.path().join(sub);
                if !dir.exists() {
                    continue;
                }
                rename_dir_add_eml(&dir, &mut stats);
            }
        }
    }

    if let Err(e) = fs::write(&version_path, MAILDIR_CURRENT_VERSION.to_string()) {
        warn!("migrate_add_eml_extension: write version file failed: {}", e);
    }

    info!(
        "migrate_add_eml_extension: renamed={} already_ok={} skipped={} errors={}",
        stats.renamed, stats.already_ok, stats.skipped_non_message, stats.errors
    );
    stats
}

fn rename_dir_add_eml(dir: &Path, stats: &mut EmlMigrationStats) {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();

        // Heuristic: Maildir message filenames start with `{uid}` and an info separator.
        // Anything else (a stray JSON file, hidden files, etc.) is left alone.
        let looks_like_message = name
            .split(is_info_sep)
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .is_some();
        if !looks_like_message {
            stats.skipped_non_message += 1;
            continue;
        }

        if name.ends_with(".eml") {
            stats.already_ok += 1;
            continue;
        }

        let src = entry.path();
        let dst = dir.join(format!("{}.eml", name));
        if dst.exists() {
            // Collision: a sibling already has the `.eml` variant. Leave the
            // extension-less file in place — readers match by `{uid}:` prefix,
            // so the first hit still resolves. Don't silently overwrite.
            warn!("migrate_add_eml_extension: collision, skipping: {:?}", src);
            stats.errors += 1;
            continue;
        }
        match fs::rename(&src, &dst) {
            Ok(()) => stats.renamed += 1,
            Err(e) => {
                warn!("migrate_add_eml_extension: rename {:?} failed: {}", src, e);
                stats.errors += 1;
            }
        }
    }
}

// ── Vault generation (UIDVALIDITY) ──────────────────────────────────────────
//
// The vault is keyed (account_id, mailbox, uid) and, until this file existed,
// recorded nothing about *which* UID space that uid came from. A mailbox's UID
// space is only meaningful within one UIDVALIDITY generation: when the server
// reissues it — a change-server migration, or a reissue the server does on its
// own — every uid the vault holds names a different message, or no message at
// all. The read still lands on a real file, so nothing errors: `find_by_uid`
// hands back a message that was archived under that number by the *previous*
// server, and every caller that asks "is uid N archived?" gets a yes about
// some other message.
//
// `.uidvalidity` (a sibling of `cur/`) records
// the generation the files in `cur/` are keyed under. When it names a
// generation the server has replaced, `repair_generation` re-binds what it can
// by Message-ID and moves the rest out of the uid namespace into `orphaned/`.
//
// A *missing* stamp is a different question, and answering it the same way was
// a bug: a vault dir written by `archive_emails` or by the scheduled backup has
// no stamp until the first repair writes one, so the first open treated every
// copy of a message the server no longer has - deleted by a cleanup rule, by
// the user, by another client - as a reissue casualty. There the mailbox is
// adopted instead: files still bind by Message-ID, and one that binds to
// nothing keeps its place unless its uid is one the current generation has
// handed to some other message. Only that collision is set aside.
//
// Nothing here deletes mail. A message that isn't on the new server is exactly
// the message the vault is *for*; it moves to `orphaned/` (still on disk,
// still exportable) rather than being destroyed to reclaim space. But
// `orphaned/` is not listed, searched or exported by the app, so a file put
// there is a file the user cannot see - which is why it takes a real collision,
// not merely an absence, to put one there on a first open.

use std::collections::{HashMap, HashSet};
use std::io::Read;

pub const GENERATION_FILE: &str = ".uidvalidity";
pub const ORPHAN_DIR: &str = "orphaned";
/// The folder beside `cur` that holds OpenPGP messages' decrypted copies
/// (written by `crate::pgp`).
pub const DECRYPTED_DIR: &str = ".decrypted";

/// Two-phase rename marker. A rebind can target a uid that an as-yet-unvisited
/// file still occupies, so every rebind lands on `{final}.regen` first and the
/// whole set is un-suffixed once `cur/` holds no old-generation names.
const REGEN_SUFFIX: &str = ".regen";

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationRepair {
    /// False when the stamp already matched — the hot path, one small file read.
    pub ran: bool,
    /// Files re-keyed to the uid the current generation gives their Message-ID,
    /// or saved mail it does not list to a local one of the import range.
    pub rebound: Vec<(u32, u32)>,
    /// Old uids moved to `orphaned/`: cached copies the server does not list,
    /// and second copies.
    pub orphaned: Vec<u32>,
    /// Files an earlier repair set aside that this one could bind after all.
    pub recovered: Vec<u32>,
    /// Files whose Message-ID still resolves to the uid they already had, plus
    /// the locally-created ones that were never the server's to renumber.
    pub kept: u32,
    pub errors: u32,
    /// The generation now recorded for this mailbox.
    pub generation: u32,
    /// JMAP records turned back into Maildir files before the repair
    /// (`message_store::repair_generation`): the repair works on names.
    pub demoted: u32,
}

/// Strip the angle brackets and surrounding space so both sides of the join
/// agree. `read_message_id` keeps `<...>` from the header value; a sidecar
/// written by the frontend may not, and neither side is worth rewriting for
/// this.
pub fn normalize_message_id(raw: &str) -> String {
    raw.trim().trim_start_matches('<').trim_end_matches('>').trim().to_string()
}

/// The bytes under a message's headers; None when no blank line ends them.
pub fn body_of(raw: &[u8]) -> Option<&[u8]> {
    let at = (0..raw.len()).find_map(|i| match &raw[i..] {
        [b'\r', b'\n', b'\r', b'\n', ..] => Some(i + 4),
        [b'\n', b'\n', ..] => Some(i + 2),
        _ => None,
    })?;
    Some(&raw[at..])
}

/// Whether two messages hold one body. An empty one, or none, is every
/// contentless message's body: it proves nothing.
pub fn same_body(a: &[u8], b: &[u8]) -> bool {
    matches!((body_of(a), body_of(b)), (Some(a), Some(b)) if a == b && !a.trim_ascii().is_empty())
}

/// Whether two Message-IDs can name the same message: unless BOTH sides carry
/// an id (after [`normalize_message_id`]; a blank one is none) and the two
/// differ, they can. Uids restart after a UIDVALIDITY change, so a uid alone can
/// name another message, but a side with no id proves nothing against the
/// other. Case is kept: this is the strict rule, not the folded one of
/// `fetch_mode::same_message`.
pub fn same_message_ids(ours: Option<&str>, other: Option<&str>) -> bool {
    let norm = |id: Option<&str>| id.map(normalize_message_id).filter(|id| !id.is_empty());
    match (norm(ours), norm(other)) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

/// Which of `uids` the vault holds, split three ways: verified, missing,
/// mismatched.
///
/// A file under the uid's name is the weakest of proofs: uids are per-mailbox
/// and a recreated mailbox reissues them, so the file sitting at uid 12 may be
/// a different message than the one the caller is about to delete from the
/// server. Where the caller knows what Message-ID it expects, that is checked
/// and a disagreement lands in `mismatched` - never in `verified`.
///
/// The absence of proof is not proof of a swap: a uid with no expected id, or
/// a file whose header carries none, verifies on presence alone.
///
/// Only an ARCHIVED copy (`A` in its current name) counts. A working-cache
/// copy (an opened or downloaded message, no `A`) is not an archive: the
/// eviction worker may delete it once the server has the message, so a
/// server delete that trusted it could lose the last copy. A uid whose only
/// file is a cache copy is `missing`.
pub fn verify_copies(
    cur_dir: &Path,
    uids: &[u32],
    expected_ids: Option<&HashMap<u32, String>>,
) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    verify_listed(cur_dir, &archived_file_map(cur_dir), uids, expected_ids)
}

/// Whether a vault file name carries the `A` (archived) flag letter.
pub fn carries_archived(name: &str) -> bool {
    info_flags(name).is_some_and(|rest| rest.split('.').next().unwrap_or("").contains('A'))
}

/// `uid_file_map` restricted to archived copies: a uid with a cache copy and
/// an `A` copy side by side maps to the `A` one.
pub fn archived_file_map(cur_dir: &Path) -> HashMap<u32, PathBuf> {
    let mut map = HashMap::new();
    let Ok(entries) = fs::read_dir(cur_dir) else { return map };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(uid) = vault_filename_uid(&name) else { continue };
        if carries_archived(&name) {
            map.entry(uid).or_insert_with(|| entry.path());
        }
    }
    map
}

/// `verify_copies` against a listing taken earlier. A uid the listing lacks
/// is missing: a copy written since is only unproven, and the caller keeps
/// the server's.
pub fn verify_listed(
    cur_dir: &Path,
    listing: &HashMap<u32, PathBuf>,
    uids: &[u32],
    expected_ids: Option<&HashMap<u32, String>>,
) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let mut verified: Vec<u32> = Vec::new();
    let mut missing: Vec<u32> = Vec::new();
    let mut mismatched: Vec<u32> = Vec::new();

    for uid in uids {
        // A listed path renamed since resolves by uid again; whatever it
        // resolves to must still be an archived copy.
        let Some(path) = listing
            .get(uid)
            .and_then(|listed| find_listed_by_uid(cur_dir, *uid, listed))
            .filter(|p| p.file_name().is_some_and(|n| carries_archived(&n.to_string_lossy())))
        else {
            missing.push(*uid);
            continue;
        };
        let expected = expected_ids
            .and_then(|m| m.get(uid))
            .map(|id| normalize_message_id(id))
            .filter(|id| !id.is_empty());
        // Only parse the header when there is something to compare it
        // against: a caller with no expected ids (verify-by-presence) never
        // needs the message read at all.
        // read_message_id already returns the id normalized the same way.
        match expected {
            Some(want) => match read_message_id(&path) {
                Some(got) if got != want => mismatched.push(*uid),
                _ => verified.push(*uid),
            },
            None => verified.push(*uid),
        }
    }

    (verified, missing, mismatched)
}

/// `verify_listed` for a caller about to delete the server's copy (the Archive
/// & delete job). Where a Message-ID is expected it must be READ from the file
/// and equal: a file whose header carries none, or another one, is
/// `mismatched`; a file that cannot be read at all is `missing` (unproven, try
/// again later). A uid with no expected id verifies on presence only, and the
/// caller decides what that proves. `verify_listed` itself keeps its lenient
/// rule for its other callers.
pub fn verify_listed_strict(
    cur_dir: &Path,
    listing: &HashMap<u32, PathBuf>,
    uids: &[u32],
    expected_ids: &HashMap<u32, String>,
) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let mut verified: Vec<u32> = Vec::new();
    let mut missing: Vec<u32> = Vec::new();
    let mut mismatched: Vec<u32> = Vec::new();

    for uid in uids {
        let Some(path) = listing
            .get(uid)
            .and_then(|listed| find_listed_by_uid(cur_dir, *uid, listed))
            .filter(|p| p.file_name().is_some_and(|n| carries_archived(&n.to_string_lossy())))
        else {
            missing.push(*uid);
            continue;
        };
        let expected = expected_ids.get(uid).map(|id| normalize_message_id(id)).filter(|id| !id.is_empty());
        let Some(want) = expected else {
            verified.push(*uid);
            continue;
        };
        let Some(text) = read_header_text(&path) else {
            missing.push(*uid);
            continue;
        };
        match header_value(&text, "message-id:").and_then(|v| message_id_of(&v)) {
            Some(got) if got == want => verified.push(*uid),
            _ => mismatched.push(*uid),
        }
    }

    (verified, missing, mismatched)
}

/// The header section of an RFC 5322 message — everything before the first
/// blank line, or the whole slice when there isn't one.
pub(crate) fn header_section(bytes: &[u8]) -> &[u8] {
    let end = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 2)
        .or_else(|| bytes.windows(2).position(|w| w == b"\n\n").map(|i| i + 1))
        .unwrap_or(bytes.len());
    &bytes[..end]
}

/// Call counter for `read_message_id`, test-only: lets `verify_copies` prove
/// it skips the header parse entirely when there is nothing to compare it
/// against, rather than asserting on behavior that would look the same
/// either way. Thread-local, not a shared global: cargo runs `#[test]`
/// functions on separate threads in parallel, and none of the tests here
/// spawn further threads, so each test's own count stays isolated from every
/// other test's calls.
#[cfg(test)]
thread_local! {
    pub(crate) static READ_MESSAGE_ID_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Read just the Message-ID of an `.eml`, without parsing the message.
///
/// Reads at most 128 KiB: this runs once per vault file during a repair, and a
/// full `vault_eml::parse_eml_bytes` (addresses, snippet extraction, MIME
/// walk) over a 14k-message mailbox is minutes of work to answer one
/// question.
pub fn read_message_id(path: &Path) -> Option<String> {
    #[cfg(test)]
    READ_MESSAGE_ID_CALLS.with(|c| c.set(c.get() + 1));
    message_id_of(&header_value(&read_header_text(path)?, "message-id:")?)
}

/// `read_message_id` of a message already in memory (a server fetch).
pub fn message_id_in(raw: &[u8]) -> Option<String> {
    message_id_of(&header_value(&String::from_utf8_lossy(header_section(raw)), "message-id:")?)
}

/// `message_id_in`, bracketed: the one form a migration or a folder move
/// compares Message-IDs in, whichever side listed them.
pub fn message_id_key(raw: &[u8]) -> Option<String> {
    message_id_in(raw).map(|id| format!("<{id}>"))
}

/// A Message-ID header value as a server hands it out (Graph's
/// `internetMessageId`, a JMAP `messageId`, a fetched header line), in
/// `message_id_key`'s form.
pub fn message_id_value_key(value: &str) -> Option<String> {
    message_id_of(value).map(|id| format!("<{id}>"))
}

/// A header date as epoch seconds: RFC 2822 (`Date:`), else RFC 3339 (an
/// IMAP INTERNALDATE as the app stores it). `None` when neither reads.
/// mailparse's `dateparse` answers `Ok(0)` for any text it never finds a year
/// in ("", "sometime"), so 0 counts as unknown: a real 1970-01-01 date reads
/// as unknown too, which is harmless and never mistaken for "ancient".
pub fn header_date_secs(d: &str) -> Option<i64> {
    mailparse::dateparse(d)
        .ok()
        .filter(|&t| t != 0)
        .or_else(|| chrono::DateTime::parse_from_rfc3339(d.trim()).ok().map(|t| t.timestamp()))
}

/// `read_message_id` plus the `Date:` header as epoch milliseconds, from one
/// bounded read. What the eviction worker needs of a cache copy: the id that
/// ties it to the server's message, and the age a window judges. Either is
/// `None` when the header is missing or unreadable (the file is unreadable:
/// both).
pub fn read_message_id_and_date(path: &Path) -> (Option<String>, Option<i64>) {
    let Some(text) = read_header_text(path) else { return (None, None) };
    let id = header_value(&text, "message-id:").and_then(|v| message_id_of(&v));
    let date = header_value(&text, "date:")
        .and_then(|v| header_date_secs(&v))
        .and_then(|secs| secs.checked_mul(1000));
    (id, date)
}

/// The header section of the file's first 128 KiB, lossily decoded.
pub(crate) fn read_header_text(path: &Path) -> Option<String> {
    let mut buf = Vec::new();
    fs::File::open(path).ok()?.take(128 * 1024).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(header_section(&buf)).into_owned())
}

/// The first header named `key` (lowercase, with its colon), folded
/// continuation lines joined. `None` when the header is absent.
fn header_value(text: &str, key: &str) -> Option<String> {
    let mut value: Option<String> = None;
    for line in text.split('\n') {
        let line = line.trim_end_matches('\r');
        if value.is_some() {
            // Folded continuation — a header line that starts with WSP.
            if line.starts_with(' ') || line.starts_with('\t') {
                value.as_mut().unwrap().push_str(line.trim());
                continue;
            }
            break;
        }
        // `get`, not a slice: a header line can start mid-way through a
        // multi-byte character once the bytes go through `from_utf8_lossy`, and
        // slicing off a non-boundary panics.
        if matches!(line.get(..key.len()), Some(head) if head.eq_ignore_ascii_case(key)) {
            value = Some(line[key.len()..].trim().to_string());
        }
    }
    value
}

/// A Message-ID header value, bracket-stripped and normalized; `None` when
/// that leaves nothing.
fn message_id_of(v: &str) -> Option<String> {
    let inner = match (v.find('<'), v.rfind('>')) {
        (Some(a), Some(b)) if b > a => &v[a + 1..b],
        _ => v.trim(),
    };
    let id = normalize_message_id(inner);
    if id.is_empty() { None } else { Some(id) }
}

/// The generation the files in this mailbox's `cur/` are keyed under, if it was
/// ever recorded. `None` means a vault written before this stamp existed — the
/// caller must verify rather than assume, since that is exactly the vault a
/// reissue may already have silently invalidated.
pub fn read_generation(mailbox_dir: &Path) -> Option<u32> {
    fs::read_to_string(mailbox_dir.join(GENERATION_FILE))
        .ok()?
        .trim()
        .parse()
        .ok()
}

pub fn write_generation(mailbox_dir: &Path, uid_validity: u32) -> Result<(), String> {
    fs::create_dir_all(mailbox_dir).map_err(|e| format!("Failed to create mailbox dir: {}", e))?;
    fs::write(mailbox_dir.join(GENERATION_FILE), uid_validity.to_string())
        .map_err(|e| format!("Failed to write {}: {}", GENERATION_FILE, e))
}

/// Swap the uid on a Maildir filename, leaving the rest — flags, timestamp,
/// `.eml` — exactly as it was. Both shipped filename formats (`{uid}:2,{flags}`
/// and `{uid}:{flags}:{ts}`) put the uid first and an info separator right
/// after it (`:`, or `;` on Windows).
pub(crate) fn with_uid(name: &str, new_uid: u32) -> String {
    match name.find(is_info_sep) {
        Some(i) => format!("{}{}", new_uid, &name[i..]),
        None => new_uid.to_string(),
    }
}

/// Re-file vault copies under the uids a move gave their messages. An undone
/// delete comes back out of Trash with a NEW uid (UID MOVE assigns one) while
/// its vault copy is still filed under the retired one, where it renders next
/// to the message it is a copy of. `pairs` are `(old, new)`; returns the ones
/// renamed. Never overwrites: a pair whose new uid already has a file, or
/// whose old uid has none, is skipped, because `rename` would silently replace
/// another message's copy.
pub fn rebind_uids(cur_dir: &Path, pairs: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut files = uid_file_map(cur_dir);
    let mut rebound = Vec::new();
    for &(old, new) in pairs {
        if old == new || files.contains_key(&new) {
            continue;
        }
        let Some(path) = files.remove(&old) else { continue };
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let target = cur_dir.join(with_uid(&name, new));
        match fs::rename(&path, &target) {
            Ok(()) => {
                files.insert(new, target);
                rebound.push((old, new));
            }
            Err(e) => {
                warn!("rebind_uids: {:?} -> {:?} failed: {}", path, target, e);
                files.insert(old, path);
            }
        }
    }
    rebound
}

/// Undo `free_orphan_path`'s dedupe suffix, so a recovered file goes back with
/// the `.eml` extension the OS and the zip export need.
fn strip_orphan_suffix(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((head, tail)) if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) => head.to_string(),
        _ => name.to_string(),
    }
}

/// A free name in `orphaned/` — repeated repairs can orphan the same uid twice.
pub(crate) fn free_orphan_path(orphan_dir: &Path, name: &str) -> PathBuf {
    let direct = orphan_dir.join(name);
    if !direct.exists() {
        return direct;
    }
    for n in 1..1000 {
        let candidate = orphan_dir.join(format!("{}.{}", name, n));
        if !candidate.exists() {
            return candidate;
        }
    }
    orphan_dir.join(format!("{}.dup", name))
}

/// Keep `raw` beside a mailbox, never in its `cur/`: written atomically into
/// its `orphaned/` under `name`, or a free variant of it. For a copy that
/// cannot take its uid because the vault already holds another message there;
/// the generation repair reads `orphaned/` back when a later uid fits it.
pub fn set_aside_copy(mailbox_dir: &Path, name: &str, raw: &[u8]) -> Result<PathBuf, String> {
    let dir = mailbox_dir.join(ORPHAN_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {dir:?}: {e}"))?;
    let path = free_orphan_path(&dir, name);
    crate::fsx::write_atomic(&path, raw).map_err(|e| format!("Failed to write {path:?}: {e}"))?;
    Ok(path)
}

/// Whether two vault files hold one message, by the rule imports go by: for
/// files whose Message-IDs (or lack of one) the caller compared.
fn same_message(a: &Path, b: &Path) -> bool {
    use crate::import_rehome::{body_of, read_head};
    let body = |path: &Path| fs::read(path).ok().map(|raw| body_of(&raw));
    read_head(a).zip(read_head(b)).is_some_and(|(a, b)| a.id == b.id && a.subject == b.subject)
        && body(a).is_some_and(|content| body(b) == Some(content))
}

/// Re-key a mailbox's vault files onto the current UID generation.
///
/// `id_to_uid` maps normalized Message-ID → the uid the *current* generation
/// gives it. It must cover the whole mailbox: a hit is proof a file belongs at
/// that uid, but a miss is only proof of absence if the map was complete to
/// begin with. The caller owns that check — pass a partial map and every
/// unlisted message reads as gone from the server.
///
/// `protected` holds uids the server never issued: messages composed here that
/// live only in the vault. A UID reissue says nothing about them, so they keep
/// their uid and are never moved aside for missing from a server they were
/// never on.
///
/// What happens to a file the map cannot place depends on what the stamp says:
///
/// - stamp present and different - a reissue. Its uid means nothing now. Saved
///   mail (`A`) stays in the folder as local mail, under a number of the import
///   range: kept under its old one, it would answer for whatever the server
///   gives that number to next. A plain cached copy, or a second copy of a
///   message that is placed, goes to `orphaned/`.
/// - stamp absent - a mailbox nobody has stamped yet, adopted as it stands. The
///   file keeps its uid, unless the current generation has given that uid to
///   another message (or it is `protected`), which is the one case where
///   keeping it would answer "uid N is archived" about the wrong mail: then as
///   above.
///
/// No-ops when the recorded generation already matches, so this is cheap to
/// call on every mailbox load. Works on Maildir files only: a mailbox that may
/// hold JMAP records goes through `message_store::repair_generation`, the
/// only way in from outside the crate.
pub(crate) fn repair_generation(
    mailbox_dir: &Path,
    current_uid_validity: u32,
    id_to_uid: &HashMap<String, u32>,
    protected: &HashSet<u32>,
) -> GenerationRepair {
    let mut report = GenerationRepair { generation: current_uid_validity, ..Default::default() };

    let recorded = read_generation(mailbox_dir);
    if recorded == Some(current_uid_validity) {
        return report;
    }
    // No stamp is not a reissue. The mailbox is adopted: unmatched files keep
    // their place unless their uid collides with one the server is using.
    let adopting = recorded.is_none();
    report.ran = true;

    let cur = mailbox_dir.join("cur");
    if !cur.exists() {
        if let Err(e) = write_generation(mailbox_dir, current_uid_validity) {
            warn!("repair_generation: {}", e);
            report.errors += 1;
        }
        return report;
    }

    // ── Plan ──
    // A uid is claimed by the first file that resolves to it. Two vault files
    // can carry the same Message-ID (a duplicate archive); only one of them can
    // hold the uid, and the loser is orphaned rather than silently overwriting.
    // Locally-created uids are reserved before anything else can claim them:
    // their files stay where they are, so a rebind must not be handed the same
    // number.
    let mut claimed: HashSet<u32> = protected.clone();
    let mut plan: Vec<(PathBuf, String, u32, Option<u32>)> = Vec::new();
    // The files of each new uid's Message-ID, for telling a second copy.
    let mut placed: HashMap<u32, Vec<PathBuf>> = HashMap::new();
    let mut keep_local: Vec<(PathBuf, String, u32, Option<u32>)> = Vec::new();
    // Every uid the current generation hands out. When adopting, this is what
    // separates "the server gave this number to a different message" (a real
    // collision, set the file aside) from "nobody is using this number" (mail
    // the server no longer has, which is what the vault is for).
    let server_uids: HashSet<u32> = id_to_uid.values().copied().collect();

    let entries = match fs::read_dir(&cur) {
        Ok(e) => e,
        Err(e) => {
            warn!("repair_generation: read {:?} failed: {}", cur, e);
            report.errors += 1;
            return report;
        }
    };
    // Saved copies first: of two with one Message-ID the saved one is placed.
    let mut entries: Vec<fs::DirEntry> = entries.flatten().collect();
    entries.sort_by_cached_key(|e| !carries_archived(&e.file_name().to_string_lossy()));
    let mut imports: Vec<PathBuf> = Vec::new();
    for entry in entries {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // Item 9 (final fix wave): `vault_filename_uid` is the one uid parse
        // every other reader uses — it rejects a non-canonical name
        // (`07:`/`+7:`) that `split(':').next().parse()` would happily bind
        // to a real uid, letting a repair rebind or orphan a file no other
        // reader would ever recognise as that message.
        let old_uid: u32 = match vault_filename_uid(&name) {
            Some(u) => u,
            None => continue,
        };
        // An import is local mail, never the server's: a new UIDVALIDITY says
        // nothing about it.
        if protected.contains(&old_uid) || old_uid >= IMPORT_UID_BASE {
            if old_uid >= IMPORT_UID_BASE && carries_archived(&name) {
                imports.push(entry.path());
            }
            report.kept += 1;
            continue;
        }
        let wanted = read_message_id(&entry.path()).and_then(|id| id_to_uid.get(&id).copied());
        let new_uid = wanted.filter(|u| claimed.insert(*u));
        if let Some(uid) = new_uid {
            placed.entry(uid).or_default().push(entry.path());
        }
        // Adopting a never-stamped mailbox: nothing binds this file, and no
        // one else wants its number, so it stays. `claimed.insert` both asks
        // whether the uid is free (protected uids and rebind targets are
        // already in there) and reserves it against a later rebind.
        if new_uid.is_none() && adopting && !server_uids.contains(&old_uid) && claimed.insert(old_uid) {
            report.kept += 1;
            continue;
        }
        if new_uid.is_none() && carries_archived(&name) {
            keep_local.push((entry.path(), name, old_uid, wanted));
            continue;
        }
        plan.push((entry.path(), name, old_uid, new_uid));
    }

    // ── Plan: saved mail the server's numbering has no place for stays ──
    let mut next_local = match crate::import_rehome::next_free_import_uid(mailbox_dir) {
        Ok(next) => next,
        // The numbers an unreadable ledger took are not known: nothing is
        // renamed, and the next load tries again.
        Err(e) if !keep_local.is_empty() => {
            warn!("repair_generation: {:?}: {}", mailbox_dir, e);
            report.errors += 1;
            return report;
        }
        Err(_) => None,
    };
    // The folder's local copies by header: a second one of the same message
    // (kept at an earlier renumbering, downloaded again since) goes aside.
    // Their headers are read only when there is something to compare.
    let mut local_copies: HashMap<(Option<String>, String, Option<i64>), Vec<PathBuf>> = HashMap::new();
    let key_of = |path: &Path| crate::import_rehome::read_head(path).map(|h| (h.id, h.subject, h.date_secs));
    if !keep_local.is_empty() {
        for path in imports {
            if let Some(key) = key_of(&path) {
                local_copies.entry(key).or_default().push(path);
            }
        }
    }
    for (path, name, old_uid, wanted) in keep_local {
        let same_id = wanted.and_then(|uid| placed.get(&uid));
        let key = key_of(&path);
        let locals = key.as_ref().and_then(|key| local_copies.get(key));
        let twin = same_id.iter().flat_map(|others| others.iter()).chain(locals.into_iter().flatten()).any(|other| same_message(&path, other));
        let local = next_local.filter(|_| !twin);
        if let Some(uid) = local {
            next_local = uid.checked_add(1);
            key.into_iter().for_each(|key| local_copies.entry(key).or_default().push(path.clone()));
        }
        plan.push((path, name, old_uid, local));
    }

    // ── Plan: files an earlier repair set aside get another chance ──
    //
    // "The server does not have this" is only ever as good as the cache that
    // said so. A later generation, read against a fuller cache, can find the
    // message after all — so `orphaned/` is a holding area the repair reads
    // back, not a one-way door. Without this, one repair run against a cache
    // that was complete-looking but stale would set a message aside for good.
    let orphan_dir = mailbox_dir.join(ORPHAN_DIR);
    let mut recover: Vec<(PathBuf, String, u32)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&orphan_dir) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let name = strip_orphan_suffix(&entry.file_name().to_string_lossy());
            // Item 9 (final fix wave): same canonical-uid rule as above.
            if vault_filename_uid(&name).is_none() {
                continue;
            }
            if let Some(nu) = read_message_id(&entry.path())
                .and_then(|id| id_to_uid.get(&id).copied())
                .filter(|u| claimed.insert(*u))
            {
                recover.push((entry.path(), name, nu));
            }
        }
    }

    // ── Apply, phase 1: every file leaves its old-generation name ──
    let mut staged: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (path, name, new_uid) in recover {
        let final_name = with_uid(&name, new_uid);
        let tmp = cur.join(format!("{}{}", final_name, REGEN_SUFFIX));
        match fs::rename(&path, &tmp) {
            Ok(()) => {
                staged.push((tmp, cur.join(final_name)));
                report.recovered.push(new_uid);
            }
            Err(e) => {
                warn!("repair_generation: recover {:?} failed: {}", path, e);
                report.errors += 1;
            }
        }
    }
    for (path, name, old_uid, new_uid) in plan {
        match new_uid {
            Some(nu) => {
                let final_name = with_uid(&name, nu);
                let tmp = cur.join(format!("{}{}", final_name, REGEN_SUFFIX));
                match fs::rename(&path, &tmp) {
                    Ok(()) => {
                        staged.push((tmp, cur.join(final_name)));
                        if nu == old_uid {
                            report.kept += 1;
                        } else {
                            report.rebound.push((old_uid, nu));
                        }
                    }
                    Err(e) => {
                        warn!("repair_generation: rebind {:?} failed: {}", path, e);
                        report.errors += 1;
                    }
                }
            }
            None => {
                if let Err(e) = fs::create_dir_all(&orphan_dir) {
                    warn!("repair_generation: mkdir {:?} failed: {}", orphan_dir, e);
                    report.errors += 1;
                    continue;
                }
                let dst = free_orphan_path(&orphan_dir, &name);
                match fs::rename(&path, &dst) {
                    Ok(()) => report.orphaned.push(old_uid),
                    Err(e) => {
                        warn!("repair_generation: orphan {:?} failed: {}", path, e);
                        report.errors += 1;
                    }
                }
            }
        }
    }

    // ── Apply, phase 2: `cur/` holds no old-generation names, so the final
    // names are free ──
    for (tmp, final_path) in staged {
        if let Err(e) = fs::rename(&tmp, &final_path) {
            warn!("repair_generation: unstage {:?} failed: {}", tmp, e);
            report.errors += 1;
        }
    }

    if let Err(e) = write_generation(mailbox_dir, current_uid_validity) {
        warn!("repair_generation: {}", e);
        report.errors += 1;
    }
    // Written against the old numbers: the next pass has to look at the whole
    // folder, where the server may list the local mail again.
    let _ = fs::remove_file(mailbox_dir.join(crate::import_rehome::DONE_FILE));

    info!(
        "repair_generation: {:?} → UIDVALIDITY {} — {} rebound, {} recovered, {} kept, {} orphaned, {} errors",
        mailbox_dir, current_uid_validity, report.rebound.len(), report.recovered.len(),
        report.kept, report.orphaned.len(), report.errors,
    );
    report
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanStats {
    pub count: u64,
    pub bytes: u64,
}

/// Count what a mailbox's repair moved out of the uid namespace.
pub fn orphan_stats(mailbox_dir: &Path) -> OrphanStats {
    let mut stats = OrphanStats::default();
    if let Ok(entries) = fs::read_dir(mailbox_dir.join(ORPHAN_DIR)) {
        for entry in entries.flatten() {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                stats.count += 1;
                stats.bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    stats
}

/// Delete a mailbox's orphan folder. Only ever called for a user who asked —
/// these are messages the current server does not have, so this is the one
/// place in the vault where deleting can lose the last copy.
pub fn purge_orphans(mailbox_dir: &Path) -> Result<u64, String> {
    let dir = mailbox_dir.join(ORPHAN_DIR);
    if !dir.exists() {
        return Ok(0);
    }
    let removed = orphan_stats(mailbox_dir).count;
    // Their decrypted OpenPGP copies go with them (plaintext must not outlive
    // the message). A live message reusing the uid just decrypts again.
    for uid in fs::read_dir(&dir).into_iter().flatten().flatten().filter_map(|e| vault_filename_uid(&e.file_name().to_string_lossy())) {
        let _ = fs::remove_file(mailbox_dir.join(DECRYPTED_DIR).join(format!("{uid}.eml")));
    }
    fs::remove_dir_all(&dir).map_err(|e| format!("Failed to remove {:?}: {}", dir, e))?;
    info!("purge_orphans: removed {} files from {:?}", removed, dir);
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rule of the reconcile join and the body tracker backfill, which
    /// each carried a copy: bare ids compare case-sensitively, and a side with
    /// no id (absent or blank) proves nothing, so it is let through.
    #[test]
    fn same_message_ids_lets_a_missing_id_through_and_compares_the_bare_ids() {
        assert!(same_message_ids(Some("<a@x>"), Some("a@x")), "brackets are not part of the id");
        assert!(same_message_ids(Some(" <a@x> "), Some("<a@x>")), "space is not part of the id");
        assert!(same_message_ids(Some("<<a@x>>"), Some("a@x")), "a run of brackets is stripped");
        assert!(!same_message_ids(Some("<a@x>"), Some("<b@x>")), "two ids that differ are two messages");
        assert!(!same_message_ids(Some("<A@x>"), Some("<a@x>")), "the compare is case-sensitive");
        assert!(same_message_ids(None, Some("<a@x>")), "no id on our side");
        assert!(same_message_ids(Some("<a@x>"), None), "no id on the other side");
        assert!(same_message_ids(None, None));
        assert!(same_message_ids(Some("<>"), Some("<b@x>")), "an empty id is no id");
        assert!(same_message_ids(Some("  "), Some("<b@x>")), "a blank id is no id");
        assert!(same_message_ids(Some("<a@x>"), Some("")));
    }

    #[test]
    fn normalize_message_id_unfolds_and_brackets() {
        let head = b"Subject: s\r\nMessage-ID:\r\n <abc@x.test>\r\nDate: d\r\n\r\nMessage-ID: <body@x>\r\n";
        assert_eq!(message_id_key(head).as_deref(), Some("<abc@x.test>"), "folded value joined");
        assert_eq!(message_id_key(b"message-id:  < spaced@x >\r\n\r\n").as_deref(), Some("<spaced@x>"));
        assert_eq!(message_id_key(b"Subject: none\r\n\r\n"), None);
        assert_eq!(message_id_value_key("bare@x").as_deref(), Some("<bare@x>"));
        assert_eq!(message_id_value_key(" <b@x> ").as_deref(), Some("<b@x>"));
        assert_eq!(message_id_value_key("<a@x> (comment)").as_deref(), Some("<a@x>"));
        assert_eq!(message_id_value_key("<>"), None);
        assert_eq!(message_id_value_key("  "), None);
    }

    #[test]
    fn mirror_builder_preserves_safe_layouts() {
        let root = Path::new("mirror-root");
        for mailbox in ["INBOX", "Work/Clients", "Darbas/客户", "a..b", ".Archive", "Reports (2025)", "a\\b"] {
            assert!(mirror_safe(mailbox));
            assert_eq!(mirror_cur(root, "me+tag@exämple.test", mailbox).unwrap(), root.join("me+tag@exämple.test").join(mailbox).join("cur"));
        }
    }

    #[test]
    fn mirror_safe_keeps_folder_operation_compatibility() {
        for name in ["INBOX", "Projects/Alpha", "Kunden &ANw-", "a..b", "...", "R&D", "Work: 2024", "a\\b"] {
            assert!(mirror_safe(name));
        }
    }

    #[test]
    fn mirror_builder_rejects_unsafe_names_on_every_platform() {
        let root = Path::new("mirror-root");
        for name in [
            "", ".", "..", "../outside", "..\\outside", "x/../outside", "/outside", "\\outside",
            "C:\\outside", "C:outside", "x/C:outside", "x/C:/outside", "x\\C:outside", "//host/share", "\\\\host\\share",
            "a//b", "a/", "a/./b", "x\\..\\outside", "nul\0byte",
        ] {
            assert_eq!(mirror_cur(root, "me@x.test", name), Err("errors.backupUnsafePath".to_string()));
            assert_eq!(mirror_cur(root, name, "INBOX"), Err("errors.backupUnsafePath".to_string()));
        }
        for email in ["a/b", "a\\b", "Work/Clients"] {
            assert!(mirror_cur(root, email, "INBOX").is_err(), "email is exactly one component");
        }
    }

    #[test]
    fn mirror_builder_respects_platform_alias_rules_without_normalizing() {
        let root = Path::new("mirror-root");
        for name in [
            "...", "Work: 2024", "name.", "name ", ".. ", "x/.. /outside", "x/CON", "con.txt", "CON .txt",
            "AUX", "prn.eml", "NUL", "COM1", "lpt9.txt", "COM¹", "LPT².eml", "CONIN$", "CONOUT$",
            "stream:name", "x/one:stream", "ab?b", "ab*b", "ab|b", "ab<b", "ab>b", "ab\"b", "ab\nb",
        ] {
            let result = mirror_cur(root, "me@x.test", name);
            if cfg!(windows) {
                assert_eq!(result, Err("errors.backupUnsafePath".to_string()), "{name:?}");
            } else {
                assert_eq!(result.unwrap(), root.join("me@x.test").join(name).join("cur"));
            }
        }
    }

    /// `dateparse` answers `Ok(0)` for text with no year: that is unknown, not 1970.
    #[test]
    fn an_unreadable_header_date_is_unknown_not_1970() {
        assert_eq!(header_date_secs(""), None);
        assert_eq!(header_date_secs("sometime"), None);
        assert_eq!(header_date_secs("Sat, 12 Sep 2026 10:00:00 +0000"), Some(1_789_207_200));
        assert_eq!(header_date_secs("2026-09-12T10:00:00+00:00"), Some(1_789_207_200));
    }

    /// A copy set aside lands in `orphaned/` under a name of its own, never in
    /// `cur/` and never over an earlier one.
    #[test]
    fn a_copy_set_aside_never_touches_cur_or_an_earlier_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let mailbox = tmp.path().join("INBOX");
        fs::create_dir_all(mailbox.join("cur")).unwrap();
        let (own, aside) = (format!("5{INFO_PREFIX}S.eml"), format!("5{INFO_PREFIX}AS.eml"));
        fs::write(mailbox.join("cur").join(&own), "the vault's own").unwrap();
        let first = set_aside_copy(&mailbox, &aside, b"first").unwrap();
        let second = set_aside_copy(&mailbox, &aside, b"second").unwrap();
        assert_eq!(first, mailbox.join(ORPHAN_DIR).join(&aside));
        assert_ne!(first, second);
        assert_eq!(fs::read(&first).unwrap(), b"first");
        assert_eq!(fs::read(&second).unwrap(), b"second");
        assert_eq!(fs::read_to_string(mailbox.join("cur").join(&own)).unwrap(), "the vault's own");
        assert_eq!(fs::read_dir(mailbox.join("cur")).unwrap().count(), 1);
        assert_eq!(orphan_stats(&mailbox).count, 2);
    }

    /// Keep Recent never judges a copy by a Date it cannot read.
    #[test]
    fn a_cache_copy_with_a_garbage_date_has_no_age() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("1:2,S.eml");
        fs::write(&path, "Message-ID: <a@x.test>\r\nDate: sometime\r\n\r\nbody\r\n").unwrap();
        let (id, date) = read_message_id_and_date(&path);
        assert!(id.is_some());
        assert_eq!(date, None);
    }

    #[test]
    fn both_info_separators_parse_on_every_platform() {
        for name in ["7:2,S.eml", "7;2,S.eml"] {
            assert_eq!(vault_filename_uid(name), Some(7), "{name}");
            assert!(has_info(name), "{name}");
            assert_eq!(info_flags(name), Some("S.eml"), "{name}");
        }
        // The rules vault_filename_uid already enforces hold for ';' too.
        assert_eq!(vault_filename_uid("07;2,.eml"), None);
        assert_eq!(vault_filename_uid("+7;2,.eml"), None);
        assert_eq!(vault_filename_uid("7a;2,.eml"), None);
        assert_eq!(vault_filename_uid(";2,.eml"), None);
        // A name with no info part is not a vault row under either spelling.
        assert!(!has_info("7.eml"));
        assert_eq!(info_flags("7.eml"), None);
    }

    #[test]
    fn info_sep_is_the_platform_separator() {
        assert_eq!(INFO_SEP, if cfg!(windows) { ';' } else { ':' });
        assert_eq!(INFO_PREFIX, if cfg!(windows) { ";2," } else { ":2," });
        assert!(is_info_sep(':') && is_info_sep(';') && !is_info_sep('.'));
    }

    #[test]
    fn rebind_uids_refiles_a_copy_under_its_new_uid_and_keeps_its_flags() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        fs::write(cur.join(format!("7{INFO_PREFIX}S.eml")), b"seven").unwrap();

        assert_eq!(rebind_uids(cur, &[(7, 12)]), vec![(7, 12)]);

        assert!(!cur.join(format!("7{INFO_PREFIX}S.eml")).exists());
        assert_eq!(fs::read(cur.join(format!("12{INFO_PREFIX}S.eml"))).unwrap(), b"seven");
    }

    #[test]
    fn rebind_uids_never_overwrites_and_skips_a_uid_with_no_file() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        fs::write(cur.join(format!("7{INFO_PREFIX}.eml")), b"seven").unwrap();
        fs::write(cur.join(format!("12{INFO_PREFIX}S.eml")), b"twelve").unwrap();

        // 12 is taken by another message; 8 has no copy at all.
        assert_eq!(rebind_uids(cur, &[(7, 12), (8, 13)]), vec![]);

        assert_eq!(fs::read(cur.join(format!("7{INFO_PREFIX}.eml"))).unwrap(), b"seven");
        assert_eq!(fs::read(cur.join(format!("12{INFO_PREFIX}S.eml"))).unwrap(), b"twelve");
        assert!(!cur.join(format!("13{INFO_PREFIX}.eml")).exists());
    }

    #[test]
    fn with_uid_swaps_the_uid_under_both_separators() {
        assert_eq!(with_uid("7:2,S.eml", 9), "9:2,S.eml");
        assert_eq!(with_uid("7;2,S.eml", 9), "9;2,S.eml");
        assert_eq!(with_uid("7:S:1700000000.eml", 9), "9:S:1700000000.eml");
        assert_eq!(with_uid("7", 9), "9");
    }

    #[test]
    fn find_by_uid_matches_either_separator_and_rejects_prefixes_and_legacy_names() {
        // ':' can never exist as a real file on Windows — NTFS reads it as
        // an alternate-data-stream separator, not a filename character, so
        // `fs::write` below would silently write to a hidden stream instead
        // of creating the file this test means to look for. The parsing
        // claim this loop proves for ':' on unix is already covered
        // platform-independently by `both_info_separators_parse_on_every_platform`
        // above, which asserts on string literals and never touches disk.
        let seps: &[char] = if cfg!(windows) { &[';'] } else { &[':', ';'] };
        for &sep in seps {
            let tmp = tempfile::tempdir().unwrap();
            let cur = tmp.path();
            // A longer uid that has `101` as a textual prefix must not match.
            fs::write(cur.join(format!("1010{sep}2,S.eml")), b"x").unwrap();
            // Legacy names (no info separator at all) must not match either.
            fs::write(cur.join("12.eml"), b"x").unwrap();
            fs::write(cur.join("13_S.eml"), b"x").unwrap();
            assert_eq!(find_by_uid(cur, 101), None, "sep={sep}");
            assert_eq!(find_by_uid(cur, 12), None, "sep={sep}");
            assert_eq!(find_by_uid(cur, 13), None, "sep={sep}");

            // The real file under this separator is still found.
            let real = cur.join(format!("101{sep}2,S.eml"));
            fs::write(&real, b"x").unwrap();
            assert_eq!(find_by_uid(cur, 101), Some(real), "sep={sep}");
        }
    }

    #[test]
    fn test_migrate_add_eml_extension_renames_and_is_idempotent() {
        let dir = std::env::temp_dir().join("mailvault-test-migrate-eml");
        let _ = fs::remove_dir_all(&dir);

        let cur = dir.join("Maildir").join("acc1").join("INBOX").join("cur");
        fs::create_dir_all(&cur).unwrap();
        // Pre-migration files (no `.eml`) in both filename formats we ship.
        fs::write(cur.join(format!("101{INFO_PREFIX}S")), b"A").unwrap();
        // An arbitrary, non-`2,FLAGS`-shaped legacy suffix — `rename_dir_add_eml`
        // only requires an info separator before an all-digit prefix
        // (`is_info_sep`, either spelling), it never re-parses what follows.
        // Spelled with `;` and `_` rather than raw `:` twice so the fixture
        // itself is a real file on every platform (Windows rejects a second
        // literal `:` in a filename outright, ERROR_INVALID_NAME, rather
        // than silently misplacing it the way one `:` becomes an
        // alternate-data-stream name).
        fs::write(cur.join("102;seen_1700000000"), b"B").unwrap();
        // Already-migrated sibling — must be left alone.
        fs::write(cur.join(format!("103{INFO_PREFIX}S.eml")), b"C").unwrap();
        // Non-message file — must be left alone.
        fs::write(cur.join("local-index.json"), b"{}").unwrap();

        let s1 = migrate_add_eml_extension(&dir);
        assert_eq!(s1.renamed, 2);
        assert_eq!(s1.already_ok, 1);
        assert_eq!(s1.skipped_non_message, 1);
        assert_eq!(s1.errors, 0);
        assert!(cur.join(format!("101{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join("102;seen_1700000000.eml").exists());
        assert!(cur.join(format!("103{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join("local-index.json").exists());

        // Second run — version marker must short-circuit it.
        let s2 = migrate_add_eml_extension(&dir);
        assert_eq!(s2.renamed, 0);
        assert_eq!(s2.already_ok, 0);

        // Readers still resolve by UID prefix after migration.
        assert!(find_by_uid(&cur, 101).is_some());
        assert!(find_by_uid(&cur, 102).is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    /// v2.5.0 shipped the rename but not the writer, so every file stored
    /// between then and the fix landed without the extension in a vault the
    /// version marker already called migrated. The bump has to sweep them.
    #[test]
    fn test_migrate_sweeps_files_written_after_an_earlier_version_marker() {
        let dir = std::env::temp_dir().join("mailvault-test-migrate-eml-v2");
        let _ = fs::remove_dir_all(&dir);

        let cur = dir.join("Maildir").join("acc1").join("INBOX").join("cur");
        fs::create_dir_all(&cur).unwrap();
        fs::write(dir.join("Maildir").join(MAILDIR_VERSION_FILE), b"2").unwrap();
        fs::write(cur.join(format!("201{INFO_PREFIX}S")), b"A").unwrap();

        let s = migrate_add_eml_extension(&dir);

        assert_eq!(s.renamed, 1);
        assert!(cur.join(format!("201{INFO_PREFIX}S.eml")).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    // ── Vault generation (UIDVALIDITY) ──────────────────────────────────────

    fn eml(message_id: &str, body: &str) -> Vec<u8> {
        format!(
            "From: a@b.test\r\nTo: c@d.test\r\nSubject: s\r\nMessage-ID: <{}>\r\nDate: Mon, 1 Apr 2026 10:00:00 +0000\r\n\r\n{}",
            message_id, body
        ).into_bytes()
    }

    #[test]
    fn test_read_message_id() {
        let dir = std::env::temp_dir().join("mailvault-test-read-msgid");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        fs::write(dir.join("plain.eml"), eml("m1@host.test", "body")).unwrap();
        assert_eq!(read_message_id(&dir.join("plain.eml")), Some("m1@host.test".into()));

        // Folded across two lines, and the header name in a casing no server uses.
        fs::write(
            dir.join("folded.eml"),
            b"Subject: s\r\nMESSAGE-id:\r\n <folded@host.test>\r\n\r\nbody".to_vec(),
        ).unwrap();
        assert_eq!(read_message_id(&dir.join("folded.eml")), Some("folded@host.test".into()));

        // LF-only line endings — plenty of .eml files on disk have them.
        fs::write(dir.join("lf.eml"), b"Message-ID: <lf@host.test>\n\nbody".to_vec()).unwrap();
        assert_eq!(read_message_id(&dir.join("lf.eml")), Some("lf@host.test".into()));

        // A Message-ID-less message is the case the read-time guard cannot
        // catch, so it must come back None and be treated as unbindable.
        fs::write(dir.join("none.eml"), b"Subject: s\r\n\r\nbody".to_vec()).unwrap();
        assert_eq!(read_message_id(&dir.join("none.eml")), None);

        // A header line whose first bytes are multi-byte UTF-8. Slicing the
        // prefix off this panics; `get` returns None and moves on.
        fs::write(
            dir.join("utf8.eml"),
            "Subject: \u{4f60}\u{597d}\u{4e16}\u{754c}\r\nMessage-ID: <utf8@host.test>\r\n\r\nbody".as_bytes().to_vec(),
        ).unwrap();
        assert_eq!(read_message_id(&dir.join("utf8.eml")), Some("utf8@host.test".into()));

        // The body must not be searched — a quoted reply carries the parent's
        // Message-ID and would bind the file to the wrong message.
        fs::write(
            dir.join("bodyid.eml"),
            b"Subject: s\r\n\r\nOn Mon someone wrote:\r\nMessage-ID: <quoted@host.test>\r\n".to_vec(),
        ).unwrap();
        assert_eq!(read_message_id(&dir.join("bodyid.eml")), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_rebinds_orphans_and_stamps() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-gen");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        // uid 1 and uid 5 both need to move, and 1's new uid is 5 — the
        // collision the two-phase rename exists for.
        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), eml("moved@host.test", "one")).unwrap();
        // An arbitrary, non-`2,FLAGS`-shaped suffix (proves the rebind
        // preserves whatever follows the uid+separator verbatim, not just
        // the standard flags shape) — spelled with `;` and `_` rather than
        // raw `:` twice so the fixture is a real file on every platform
        // (Windows rejects a second literal `:` in a filename outright).
        fs::write(cur.join("5;seen_1700000000.eml"), eml("stays@host.test", "five")).unwrap();
        fs::write(cur.join(format!("9{INFO_PREFIX}.eml")), eml("gone@host.test", "nine")).unwrap();
        fs::write(cur.join(format!("12{INFO_PREFIX}.eml")), b"Subject: no id\r\n\r\nbody".to_vec()).unwrap();
        // Not a message — must be left exactly where it is.
        fs::write(cur.join("notes.txt"), b"keep me").unwrap();
        // A real reissue: the vault says which generation it is keyed under and
        // the server now reports another one. Unstamped is a different question
        // (see `..._adopts_an_unstamped_mailbox_...`).
        write_generation(&mailbox, 605297893).unwrap();

        let id_to_uid: HashMap<String, u32> = [
            ("moved@host.test".to_string(), 5u32),
            ("stays@host.test".to_string(), 7u32),
        ].into_iter().collect();

        let r = repair_generation(&mailbox, 605297894, &id_to_uid, &HashSet::new());
        assert!(r.ran);
        assert_eq!(r.errors, 0);
        assert_eq!(r.generation, 605297894);
        assert_eq!(r.rebound.len(), 2);
        assert!(r.rebound.contains(&(1, 5)));
        assert!(r.rebound.contains(&(5, 7)));
        // No Message-ID and no match both mean "cannot prove this is that uid".
        assert_eq!(r.orphaned.len(), 2);
        assert!(r.orphaned.contains(&9));
        assert!(r.orphaned.contains(&12));

        // Flags and timestamp survive the re-key; only the uid changes.
        assert!(cur.join(format!("5{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join("7;seen_1700000000.eml").exists());
        assert!(!cur.join(format!("1{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join("notes.txt").exists());
        // No half-renamed leftovers.
        assert!(fs::read_dir(&cur).unwrap().flatten()
            .all(|e| !e.file_name().to_string_lossy().ends_with(REGEN_SUFFIX)));

        // The re-keyed file is the one that moved, not the one that was already there.
        assert_eq!(read_message_id(&cur.join(format!("5{INFO_PREFIX}S.eml"))), Some("moved@host.test".into()));

        assert_eq!(orphan_stats(&mailbox).count, 2);
        assert_eq!(read_generation(&mailbox), Some(605297894));

        // Second call with the same generation must not touch the mailbox again.
        let r2 = repair_generation(&mailbox, 605297894, &id_to_uid, &HashSet::new());
        assert!(!r2.ran);
        assert!(r2.rebound.is_empty());

        assert_eq!(purge_orphans(&mailbox).unwrap(), 2);
        assert_eq!(orphan_stats(&mailbox).count, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saved_mail_the_renumbered_server_does_not_list_stays_in_the_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let mailbox = tmp.path().join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();
        let put = |uid: u32, flags: &str, id: &str, body: &str| fs::write(cur.join(format!("{uid}{INFO_PREFIX}{flags}.eml")), eml(id, body)).unwrap();
        put(1, "A", "gone@x", "gone");
        put(2, "AS", "here@x", "letter");
        put(3, "S", "cached@x", "cached");
        put(4, "A", "here@x", "letter"); // a second copy of 2
        put(5, "A", "here@x", "another text");
        write_generation(&mailbox, 1).unwrap();
        fs::write(mailbox.join(crate::import_rehome::DONE_FILE), "5").unwrap();
        // The server gives old 1's number to new mail.
        let ids: HashMap<String, u32> = [("here@x".to_string(), 9), ("new@x".to_string(), 1)].into_iter().collect();

        let r = repair_generation(&mailbox, 2, &ids, &HashSet::new());

        let bodies: Vec<String> = fs::read_dir(&cur).unwrap().flatten().map(|e| fs::read_to_string(e.path()).unwrap()).collect();
        for body in ["\r\n\r\ngone", "letter", "another text"] {
            assert_eq!(bodies.iter().filter(|b| b.contains(body)).count(), 1, "{body}");
        }
        assert_eq!((bodies.len(), r.orphaned.len(), r.errors), (3, 2, 0), "{r:?}");
        let local = r.rebound.iter().find(|(old, _)| *old == 1).unwrap().1;
        assert!(local >= IMPORT_UID_BASE && cur.join(format!("{local}{INFO_PREFIX}A.eml")).exists());
        assert!(!mailbox.join(crate::import_rehome::DONE_FILE).exists());
        // The next renumbering leaves it alone.
        assert!(repair_generation(&mailbox, 3, &ids, &HashSet::new()).rebound.iter().all(|(old, _)| *old != local));
    }

    #[test]
    fn test_repair_generation_ignores_non_canonical_uid_names() {
        // Item 9 (final fix wave): `07:`/`+7:` are not canonical vault uids —
        // `vault_filename_uid` rejects them, and `repair_generation` must
        // agree (it used to parse them via `split(':').next().parse()`,
        // which happily bound both to uid 7).
        let dir = std::env::temp_dir().join(format!("mailvault-test-repair-noncanon-{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        fs::write(cur.join(format!("07{INFO_PREFIX}S.eml")), eml("zero-pad@host.test", "a")).unwrap();
        fs::write(cur.join(format!("+7{INFO_PREFIX}S.eml")), eml("plus@host.test", "b")).unwrap();
        write_generation(&mailbox, 1).unwrap();

        let id_to_uid: HashMap<String, u32> = [
            ("zero-pad@host.test".to_string(), 7u32),
            ("plus@host.test".to_string(), 7u32),
        ].into_iter().collect();

        let r = repair_generation(&mailbox, 2, &id_to_uid, &HashSet::new());
        assert!(r.ran);
        assert_eq!(r.errors, 0);
        assert!(r.rebound.is_empty(), "a non-canonical name must never be rebound: {:?}", r.rebound);
        assert!(r.orphaned.is_empty(), "a non-canonical name must never be orphaned either: {:?}", r.orphaned);
        assert!(cur.join(format!("07{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join(format!("+7{INFO_PREFIX}S.eml")).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    /// Of two files with one Message-ID the saved one gets the server's number.
    #[test]
    fn a_renumbered_folder_places_the_saved_copy_before_a_cached_one() {
        for (saved, cached) in [(1, 2), (2, 1)] {
            let dir = tempfile::tempdir().unwrap();
            let mailbox = dir.path().join("INBOX");
            let cur = mailbox.join("cur");
            fs::create_dir_all(&cur).unwrap();
            fs::write(cur.join(format!("{saved}{INFO_PREFIX}AS.eml")), eml("dupe@host.test", "one")).unwrap();
            fs::write(cur.join(format!("{cached}{INFO_PREFIX}S.eml")), eml("dupe@host.test", "one")).unwrap();
            write_generation(&mailbox, 1).unwrap();
            repair_generation(&mailbox, 2, &HashMap::from([("dupe@host.test".to_string(), 4)]), &HashSet::new());
            let names: Vec<_> = fs::read_dir(&cur).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            assert_eq!(names, [format!("4{INFO_PREFIX}AS.eml")]);
        }
    }

    #[test]
    fn test_repair_generation_duplicate_message_id_keeps_one() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-dupe");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        fs::write(cur.join(format!("1{INFO_PREFIX}.eml")), eml("dupe@host.test", "first")).unwrap();
        fs::write(cur.join(format!("2{INFO_PREFIX}.eml")), eml("dupe@host.test", "second")).unwrap();
        // A reissue, not a first open: the collision policy is what is on trial.
        write_generation(&mailbox, 1).unwrap();

        let id_to_uid: HashMap<String, u32> =
            [("dupe@host.test".to_string(), 4u32)].into_iter().collect();

        let r = repair_generation(&mailbox, 2, &id_to_uid, &HashSet::new());
        // One uid, one file. The loser is kept, not overwritten.
        assert_eq!(r.rebound.len(), 1);
        assert_eq!(r.orphaned.len(), 1);
        assert_eq!(r.errors, 0);
        assert!(cur.join(format!("4{INFO_PREFIX}.eml")).exists());
        assert_eq!(orphan_stats(&mailbox).count, 1);

        let _ = fs::remove_dir_all(&dir);
    }



    #[test]
    fn test_repair_generation_recovers_an_orphan_a_later_cache_can_place() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-recover");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        fs::write(cur.join(format!("1{INFO_PREFIX}S.eml")), eml("later@host.test", "one")).unwrap();
        // Stamped under the generation the server has just replaced - the only
        // case that sets a file aside, and so the only way to get an orphan to
        // recover from.
        write_generation(&mailbox, 1).unwrap();

        // Generation 2, read against a cache that did not know this message.
        let r1 = repair_generation(&mailbox, 2, &HashMap::new(), &HashSet::new());
        assert_eq!(r1.orphaned, vec![1]);
        assert_eq!(orphan_stats(&mailbox).count, 1);

        // Generation 3, read against a cache that does. "Not on the server" was
        // only ever as good as the cache that said it, so `orphaned/` has to be
        // a holding area the repair reads back.
        let id_to_uid: HashMap<String, u32> =
            [("later@host.test".to_string(), 11u32)].into_iter().collect();
        let r2 = repair_generation(&mailbox, 3, &id_to_uid, &HashSet::new());
        assert_eq!(r2.recovered, vec![11]);
        assert_eq!(r2.errors, 0);
        assert!(cur.join(format!("11{INFO_PREFIX}S.eml")).exists(), "recovered file keeps its .eml name");
        assert_eq!(orphan_stats(&mailbox).count, 0);
        assert_eq!(read_message_id(&cur.join(format!("11{INFO_PREFIX}S.eml"))), Some("later@host.test".into()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_keeps_an_mbox_import_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let mailbox = dir.path().join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();
        let name = format!("{}{INFO_PREFIX}A.eml", IMPORT_UID_BASE);
        fs::write(cur.join(&name), eml("takeout@gmail.test", "imported")).unwrap();
        write_generation(&mailbox, 7).unwrap();

        // The server knows nothing of the import: no protected set, no uid.
        let r = repair_generation(&mailbox, 8, &HashMap::new(), &HashSet::new());

        assert!(cur.join(&name).exists(), "a new UIDVALIDITY must not set an import aside");
        assert!(r.orphaned.is_empty());
        assert_eq!(r.errors, 0);
    }

    #[test]
    fn test_repair_generation_never_orphans_a_locally_created_message() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-protected");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("Sent");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        // A message composed here and never accepted by a server. It is in no
        // sidecar and never will be, so the Message-ID join can only miss it.
        fs::write(cur.join(format!("900{INFO_PREFIX}S.eml")), eml("composed-here@mailvault", "draft")).unwrap();
        fs::write(cur.join(format!("3{INFO_PREFIX}.eml")), eml("fromserver@host.test", "archived")).unwrap();
        // A reissue: uid 3 losing its place to a protected uid is the point,
        // and only a stamped-then-changed generation moves anything aside.
        write_generation(&mailbox, 7).unwrap();

        let id_to_uid: HashMap<String, u32> =
            [("fromserver@host.test".to_string(), 900u32)].into_iter().collect();
        let protected: HashSet<u32> = [900u32].into_iter().collect();

        let r = repair_generation(&mailbox, 8, &id_to_uid, &protected);

        // The composed message keeps its uid and its place in the mailbox.
        assert!(cur.join(format!("900{INFO_PREFIX}S.eml")).exists());
        assert_eq!(read_message_id(&cur.join(format!("900{INFO_PREFIX}S.eml"))), Some("composed-here@mailvault".into()));
        assert!(!r.orphaned.contains(&900));

        // Its uid was reserved, so the server message that wanted 900 could not
        // take it — and rather than overwrite, that file is set aside intact.
        assert!(r.rebound.is_empty());
        assert_eq!(r.orphaned, vec![3]);
        assert_eq!(r.errors, 0);
        assert_eq!(orphan_stats(&mailbox).count, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_adopts_an_unstamped_mailbox_and_keeps_its_deleted_mail() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-adopt");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        // No `.uidvalidity`: a vault dir `archive_emails` or the scheduled
        // backup wrote, opened for the first time. uid 77 is the vault's whole
        // reason to exist - a message the server no longer has, because a
        // cleanup rule, the user, or another client deleted it.
        fs::write(cur.join(format!("77{INFO_PREFIX}S.eml")), eml("deleted-from-server@host.test", "kept")).unwrap();
        fs::write(cur.join(format!("3{INFO_PREFIX}.eml")), eml("still-there@host.test", "alive")).unwrap();

        let id_to_uid: HashMap<String, u32> =
            [("still-there@host.test".to_string(), 3u32)].into_iter().collect();

        let r = repair_generation(&mailbox, 5, &id_to_uid, &HashSet::new());
        assert!(r.ran);
        assert_eq!(r.errors, 0);
        assert!(r.orphaned.is_empty(), "adopted a mailbox but set mail aside: {:?}", r.orphaned);
        assert_eq!(r.kept, 2);
        assert!(r.rebound.is_empty());

        // Both files still where the app lists, searches and exports them.
        assert!(cur.join(format!("77{INFO_PREFIX}S.eml")).exists());
        assert!(cur.join(format!("3{INFO_PREFIX}.eml")).exists());
        assert!(!mailbox.join(ORPHAN_DIR).exists());
        assert_eq!(orphan_stats(&mailbox).count, 0);
        assert_eq!(read_generation(&mailbox), Some(5));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_adopting_still_orphans_a_uid_the_server_reissued() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-adopt-collide");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        // Unstamped, and uid 4 names one message here and another one on the
        // server. That is a reissue a legacy vault never recorded, and keeping
        // the file would answer "uid 4 is archived" about the wrong message.
        fs::write(cur.join(format!("4{INFO_PREFIX}S.eml")), eml("from-the-old-server@host.test", "old")).unwrap();

        let id_to_uid: HashMap<String, u32> =
            [("someone-else@host.test".to_string(), 4u32)].into_iter().collect();

        let r = repair_generation(&mailbox, 6, &id_to_uid, &HashSet::new());
        assert_eq!(r.orphaned, vec![4]);
        assert_eq!(r.kept, 0);
        assert_eq!(r.errors, 0);
        assert!(!cur.join(format!("4{INFO_PREFIX}S.eml")).exists());
        assert_eq!(orphan_stats(&mailbox).count, 1);
        assert_eq!(read_generation(&mailbox), Some(6));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_stamped_mailbox_still_orphans_what_it_cannot_bind() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-stamped-control");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();

        // The control for the two above: same file, same map, and the one
        // difference is a stamp naming a generation the server has replaced.
        fs::write(cur.join(format!("77{INFO_PREFIX}S.eml")), eml("deleted-from-server@host.test", "gone")).unwrap();
        write_generation(&mailbox, 4).unwrap();

        let r = repair_generation(&mailbox, 5, &HashMap::new(), &HashSet::new());
        assert_eq!(r.orphaned, vec![77]);
        assert_eq!(r.kept, 0);
        assert_eq!(r.errors, 0);
        assert!(!cur.join(format!("77{INFO_PREFIX}S.eml")).exists());
        assert_eq!(orphan_stats(&mailbox).count, 1);
        assert_eq!(read_generation(&mailbox), Some(5));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repair_generation_stamps_an_empty_mailbox_without_scanning() {
        let dir = std::env::temp_dir().join("mailvault-test-repair-empty");
        let _ = fs::remove_dir_all(&dir);
        let mailbox = dir.join("Maildir").join("acc1").join("INBOX");
        fs::create_dir_all(&mailbox).unwrap();

        let r = repair_generation(&mailbox, 42, &HashMap::new(), &HashSet::new());
        assert!(r.ran);
        assert_eq!(r.errors, 0);
        assert_eq!(read_generation(&mailbox), Some(42));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uid_file_map_keys_colon_names_only() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        for name in [format!("7{INFO_PREFIX}S.eml"), format!("12{INFO_PREFIX}.eml"), format!("300{INFO_PREFIX}AF.eml"), "12.eml".to_string(), "13_S.eml".to_string(), format!("not-a-uid{INFO_PREFIX}.eml"), "_meta.json".to_string()] {
            fs::write(cur.join(&name), b"x").unwrap();
        }
        let map = uid_file_map(cur);
        let mut keys: Vec<u32> = map.keys().copied().collect();
        keys.sort();
        assert_eq!(keys, vec![7, 12, 300]);
        assert_eq!(map[&12].file_name().unwrap().to_str().unwrap(), format!("12{INFO_PREFIX}.eml"));
        assert_eq!(map[&300].file_name().unwrap().to_str().unwrap(), format!("300{INFO_PREFIX}AF.eml"));
    }

    #[test]
    fn uid_file_map_agrees_with_find_by_uid() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        for name in [
            format!("1{INFO_PREFIX}S.eml"), format!("10{INFO_PREFIX}.eml"), format!("101{INFO_PREFIX}F.eml"),
            "1010.eml".to_string(), format!("07{INFO_PREFIX}S.eml"), format!("+8{INFO_PREFIX}S.eml"),
            format!("3{INFO_PREFIX}S.eml"), format!("3{INFO_PREFIX}FS.eml"),
        ] {
            fs::write(cur.join(&name), b"x").unwrap();
        }
        let map = uid_file_map(cur);
        for uid in [1u32, 10, 101, 1010, 5, 3, 7, 8] {
            assert_eq!(map.get(&uid).cloned(), find_by_uid(cur, uid), "uid {uid}");
        }
    }

    #[test]
    fn vault_filename_uid_is_find_by_uids_rule() {
        let cases = [
            (format!("7{INFO_PREFIX}S.eml"), Some(7)),
            (format!("0{INFO_PREFIX}.eml"), Some(0)),
            (format!("4294967295{INFO_PREFIX}.eml"), Some(u32::MAX)),
            (format!("4294967296{INFO_PREFIX}.eml"), None),
            (format!("07{INFO_PREFIX}.eml"), None),
            (format!("+7{INFO_PREFIX}.eml"), None),
            ("7.eml".to_string(), None),
            (format!("{INFO_PREFIX}.eml"), None),
            (format!("7a{INFO_PREFIX}.eml"), None),
            (format!(".4711{INFO_PREFIX}S.eml.tmp-1"), None),
        ];
        let wrong: Vec<_> = cases.iter()
            .filter(|(name, want)| vault_filename_uid(name) != *want)
            .map(|(name, want)| format!("{name}: got {:?}, want {want:?}", vault_filename_uid(name)))
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn uid_file_map_missing_dir_is_empty() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(uid_file_map(&tmp.path().join("nope")).is_empty());
    }

    /// Not a gate. `cargo test -p mailvault-core --release --lib bench_uid_lookup -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_uid_lookup() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        let n = 20_000u32;
        for uid in 1..=n { fs::write(cur.join(format!("{uid}{INFO_PREFIX}S.eml")), b"x").unwrap(); }
        let uids: Vec<u32> = (1..=n).collect();

        let t = std::time::Instant::now();
        let map = uid_file_map(cur);
        let hits = uids.iter().filter(|u| map.contains_key(u)).count();
        let single_pass = t.elapsed();

        let sample: Vec<u32> = uids.iter().step_by(100).copied().collect(); // 200 lookups
        let t = std::time::Instant::now();
        let slow_hits = sample.iter().filter(|u| find_by_uid(cur, **u).is_some()).count();
        let per_uid = t.elapsed() / sample.len() as u32;

        assert_eq!(hits, n as usize);
        assert_eq!(slow_hits, sample.len());
        println!("n={n} single_pass={single_pass:?} per_uid_rescan={per_uid:?} projected_old_total={:?}", per_uid * n);
    }

    #[test]
    fn mirror_filename_uid_takes_every_shape_the_mirror_has_carried() {
        let cases = [
            ("12:2,S.eml", Some(12)),
            ("12:2,S", Some(12)),
            ("12.eml", Some(12)),
            ("12_S.eml", Some(12)),
            ("12", Some(12)),
            // Looser than vault_filename_uid, and always has been.
            ("07.eml", Some(7)),
            ("+7.eml", Some(7)),
            ("4294967296.eml", None),
            ("12a.eml", None),
            ("_meta.json", None),
            (".4711:2,S.eml.tmp-1", None),
            ("", None),
            // Finding 1 (final fix wave): every vault/mirror filename on
            // Windows is `;`-spelled (`INFO_SEP`), so the split set must
            // include it too, exactly as `vault_filename_uid` already does.
            ("12;2,S.eml", Some(12)),
            ("12;2,S", Some(12)),
        ];
        let wrong: Vec<_> = cases.iter()
            .filter(|(name, want)| mirror_filename_uid(name) != *want)
            .map(|(name, want)| format!("{name}: got {:?}, want {want:?}", mirror_filename_uid(name)))
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// src-tauri's `find_msg_file_by_uid` as every mirror check called it, one
    /// directory rescan per uid.
    fn per_uid_mirror_lookup(dir: &Path, uid: u32) -> Option<PathBuf> {
        let entries = fs::read_dir(dir).ok()?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let head = name.split(|c: char| is_info_sep(c) || c == '.' || c == '_').next().unwrap_or("");
            if head.parse::<u32>().ok() == Some(uid) {
                return Some(entry.path());
            }
        }
        None
    }

    #[test]
    fn mirror_file_map_agrees_with_the_per_uid_mirror_lookup() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for name in [
            format!("12{INFO_PREFIX}S.eml"), format!("13{INFO_PREFIX}F"), "14.eml".to_string(), "15_S.eml".to_string(),
            "07.eml".to_string(), "+8.eml".to_string(), "17".to_string(),
            "16.eml".to_string(), format!("16{INFO_PREFIX}F.eml"), "4294967296.eml".to_string(), "_meta.json".to_string(), "not-a-uid.eml".to_string(),
            format!(".4711{INFO_PREFIX}S.eml.tmp-1"),
        ] {
            fs::write(dir.join(&name), b"x").unwrap();
        }
        fs::create_dir(dir.join("18")).unwrap();

        let map = mirror_file_map(dir);
        for uid in [12u32, 13, 14, 15, 7, 8, 16, 17, 18, 4711, 0, 99] {
            assert_eq!(map.get(&uid).cloned(), per_uid_mirror_lookup(dir, uid), "uid {uid}");
        }
        let mut keys: Vec<u32> = map.keys().copied().collect();
        keys.sort();
        assert_eq!(keys, vec![7, 8, 12, 13, 14, 15, 16, 17, 18]);
        assert!(mirror_file_map(&dir.join("nope")).is_empty());
    }

    #[test]
    fn copies_to_write_lets_the_vault_gate_both_sides() {
        let empty = HashSet::new();
        let has7: HashSet<u32> = [7u32].into_iter().collect();
        let cases = [
            (7, &has7, Some(&empty), CopiesToWrite::Nothing),
            (7, &has7, Some(&has7), CopiesToWrite::Nothing),
            (7, &has7, None, CopiesToWrite::Nothing),
            (7, &empty, Some(&empty), CopiesToWrite::VaultAndMirror),
            (7, &empty, Some(&has7), CopiesToWrite::Vault),
            (7, &empty, None, CopiesToWrite::Vault),
            // Membership is per uid, not "the set is non-empty".
            (8, &has7, Some(&has7), CopiesToWrite::VaultAndMirror),
        ];
        let wrong: Vec<_> = cases.iter()
            .filter(|(uid, vault, mirror, want)| copies_to_write(*uid, vault, *mirror) != *want)
            .map(|(uid, vault, mirror, want)| {
                format!("uid {uid} vault {vault:?} mirror {mirror:?}: got {:?}, want {want:?}", copies_to_write(*uid, vault, *mirror))
            })
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// run_graph_backup's check before its listings: after each fetch, a
    /// rescan of `cur/` by `find_by_uid`, then of the mirror folder by
    /// `find_msg_file_by_uid`.
    fn copies_to_write_per_message(cur: &Path, mirror: Option<&Path>, uid: u32) -> CopiesToWrite {
        if find_by_uid(cur, uid).is_some() {
            return CopiesToWrite::Nothing;
        }
        match mirror {
            Some(dir) if per_uid_mirror_lookup(dir, uid).is_none() => CopiesToWrite::VaultAndMirror,
            _ => CopiesToWrite::Vault,
        }
    }

    #[test]
    fn copies_to_write_from_one_listing_per_side_agrees_with_the_per_message_rescans() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur");
        let mirror = tmp.path().join("mirror");
        fs::create_dir_all(&cur).unwrap();
        fs::create_dir_all(&mirror).unwrap();
        // Where the vault's `<uid>:` rule and the mirror's split on ':', '.'
        // or '_' read a name differently, the sides disagree about the uid.
        for name in [
            format!("1{INFO_PREFIX}S.eml"), format!("2{INFO_PREFIX}F.eml"), format!("07{INFO_PREFIX}S.eml"), format!("+8{INFO_PREFIX}.eml"),
            "12.eml".to_string(), "13_S.eml".to_string(),
            format!("16{INFO_PREFIX}S.eml"), format!("16{INFO_PREFIX}FS.eml"), "18".to_string(), format!(".4711{INFO_PREFIX}S.eml.tmp-1"), "_meta.json".to_string(),
        ] {
            fs::write(cur.join(&name), b"x").unwrap();
        }
        fs::create_dir(cur.join(format!("19{INFO_PREFIX}S.eml"))).unwrap();
        for name in [
            "1.eml".to_string(), format!("3{INFO_PREFIX}S.eml"), "4.eml".to_string(), "5_S.eml".to_string(), "07.eml".to_string(), "+8.eml".to_string(), format!("13{INFO_PREFIX}S.eml"),
            "16.eml".to_string(), "4294967296.eml".to_string(), "not-a-uid.eml".to_string(), format!(".4711{INFO_PREFIX}S.eml.tmp-1"), "_meta.json".to_string(),
        ] {
            fs::write(mirror.join(&name), b"x").unwrap();
        }
        fs::create_dir(mirror.join("20")).unwrap();

        // Listed the way run_graph_backup lists them, once per folder.
        let vault: HashSet<u32> = uid_file_map(&cur).into_keys().collect();
        let mirrored: HashSet<u32> = mirror_file_map(&mirror).into_keys().collect();

        for uid in (0..=21).chain([4711, u32::MAX]) {
            assert_eq!(
                copies_to_write(uid, &vault, Some(&mirrored)),
                copies_to_write_per_message(&cur, Some(&mirror), uid),
                "uid {uid}",
            );
            assert_eq!(
                copies_to_write(uid, &vault, None),
                copies_to_write_per_message(&cur, None, uid),
                "uid {uid} without a mirror",
            );
        }
    }

    #[test]
    fn a_listed_path_still_on_disk_is_used_as_is() {
        let tmp = tempfile::tempdir().unwrap();
        let listed = tmp.path().join(format!("7{INFO_PREFIX}S.eml"));
        fs::write(&listed, b"x").unwrap();
        assert_eq!(find_listed_by_uid(tmp.path(), 7, &listed), Some(listed));
    }

    #[test]
    fn a_file_renamed_after_the_listing_is_found_again() {
        // A flag change renames the file between the listing and the lookup.
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join(format!("70{INFO_PREFIX}S.eml")), b"other uid").unwrap();
        fs::write(tmp.path().join(format!("7{INFO_PREFIX}FS.eml")), b"x").unwrap();
        assert_eq!(
            find_listed_by_uid(tmp.path(), 7, &tmp.path().join(format!("7{INFO_PREFIX}S.eml"))),
            Some(tmp.path().join(format!("7{INFO_PREFIX}FS.eml"))),
        );
    }

    #[test]
    fn a_file_deleted_after_the_listing_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join(format!("70{INFO_PREFIX}S.eml")), b"other uid").unwrap();
        assert_eq!(find_listed_by_uid(tmp.path(), 7, &tmp.path().join(format!("7{INFO_PREFIX}S.eml"))), None);
    }

    /// A vault file, named the way build_maildir_filename names them.
    fn write_vault_msg(dir: &Path, name: &str, message_id: Option<&str>) {
        let head = match message_id {
            Some(id) => format!("Message-ID: {}\r\n", id),
            None => String::new(),
        };
        fs::write(dir.join(name), format!("{}Subject: {}\r\n\r\nbody\r\n", head, name)).unwrap();
    }

    #[test]
    fn a_file_whose_message_id_matches_is_verified() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AS"), Some("<a@host.test>"));

        let mut expected = HashMap::new();
        // The caller's angle brackets must not decide the answer.
        expected.insert(12u32, "a@host.test".to_string());

        let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12], Some(&expected));
        assert_eq!(verified, vec![12]);
        assert!(missing.is_empty());
        assert!(mismatched.is_empty());
    }

    #[test]
    fn a_file_holding_another_message_is_never_verified() {
        // The uid is present, so the old presence-only check called this proof
        // and the caller deleted the server's only copy of a@host.test.
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AS"), Some("<somethingelse@host.test>"));

        let mut expected = HashMap::new();
        expected.insert(12u32, "<a@host.test>".to_string());

        let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12], Some(&expected));
        assert!(verified.is_empty());
        assert!(missing.is_empty());
        assert_eq!(mismatched, vec![12]);
    }

    /// A working-cache copy (no `A`) is not an archive: the eviction worker
    /// may delete it, so a server delete must never be verified by it.
    #[test]
    fn a_cache_copy_without_the_archived_flag_is_missing_not_verified() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}S.eml"), Some("<a@host.test>"));
        write_vault_msg(tmp.path(), &format!("13{INFO_PREFIX}S.eml"), Some("<b@host.test>"));
        write_vault_msg(tmp.path(), &format!("13{INFO_PREFIX}AS.eml"), Some("<b@host.test>"));
        let expected = HashMap::from([(12u32, "<a@host.test>".to_string()), (13, "<b@host.test>".to_string())]);

        for ids in [None, Some(&expected)] {
            let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12, 13], ids);
            assert_eq!(verified, vec![13], "only the uid with an archived copy verifies");
            assert_eq!(missing, vec![12]);
            assert!(mismatched.is_empty());
        }
    }

    #[test]
    fn carries_archived_reads_the_flag_letters_only() {
        assert!(carries_archived(&format!("12{INFO_PREFIX}AS.eml")));
        assert!(carries_archived("12;2,A.eml"));
        assert!(!carries_archived(&format!("12{INFO_PREFIX}S.eml")));
        assert!(!carries_archived(&format!("12{INFO_PREFIX}.eml")));
        assert!(!carries_archived("12.eml"));
    }

    #[test]
    fn a_uid_with_no_file_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12], None);
        assert!(verified.is_empty());
        assert_eq!(missing, vec![12]);
        assert!(mismatched.is_empty());
    }

    #[test]
    fn absence_of_proof_is_not_proof_of_a_swap() {
        // No expected id, and a file that carries none: presence alone verifies,
        // which is what every caller before this change relied on.
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AS"), Some("<a@host.test>"));
        write_vault_msg(tmp.path(), &format!("13{INFO_PREFIX}AS"), None);

        let mut expected = HashMap::new();
        expected.insert(13u32, "<a@host.test>".to_string());

        let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12, 13], Some(&expected));
        assert_eq!(verified, vec![12, 13]);
        assert!(missing.is_empty());
        assert!(mismatched.is_empty());
    }

    #[test]
    fn no_expected_ids_never_reads_a_single_header() {
        // BulkOperationManager's verify-only call (no expectedIds) has
        // nothing to compare a Message-ID against, so the header parse must
        // not run at all, not just be ignored once it does.
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AS"), Some("<a@host.test>"));
        write_vault_msg(tmp.path(), &format!("13{INFO_PREFIX}AS"), Some("<b@host.test>"));

        READ_MESSAGE_ID_CALLS.with(|c| c.set(0));
        let (verified, missing, mismatched) = verify_copies(tmp.path(), &[12, 13], None);
        assert_eq!(verified, vec![12, 13]);
        assert!(missing.is_empty());
        assert!(mismatched.is_empty());
        assert_eq!(READ_MESSAGE_ID_CALLS.with(|c| c.get()), 0, "expected=None must skip read_message_id entirely");

        // Sanity: the counter itself does track calls, so the zero above is
        // proof of a skip, not a counter that never increments.
        let mut expected = HashMap::new();
        expected.insert(12u32, "a@host.test".to_string());
        let _ = verify_copies(tmp.path(), &[12, 13], Some(&expected));
        assert!(READ_MESSAGE_ID_CALLS.with(|c| c.get()) > 0, "the counter must increment when expected ids are present");
    }

    #[test]
    fn a_file_renamed_after_the_listing_is_still_checked_against_its_message_id() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AFS"), Some("<somethingelse@host.test>"));
        let listing = HashMap::from([(12u32, tmp.path().join(format!("12{INFO_PREFIX}AS")))]);
        let expected = HashMap::from([(12u32, "<a@host.test>".to_string())]);

        let (verified, missing, mismatched) = verify_listed(tmp.path(), &listing, &[12], Some(&expected));
        assert!(verified.is_empty(), "a stale listed path must not verify on presence alone");
        assert!(missing.is_empty());
        assert_eq!(mismatched, vec![12]);
    }

    /// The Archive & delete job's check: an expected Message-ID must be READ
    /// and equal. A file with no Message-ID header where one is expected is a
    /// different message, never "no proof of a swap".
    #[test]
    fn the_strict_check_never_verifies_an_expected_id_it_cannot_read() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AS"), Some("<a@host.test>"));
        write_vault_msg(tmp.path(), &format!("13{INFO_PREFIX}AS"), None);
        write_vault_msg(tmp.path(), &format!("14{INFO_PREFIX}AS"), Some("<other@host.test>"));
        write_vault_msg(tmp.path(), &format!("15{INFO_PREFIX}AS"), None);
        let listing = archived_file_map(tmp.path());
        let expected = HashMap::from([
            (12u32, "<a@host.test>".to_string()),
            (13u32, "<b@host.test>".to_string()),
            (14u32, "<c@host.test>".to_string()),
            (16u32, "<d@host.test>".to_string()),
        ]);

        let (verified, missing, mismatched) = verify_listed_strict(tmp.path(), &listing, &[12, 13, 14, 15, 16], &expected);
        assert_eq!(verified, vec![12, 15], "15 has no expected id: presence, the caller decides what that proves");
        assert_eq!(missing, vec![16]);
        assert_eq!(mismatched, vec![13, 14], "13 has no Message-ID where one is expected");

        // The lenient check still reads 13 as verified: its other callers keep it.
        let (lenient, _, _) = verify_listed(tmp.path(), &listing, &[13], Some(&expected));
        assert_eq!(lenient, vec![13]);
    }

    #[test]
    fn the_strict_check_follows_a_rename_and_reads_the_new_file() {
        let tmp = tempfile::tempdir().unwrap();
        write_vault_msg(tmp.path(), &format!("12{INFO_PREFIX}AFS"), Some("<a@host.test>"));
        let listing = HashMap::from([(12u32, tmp.path().join(format!("12{INFO_PREFIX}AS")))]);
        let expected = HashMap::from([(12u32, "a@host.test".to_string())]);
        let (verified, missing, mismatched) = verify_listed_strict(tmp.path(), &listing, &[12], &expected);
        assert_eq!(verified, vec![12]);
        assert!(missing.is_empty() && mismatched.is_empty());
    }

    #[test]
    fn a_file_deleted_after_the_listing_is_missing_not_verified() {
        let tmp = tempfile::tempdir().unwrap();
        let listing = HashMap::from([(12u32, tmp.path().join(format!("12{INFO_PREFIX}AS")))]);

        let (verified, missing, mismatched) = verify_listed(tmp.path(), &listing, &[12], None);
        assert!(verified.is_empty(), "the caller deletes the server copy of whatever verifies");
        assert_eq!(missing, vec![12]);
        assert!(mismatched.is_empty());
    }

    /// src-tauri's `verify_copies` before the one-pass listing, one lookup
    /// per uid, with the archived-only rule: the uid's first `A` file.
    fn verify_copies_per_uid(
        cur_dir: &Path,
        uids: &[u32],
        expected_ids: Option<&HashMap<u32, String>>,
    ) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
        let (mut verified, mut missing, mut mismatched) = (Vec::new(), Vec::new(), Vec::new());
        for uid in uids {
            let archived = fs::read_dir(cur_dir).ok().into_iter().flatten().flatten().map(|e| e.path()).find(|p| {
                let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                vault_filename_uid(&name) == Some(*uid) && carries_archived(&name)
            });
            let Some(path) = archived else {
                missing.push(*uid);
                continue;
            };
            let expected = expected_ids
                .and_then(|m| m.get(uid))
                .map(|id| normalize_message_id(id))
                .filter(|id| !id.is_empty());
            match (expected, read_message_id(&path)) {
                (Some(want), Some(got)) if want != got => mismatched.push(*uid),
                _ => verified.push(*uid),
            }
        }
        (verified, missing, mismatched)
    }

    #[test]
    fn verify_copies_agrees_with_the_per_uid_lookup() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        write_vault_msg(cur, &format!("1{INFO_PREFIX}AS.eml"), Some("<one@host.test>"));
        write_vault_msg(cur, &format!("10{INFO_PREFIX}A.eml"), Some("<ten@host.test>"));
        write_vault_msg(cur, &format!("100{INFO_PREFIX}AF.eml"), Some("<swapped@host.test>"));
        write_vault_msg(cur, &format!("11{INFO_PREFIX}AS.eml"), None);
        // A cache copy beside an archived one: only the archived one counts.
        write_vault_msg(cur, &format!("3{INFO_PREFIX}S.eml"), Some("<three@host.test>"));
        write_vault_msg(cur, &format!("3{INFO_PREFIX}AFS.eml"), Some("<three-dup@host.test>"));
        // A cache copy alone: missing.
        write_vault_msg(cur, &format!("5{INFO_PREFIX}S.eml"), Some("<five@host.test>"));
        // Not vault rows for find_by_uid, so not for verify either.
        write_vault_msg(cur, &format!("07{INFO_PREFIX}S.eml"), Some("<seven@host.test>"));
        write_vault_msg(cur, "9.eml", Some("<nine@host.test>"));
        write_vault_msg(cur, "20_S.eml", Some("<twenty@host.test>"));

        let expected = HashMap::from([
            (1u32, "one@host.test".to_string()),
            (100, "<hundred@host.test>".to_string()),
            (11, "<eleven@host.test>".to_string()),
            (3, "<three@host.test>".to_string()),
            (7, "<seven@host.test>".to_string()),
            (10, "   ".to_string()),
        ]);
        let uids = [1u32, 10, 100, 11, 3, 5, 7, 9, 20, 12, 1];

        for ids in [None, Some(&expected)] {
            assert_eq!(verify_copies(cur, &uids, ids), verify_copies_per_uid(cur, &uids, ids));
        }
    }

    /// Not a gate. `cargo test -p mailvault-core --release --lib bench_verify_copies -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_verify_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path();
        let n = 20_000u32;
        for uid in 1..=n {
            fs::write(cur.join(format!("{uid}{INFO_PREFIX}AS.eml")), format!("Message-ID: <{uid}@host.test>\r\n\r\nx")).unwrap();
        }
        let uids: Vec<u32> = (1..=n).collect();
        let expected: HashMap<u32, String> = uids.iter().map(|u| (*u, format!("<{u}@host.test>"))).collect();

        let t = std::time::Instant::now();
        let (verified, _, _) = verify_copies(cur, &uids, Some(&expected));
        let one_pass = t.elapsed();

        let sample: Vec<u32> = uids.iter().step_by(100).copied().collect(); // 200 uids
        let t = std::time::Instant::now();
        let (slow_verified, _, _) = verify_copies_per_uid(cur, &sample, Some(&expected));
        let per_uid = t.elapsed() / sample.len() as u32;

        assert_eq!(verified.len(), n as usize);
        assert_eq!(slow_verified.len(), sample.len());
        println!("n={n} one_pass={one_pass:?} per_uid={per_uid:?} projected_old_total={:?}", per_uid * n);
    }
}
