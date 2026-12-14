//! Mac Outlook `.olm` exports: a zip of
//! `<account>/com.microsoft.__Messages/<Folder>/[<Sub>/]message_NNNNN.xml`,
//! where `<account>` is `Local` (On My Computer) or `Accounts/<name>`, each
//! XML file an `<emails>` element holding `<email>` elements, and attachment
//! bytes under `com.microsoft.__Attachments`, named by each attachment's
//! `OPFAttachmentURL`. The element names used here are the ones Outlook for
//! Mac 16.112 wrote into the committed fixture; nothing else is assumed.
//!
//! OLM has no MIME source, so every message is rebuilt (`converted`).
//! Folder names are localized; roles come only from well-known English names.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use quick_xml::XmlVersion;

use super::mapi_mime::{self, Address, Attachment, AttachmentBody, MessageParts};
use super::{account_selected, io_error, ImportedMessage, Progress, Scan, SourceAccount, SourceFolder, SourceKind, Summary, E_MAIL_IMPORT_UNREADABLE};
use crate::takeout::Role;

const MESSAGES_DIR: &str = "com.microsoft.__Messages";
const ATTACHMENTS_DIR: &str = "com.microsoft.__Attachments";
/// One message XML larger than this is not read (attachments live outside it).
const MAX_MESSAGE_XML: u64 = 256 << 20;

/// A zip entry name from its raw bytes: UTF-8 when it is valid UTF-8 (the
/// zip's UTF-8 flag is not trusted either way), else Mac Roman, the code
/// page Outlook for Mac writes legacy names in.
pub fn decode_zip_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        Err(_) => charset::Charset::for_label(b"macintosh").map(|c| c.decode_without_bom_handling(raw).0.into_owned()).unwrap_or_else(|| String::from_utf8_lossy(raw).into_owned()),
    }
}

type Archive = zip::ZipArchive<std::fs::File>;

fn open(path: &Path) -> Result<Archive, String> {
    let file = std::fs::File::open(path).map_err(|e| io_error(path, &e))?;
    zip::ZipArchive::new(file).map_err(|e| format!("{E_MAIL_IMPORT_UNREADABLE}: {}: {e}", path.display()))
}

/// Whether the zip at `path` is an OLM export.
pub(crate) fn is_olm(path: &Path) -> bool {
    let Ok(archive) = open(path) else { return false };
    let found = archive.file_names_raw().any(|raw| {
        let name = decode_zip_name(raw);
        name.split('/').any(|c| c == MESSAGES_DIR) || name.starts_with("Accounts/")
    });
    found
}

/// Where one zip entry sits in the export.
enum Entry {
    /// A folder directory entry.
    Folder { account: String, path: Vec<String> },
    /// A message XML file, its folder and its index in the archive.
    Message { account: String, path: Vec<String>, index: usize },
}

fn classify(name: &str, index: usize) -> Option<Entry> {
    let comps: Vec<&str> = name.split('/').collect();
    let at = comps.iter().position(|c| *c == MESSAGES_DIR)?;
    let account = comps[..at].join("/");
    if account.is_empty() {
        return None;
    }
    let rest = &comps[at + 1..];
    if rest.iter().any(|c| *c == ATTACHMENTS_DIR) {
        return None;
    }
    let (last, dirs) = rest.split_last()?;
    let path: Vec<String> = dirs.iter().filter(|c| !c.is_empty()).map(|c| c.to_string()).collect();
    if last.is_empty() {
        return (!path.is_empty()).then_some(Entry::Folder { account, path });
    }
    let lower = last.to_ascii_lowercase();
    if lower.starts_with("message_") && lower.ends_with(".xml") && !path.is_empty() {
        return Some(Entry::Message { account, path, index });
    }
    None
}

fn account_label(id: &str) -> String {
    match id {
        "Local" => "On My Computer".to_string(),
        other => other.strip_prefix("Accounts/").unwrap_or(other).to_string(),
    }
}

/// A role from a well-known English folder name only.
fn role_of(name: &str) -> Option<Role> {
    match name.trim().to_lowercase().as_str() {
        "inbox" => Some(Role::Inbox),
        "sent items" | "sent" | "sent messages" | "sent mail" => Some(Role::Sent),
        "drafts" => Some(Role::Drafts),
        "deleted items" | "deleted messages" | "trash" => Some(Role::Trash),
        "junk e-mail" | "junk email" | "junk" | "spam" => Some(Role::Spam),
        _ => None,
    }
}

