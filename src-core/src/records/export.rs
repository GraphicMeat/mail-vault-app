//! Export for an auditor: a ZIP of chosen mail, readable, with a list that ties each file to its
//! line in the log.

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{check, keys, seal, Archive, Event, Records, E_FILES, E_LOCKED};
use crate::pgp::StoredKey;

pub const E_NOTHING: &str = "E_RECORDS_NOTHING: No mail was chosen";

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Filter {
    /// `YYYY-MM-DD`, both days included.
    pub from: Option<String>,
    pub to: Option<String>,
    pub folders: Vec<String>,
    /// Every word must be in the sender, a recipient or the subject.
    pub words: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub folder: String,
    pub uid: u32,
    pub line: u64,
    /// `YYYY-MM-DD`.
    pub date: String,
    pub from: String,
    pub to: String,
    pub subject: String,
}

fn day(secs: i64) -> String {
    chrono::DateTime::from_timestamp(secs, 0).map(|d| d.date_naive().to_string()).unwrap_or_default()
}

/// From, everyone in To and Cc, and the subject.
fn people(raw: &[u8]) -> (String, String, String) {
    let headers = mailparse::parse_headers(raw).map(|(h, _)| h).unwrap_or_default();
    let find = |name: &str| headers.iter().filter(|h| h.get_key().eq_ignore_ascii_case(name)).map(|h| h.get_value()).collect::<Vec<_>>().join(", ");
    let to = [find("To"), find("Cc")].into_iter().filter(|v| !v.is_empty()).collect::<Vec<_>>().join(", ");
    (find("From"), to, find("Subject"))
}

/// The mail in `kept`, readable and proven to be the one the log names.
fn read(archive: &Archive, files: &std::collections::HashMap<(String, u32), Vec<std::path::PathBuf>>, kept: &super::Kept, key: Option<&StoredKey>) -> Result<Vec<u8>, String> {
    let paths = files.get(&(kept.mail.folder.clone(), kept.mail.uid)).ok_or(check::E_CHANGED)?;
    let raw = paths.iter().filter_map(|p| std::fs::read(p).ok()).find(|raw| seal::sha256(raw) == kept.mail.file_hash()).ok_or(check::E_CHANGED)?;
    if kept.mail.stored.is_none() {
        return Ok(raw);
    }
    debug_assert!(archive.has_password());
    let plain = keys::unwrap(&raw, key.ok_or(E_LOCKED)?)?;
    if seal::sha256(&plain) != kept.mail.sha256 {
        return Err(check::E_CHANGED.into());
    }
    Ok(plain)
}

/// The mail `filter` matches, oldest first. `step(done, total)` answers whether to go on.
pub fn list(archive: &Archive, key: Option<&StoredKey>, filter: &Filter, mut step: impl FnMut(usize, usize) -> bool) -> Result<Vec<Row>, String> {
    let records = Records::of(&archive.read()?);
    let files = check::files_on_drive(&archive.root.join(&archive.email)).map_err(|e| format!("records: {e}"))?;
    let words: Vec<String> = filter.words.split_whitespace().map(str::to_lowercase).collect();
    let mut chosen: Vec<_> = records
        .kept
        .values()
        .filter(|k| filter.folders.is_empty() || filter.folders.contains(&k.mail.folder))
        .filter(|k| {
            let day = day(k.mail.date);
            filter.from.as_ref().is_none_or(|from| day >= *from) && filter.to.as_ref().is_none_or(|to| day <= *to)
        })
        .collect();
    chosen.sort_by_key(|k| (k.mail.date, k.line));
    let total = chosen.len();
    let mut rows = Vec::new();
    for (i, kept) in chosen.into_iter().enumerate() {
        // A mail that no longer matches the log is left for the check to report, and said in the
        // export's own list by its absence there.
        if let Ok(raw) = read(archive, &files, kept, key).inspect_err(|e| tracing::warn!("[records] line {} not listed: {e}", kept.line)) {
            let (from, to, subject) = people(&raw);
            let row = Row { folder: kept.mail.folder.clone(), uid: kept.mail.uid, line: kept.line, date: day(kept.mail.date), from, to, subject };
            let text = format!("{} {} {}", row.from, row.to, row.subject).to_lowercase();
            if words.iter().all(|w| text.contains(w)) {
                rows.push(row);
            }
        } else if key.is_none() && kept.mail.stored.is_some() {
            return Err(E_LOCKED.into());
        }
        if !step(i + 1, total) {
            return Err(check::E_STOPPED.into());
        }
    }
    Ok(rows)
}

/// A CSV field. A leading `=`, `+`, `-` or `@` would be a formula in a spreadsheet, and the text
/// comes from strangers' mail.
pub(super) fn field(text: &str) -> String {
    let text = text.replace(['\r', '\n'], " ");
    let safe = if text.starts_with(['=', '+', '-', '@', '\t']) { format!("'{text}") } else { text };
    format!("\"{}\"", safe.replace('"', "\"\""))
}

/// Write the chosen lines' mail to `dest`. `report`: the newest check report, as text.
pub fn write(archive: &Archive, key: Option<&StoredKey>, lines: &[u64], filter: &Filter, report: &str, dest: &Path, mut step: impl FnMut(usize, usize) -> bool) -> Result<usize, String> {
    let log = archive.read()?;
    let records = Records::of(&log);
    let wanted: std::collections::HashSet<u64> = lines.iter().copied().collect();
    let mut kept: Vec<_> = records.kept.values().filter(|k| wanted.contains(&k.line)).collect();
    if kept.is_empty() {
        return Err(E_NOTHING.into());
    }
    kept.sort_by_key(|k| (k.mail.date, k.line));
    let files = check::files_on_drive(&archive.root.join(&archive.email)).map_err(|e| format!("records: {e}"))?;
    let hashes: std::collections::HashMap<u64, &str> = log.lines.iter().map(|l| (l.n, l.hash.as_str())).collect();

    let tmp = dest.with_extension("zip.part");
    let written = (|| -> Result<usize, String> {
        let io = |e: std::io::Error| crate::fsx::io_failure("records export", &e);
        let zip_failed = |e: zip::result::ZipError| match e {
            zip::result::ZipError::Io(e) => crate::fsx::io_failure("records export", &e),
            e => format!("records export: {e}"),
        };
        let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(std::fs::File::create(&tmp).map_err(io)?));
        let options = zip::write::SimpleFileOptions::default().large_file(true);
        // A byte order mark: without it Excel reads the names in the wrong alphabet.
        let mut csv = String::from("\u{feff}file,date,from,to,subject,folder,archive number,sha256,log line hash\r\n");
        let total = kept.len();
        for (i, kept) in kept.iter().enumerate() {
            let raw = read(archive, &files, kept, key)?;
            let name = format!("mail/{}-{:07}.eml", day(kept.mail.date), kept.line);
            zip.start_file(&name, options).map_err(zip_failed)?;
            zip.write_all(&raw).map_err(io)?;
            let (from, to, subject) = people(&raw);
            let cells = [name, day(kept.mail.date), from, to, subject, kept.mail.folder.clone(), kept.line.to_string(), kept.mail.sha256.clone(), hashes.get(&kept.line).unwrap_or(&"").to_string()];
            csv.push_str(&cells.iter().map(|c| field(c)).collect::<Vec<_>>().join(","));
            csv.push_str("\r\n");
            if !step(i + 1, total) {
                return Err(check::E_STOPPED.into());
            }
        }
        zip.start_file("list.csv", options).map_err(zip_failed)?;
        zip.write_all(csv.as_bytes()).map_err(io)?;
        zip.start_file("check report.txt", options).map_err(zip_failed)?;
        zip.write_all(report.as_bytes()).map_err(io)?;
        zip.finish().map_err(zip_failed)?.into_inner().map_err(|e| io(e.into_error()))?.sync_all().map_err(io)?;
        // Said in the log before the file has its name: an export nobody wrote down must not exist.
        let text = serde_json::to_string(filter).map_err(|_| E_FILES)?;
        archive.append(&[Event::Exported { filter: text, mails: kept.len() }])?;
        std::fs::rename(&tmp, dest).map_err(io)?;
        Ok(kept.len())
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}