/// The export's folders (with their message files) per account, in name order.
struct Layout {
    names: Vec<String>,
    /// Entry name -> archive index, for attachment URLs.
    index_of: HashMap<String, usize>,
    /// (account, folder path) -> message file indexes.
    folders: BTreeMap<(String, Vec<String>), Vec<usize>>,
}

fn layout(archive: &Archive) -> Layout {
    let names: Vec<String> = archive.file_names_raw().map(decode_zip_name).collect();
    let mut folders: BTreeMap<(String, Vec<String>), Vec<usize>> = BTreeMap::new();
    for (index, name) in names.iter().enumerate() {
        let (account, path, message) = match classify(name, index) {
            Some(Entry::Folder { account, path }) => (account, path, None),
            Some(Entry::Message { account, path, index }) => (account, path, Some(index)),
            None => continue,
        };
        // Every ancestor is a folder too, listed or not.
        for depth in 1..path.len() {
            folders.entry((account.clone(), path[..depth].to_vec())).or_default();
        }
        let files = folders.entry((account, path)).or_default();
        if let Some(index) = message {
            files.push(index);
        }
    }
    for files in folders.values_mut() {
        files.sort_by(|a, b| names[*a].cmp(&names[*b]));
    }
    let mut index_of = HashMap::with_capacity(names.len());
    for (index, name) in names.iter().enumerate() {
        index_of.entry(name.clone()).or_insert(index);
    }
    Layout { names, index_of, folders }
}

pub(crate) fn scan(path: &Path) -> Result<Scan, String> {
    let archive = open(path)?;
    let layout = layout(&archive);
    let mut accounts: Vec<SourceAccount> = Vec::new();
    for (account, _) in layout.folders.keys() {
        if !accounts.iter().any(|a| &a.id == account) {
            accounts.push(SourceAccount { id: account.clone(), label: account_label(account) });
        }
    }
    let folders: Vec<SourceFolder> = layout
        .folders
        .iter()
        .map(|((account, folder), files)| SourceFolder {
            path: folder.clone(),
            role: folder.last().and_then(|n| role_of(n)),
            count: Some(files.len() as u32),
            account: Some(account.clone()),
        })
        .collect();
    let total = layout.folders.values().map(|f| f.len() as u64).sum();
    Ok(Scan { kind: SourceKind::Olm, accounts, folders, total: Some(total) })
}

pub(crate) fn for_each(path: &Path, filter: Option<&[String]>, f: &mut dyn FnMut(ImportedMessage, &Progress) -> bool) -> Result<Summary, String> {
    let mut archive = open(path)?;
    let layout = layout(&archive);
    let selected: Vec<(&(String, Vec<String>), &Vec<usize>)> = layout.folders.iter().filter(|((account, _), _)| account_selected(filter, account)).collect();
    let mut progress = Progress {
        folders_total: selected.len() as u32,
        total: Some(selected.iter().map(|(_, files)| files.len() as u64).sum()),
        ..Default::default()
    };
    for ((account, folder), files) in selected {
        progress.current_folder = folder.clone();
        let role = folder.last().and_then(|n| role_of(n));
        for &index in files {
            let emails = match read_entry(&mut archive, index).map(|xml| parse_emails(&String::from_utf8_lossy(&xml))) {
                Ok((emails, None)) => emails,
                Ok((emails, Some(e))) => {
                    // What follows the break is unknown: at least one message is lost.
                    tracing::warn!("[mail-import] OLM {} breaks after {} message(s): {e}", layout.names[index], emails.len());
                    progress.failed += 1;
                    emails
                }
                Err(e) => {
                    tracing::warn!("[mail-import] OLM {} unreadable: {e}", layout.names[index]);
                    progress.failed += 1;
                    continue;
                }
            };
            for email in emails {
                let message = convert(&email, &mut archive, &layout.index_of);
                let imported = ImportedMessage {
                    folder: folder.clone(),
                    account: Some(account.clone()),
                    role,
                    raw: mapi_mime::build(&message.parts),
                    seen: message.seen,
                    flagged: message.flagged,
                    draft: message.draft,
                    converted: true,
                };
                progress.completed += 1;
                if !f(imported, &progress) {
                    return Ok(progress.summary(true));
                }
            }
        }
        progress.folders_done += 1;
    }
    Ok(progress.summary(false))
}

fn read_entry(archive: &mut Archive, index: usize) -> Result<Vec<u8>, String> {
    read_entry_capped(archive, index, MAX_MESSAGE_XML)
}

/// One entry whole, or an error: one larger than `cap` is refused before
/// it is read, and one that reads shorter than the zip says is truncated.
/// Never the first bytes passed off as the whole.
fn read_entry_capped(archive: &mut Archive, index: usize, cap: u64) -> Result<Vec<u8>, String> {
    let file = archive.by_index(index).map_err(|e| e.to_string())?;
    let size = file.size();
    if size > cap {
        return Err(format!("{} bytes, over the {cap} bytes read", size));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    file.take(cap + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 != size {
        return Err(format!("read {} of {size} bytes", bytes.len()));
    }
    Ok(bytes)
}

// ---- message XML -------------------------------------------------------------

/// One `<email>`: the text of each direct child element, and the attribute
/// sets of the `<emailAddress>` and `<messageAttachment>` elements by parent.
#[derive(Default, Debug)]
struct Email {
    fields: BTreeMap<String, String>,
    lists: BTreeMap<String, Vec<BTreeMap<String, String>>>,
}

fn attrs(e: &BytesStart) -> BTreeMap<String, String> {
    e.attributes()
        .flatten()
        .filter_map(|a| {
            let key = String::from_utf8_lossy(a.key.local_name().as_ref()).into_owned();
            a.normalized_value(XmlVersion::Implicit1_0).ok().map(|v| (key, v.into_owned()))
        })
        .collect()
}

/// The `<email>` elements of one message file, and the XML error that cut
/// the file short, if one did (the elements before it are kept).
fn parse_emails(xml: &str) -> (Vec<Email>, Option<String>) {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = Vec::new();
    let mut current: Option<Email> = None;
    // Element names inside the current <email>.
    let mut stack: Vec<String> = Vec::new();
    let mut broken = None;
    loop {
        let event = match reader.read_event() {
            Ok(Event::Eof) => break,
            Err(e) => {
                broken = Some(e.to_string());
                break;
            }
            Ok(e) => e,
        };
        match event {
            Event::Start(e) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).into_owned();
                if name == "email" && current.is_none() {
                    current = Some(Email::default());
                    stack.clear();
                    continue;
                }
                if let Some(email) = current.as_mut() {
                    if stack.len() == 1 && (name == "emailAddress" || name == "messageAttachment") {
                        email.lists.entry(stack[0].clone()).or_default().push(attrs(&e));
                    }
                    stack.push(name);
                }
            }
            Event::Empty(e) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).into_owned();
                if let Some(email) = current.as_mut() {
                    if stack.len() == 1 && (name == "emailAddress" || name == "messageAttachment") {
                        email.lists.entry(stack[0].clone()).or_default().push(attrs(&e));
                    }
                }
            }
            Event::End(e) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).into_owned();
                if stack.is_empty() && name == "email" {
                    if let Some(email) = current.take() {
                        out.push(email);
                    }
                } else {
                    stack.pop();
                }
            }
            Event::Text(t) => {
                if let (Some(email), 1) = (current.as_mut(), stack.len()) {
                    if let Ok(text) = t.decode() {
                        email.fields.entry(stack[0].clone()).or_default().push_str(&text);
                    }
                }
            }
            Event::CData(t) => {
                if let (Some(email), 1) = (current.as_mut(), stack.len()) {
                    if let Ok(text) = t.decode() {
                        email.fields.entry(stack[0].clone()).or_default().push_str(&text);
                    }
                }
            }
            Event::GeneralRef(r) => {
                if let (Some(email), 1) = (current.as_mut(), stack.len()) {
                    let resolved = match r.resolve_char_ref() {
                        Ok(Some(c)) => Some(c.to_string()),
                        _ => r.decode().ok().and_then(|n| quick_xml::escape::resolve_predefined_entity(&n).map(str::to_string)),
                    };
                    if let Some(text) = resolved {
                        email.fields.entry(stack[0].clone()).or_default().push_str(&text);
                    }
                }
            }
            _ => {}
        }
    }
    // An <email> still open at the end of the file was cut off.
    if current.is_some() && broken.is_none() {
        broken = Some("the file ends inside an <email>".to_string());
    }
    (out, broken)
}

/// `1E0`, `0E0`, `1`, `true`: OLM booleans and numbers are written as floats.
fn number(v: Option<&String>) -> Option<f64> {
    let v = v?.trim();
    match v.to_ascii_lowercase().as_str() {
        "true" => Some(1.0),
        "false" => Some(0.0),
        other => other.replace(',', ".").parse().ok(),
    }
}

fn olm_flag(v: Option<&String>) -> bool {
    number(v).is_some_and(|n| n != 0.0)
}

fn looks_like_html(s: &str) -> bool {
    let head: String = s.trim_start().chars().take(512).collect::<String>().to_ascii_lowercase();
    head.starts_with('<') && (head.contains("<html") || head.contains("<body") || head.contains("<p") || head.contains("<div") || head.contains("<!doctype"))
}

struct Converted {
    parts: MessageParts,
    seen: bool,
    flagged: bool,
    draft: bool,
}

fn addresses(email: &Email, element: &str) -> Vec<Address> {
    email
        .lists
        .get(element)
        .map(|list| {
            list.iter()
                .filter_map(|a| {
                    let email = a.get("OPFContactEmailAddressAddress").cloned().unwrap_or_default();
                    let name = a.get("OPFContactEmailAddressName").cloned().unwrap_or_default();
                    (!email.is_empty() || !name.is_empty()).then_some(Address { name, email })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `2026-10-03T07:29:07` (no zone in the export) as Unix seconds. The times
/// are UTC: the committed fixture's Calendar.xml stores an event the
/// producer made at 09:00 Europe/Warsaw on 2026-10-18 (CEST, UTC+2) as
/// `2026-10-18T07:00:00`.
fn olm_time(v: Option<&String>) -> Option<i64> {
    let v = v?.trim();
    chrono::NaiveDateTime::parse_from_str(v, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(v, "%Y-%m-%dT%H:%M:%S%.f"))
        .ok()
        .map(|t| t.and_utc().timestamp())
}

fn convert(email: &Email, archive: &mut Archive, index_of: &HashMap<String, usize>) -> Converted {
    let field = |name: &str| email.fields.get(name).filter(|v| !v.trim().is_empty());
    let html_body = field("OPFMessageCopyHTMLBody").cloned();
    let body = field("OPFMessageCopyBody").cloned();
    let (html, text) = match (html_body, body) {
        (Some(h), _) => (Some(h), None),
        (None, Some(b)) if looks_like_html(&b) => (Some(b), None),
        (None, b) => (None, b),
    };
    let mut parts = MessageParts {
        subject: field("OPFMessageCopySubject").cloned(),
        message_id: field("OPFMessageCopyMessageID").map(|id| id.trim().to_string()),
        from: addresses(email, "OPFMessageCopyFromAddresses").into_iter().next(),
        to: addresses(email, "OPFMessageCopyToAddresses"),
        cc: addresses(email, "OPFMessageCopyCCAddresses"),
        date: olm_time(field("OPFMessageCopySentTime")).or_else(|| olm_time(field("OPFMessageCopyReceivedTime"))),
        html,
        text,
        ..Default::default()
    };
    for att in email.lists.get("OPFMessageCopyAttachmentList").into_iter().flatten() {
        let Some(url) = att.get("OPFAttachmentURL") else { continue };
        let Some(&index) = index_of.get(url) else {
            tracing::warn!("[mail-import] OLM attachment {url} missing from the archive");
            continue;
        };
        match read_entry(archive, index) {
            Ok(bytes) => parts.attachments.push(Attachment {
                filename: att.get("OPFAttachmentName").cloned().unwrap_or_default(),
                mime_type: att.get("OPFAttachmentContentType").cloned(),
                content_id: att.get("OPFAttachmentContentID").cloned().filter(|c| !c.is_empty()),
                body: AttachmentBody::Bytes(bytes),
            }),
            Err(e) => tracing::warn!("[mail-import] OLM attachment {url} unreadable: {e}"),
        }
    }
    let outgoing = olm_flag(field("OPFMessageIsOutgoing"));
    let sent = olm_flag(field("OPFMessageGetWasSent"));
    Converted {
        parts,
        seen: olm_flag(field("OPFMessageGetIsRead")),
        // Outlook for Mac: 1 = flagged, 2 = completed.
        flagged: number(field("OPFMessageCopyGetFlagStatus")) == Some(1.0),
        draft: outgoing && !sent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A zip holding one entry of `len` bytes.
    fn zip_of(len: usize) -> (tempfile::TempDir, Archive) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.olm");
        let mut w = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        w.start_file("Local/com.microsoft.__Messages/Inbox/message_00000.xml", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(&vec![b'x'; len]).unwrap();
        w.finish().unwrap();
        let archive = open(&path).unwrap();
        (dir, archive)
    }

    /// An entry larger than the cap is an error, never its first bytes
    /// passed off as the whole.
    #[test]
    fn an_entry_over_the_cap_is_refused_not_cut_short() {
        let (_d, mut archive) = zip_of(64);
        assert_eq!(read_entry_capped(&mut archive, 0, 64).map(|b| b.len()), Ok(64));
        let cut = read_entry_capped(&mut archive, 0, 16);
        assert!(cut.is_err(), "{:?}", cut.map(|b| b.len()));
    }
}
