//! Outlook PST and OST files, read with the vendored `outlook-pst` crate
//! (Microsoft's, with the reader fixes and Outlook 2013 OST layout listed in
//! `vendor/outlook-pst/VENDORED.md`).
//!
//! The crate's values are `Rc`, so a store lives inside one call on one
//! thread. Only mail classes are converted (`IPM.Note*`,
//! `IPM.Schedule.Meeting*`); calendar, contact, task and note items are
//! counted as `skipped_non_mail`. Folder roles come from the store's
//! special-folder entry IDs, never from the (localized) folder names.

use std::collections::HashSet;
use std::io;
use std::path::Path;
use std::rc::Rc;

use outlook_pst::ltp::prop_context::PropertyValue;
use outlook_pst::ltp::table_context::{TableContext, TableRowData};
use outlook_pst::messaging::attachment::{AnsiAttachment, Attachment as PstAttachment, AttachmentData, UnicodeAttachment};
use outlook_pst::messaging::folder::Folder;
use outlook_pst::messaging::message::{AnsiMessage, Message, UnicodeMessage};
use outlook_pst::messaging::store::{AnsiStore, EntryId, Store, UnicodeStore};
use outlook_pst::ndb::node_id::{NodeId, NodeIdType, NID_ROOT_FOLDER};
use outlook_pst::{AnsiPstFile, UnicodePstFile};

use super::mapi_mime::{self, Address, Attachment, AttachmentBody, MessageParts, MAX_EMBED_DEPTH};
use super::{decode_codepage, io_error, lzfu, rtf, ImportedMessage, Progress, Scan, SourceFolder, SourceKind, Summary, E_MAIL_IMPORT_UNREADABLE};
use crate::takeout::Role;

// Property tags (MS-OXPROPS).
const PR_MESSAGE_CLASS: u16 = 0x001A;
const PR_SUBJECT: u16 = 0x0037;
const PR_CLIENT_SUBMIT_TIME: u16 = 0x0039;
const PR_SENT_REPRESENTING_NAME: u16 = 0x0042;
const PR_SENT_REPRESENTING_ADDRTYPE: u16 = 0x0064;
const PR_SENT_REPRESENTING_EMAIL_ADDRESS: u16 = 0x0065;
const PR_TRANSPORT_MESSAGE_HEADERS: u16 = 0x007D;
const PR_RECIPIENT_TYPE: u16 = 0x0C15;
const PR_SENDER_NAME: u16 = 0x0C1A;
const PR_SENDER_ADDRTYPE: u16 = 0x0C1E;
const PR_SENDER_EMAIL_ADDRESS: u16 = 0x0C1F;
const PR_MESSAGE_DELIVERY_TIME: u16 = 0x0E06;
const PR_MESSAGE_FLAGS: u16 = 0x0E07;
const PR_RECORD_KEY: u16 = 0x0FF9;
const PR_BODY: u16 = 0x1000;
const PR_RTF_COMPRESSED: u16 = 0x1009;
const PR_HTML: u16 = 0x1013;
const PR_INTERNET_MESSAGE_ID: u16 = 0x1035;
const PR_INTERNET_REFERENCES: u16 = 0x1039;
const PR_IN_REPLY_TO_ID: u16 = 0x1042;
const PR_FLAG_STATUS: u16 = 0x1090;
const PR_DISPLAY_NAME: u16 = 0x3001;
const PR_ADDRTYPE: u16 = 0x3002;
const PR_EMAIL_ADDRESS: u16 = 0x3003;
const PR_CREATION_TIME: u16 = 0x3007;
const PR_SEARCH_KEY: u16 = 0x300B;
const PR_CONTENT_COUNT: u16 = 0x3602;
const PR_CONTAINER_CLASS: u16 = 0x3613;
const PR_IPM_SENTMAIL_ENTRYID: u16 = 0x35E4;
const PR_IPM_APPOINTMENT_ENTRYID: u16 = 0x36D0;
const PR_IPM_CONTACT_ENTRYID: u16 = 0x36D1;
const PR_IPM_DRAFTS_ENTRYID: u16 = 0x36D7;
const PR_ADDITIONAL_REN_ENTRYIDS: u16 = 0x36D8;
const PR_ATTACH_DATA: u16 = 0x3701;
const PR_ATTACH_FILENAME: u16 = 0x3704;
const PR_ATTACH_METHOD: u16 = 0x3705;
const PR_ATTACH_LONG_FILENAME: u16 = 0x3707;
const PR_ATTACH_MIME_TAG: u16 = 0x370E;
const PR_ATTACH_CONTENT_ID: u16 = 0x3712;
const PR_SMTP_ADDRESS: u16 = 0x39FE;
const PR_INTERNET_CPID: u16 = 0x3FDE;
const PR_MESSAGE_CODEPAGE: u16 = 0x3FFD;
const PR_SENDER_SMTP_ADDRESS: u16 = 0x5D01;
const PR_SENT_REPRESENTING_SMTP_ADDRESS: u16 = 0x5D02;

const MSGFLAG_READ: i32 = 0x0001;
const MSGFLAG_UNSENT: i32 = 0x0008;
const FLAG_STATUS_FLAGGED: i32 = 2;
const MAPI_TO: i32 = 1;
const MAPI_CC: i32 = 2;
const MAPI_BCC: i32 = 3;
const ATTACH_EMBEDDED_MSG: i32 = 5;
/// `PR_ADDITIONAL_REN_ENTRYIDS` index of the Junk E-mail folder.
const REN_JUNK: usize = 4;
/// Folder nesting deeper than this is not followed (a corrupt hierarchy could loop).
const MAX_FOLDER_DEPTH: usize = 64;
/// Embedded messages opened for one top-level message, at any depth: a
/// corrupt attachment table that names the same embedded node again and
/// again (or a fan-out at every level) cannot make one message endless.
const MAX_EMBEDDED_PER_MESSAGE: usize = 64;

// ---- store access --------------------------------------------------------

enum PstStore {
    Unicode(Rc<UnicodeStore>),
    Ansi(Rc<AnsiStore>),
}

enum PstMsg {
    Unicode(Rc<UnicodeMessage>),
    Ansi(Rc<AnsiMessage>),
}

impl PstStore {
    /// Open by the header's `wVer`: 14 and 15 are ANSI, everything else Unicode.
    fn open(path: &Path) -> Result<Self, String> {
        let mut head = [0u8; 12];
        {
            use std::io::Read;
            let mut f = std::fs::File::open(path).map_err(|e| io_error(path, &e))?;
            f.read_exact(&mut head).map_err(|e| io_error(path, &e))?;
        }
        let ansi = matches!(u16::from_le_bytes([head[10], head[11]]), 14 | 15);
        let opened = if ansi {
            AnsiPstFile::open(path).and_then(|f| AnsiStore::read(Rc::new(f))).map(Self::Ansi)
        } else {
            UnicodePstFile::open(path).and_then(|f| UnicodeStore::read(Rc::new(f))).map(Self::Unicode)
        };
        opened.map_err(|e| if e.kind() == io::ErrorKind::Other || e.kind() == io::ErrorKind::InvalidData {
            format!("{E_MAIL_IMPORT_UNREADABLE}: {}: {e}", path.display())
        } else {
            io_error(path, &e)
        })
    }

    fn store(&self) -> Rc<dyn Store> {
        match self {
            Self::Unicode(s) => s.clone(),
            Self::Ansi(s) => s.clone(),
        }
    }

    fn open_message(&self, node: NodeId) -> io::Result<PstMsg> {
        let entry_id = self.store().properties().make_entry_id(node)?;
        Ok(match self {
            Self::Unicode(s) => PstMsg::Unicode(UnicodeMessage::read(s.clone(), &entry_id, None)?),
            Self::Ansi(s) => PstMsg::Ansi(AnsiMessage::read(s.clone(), &entry_id, None)?),
        })
    }

    fn open_folder(&self, node: NodeId) -> io::Result<Rc<dyn Folder>> {
        let store = self.store();
        let entry_id = store.properties().make_entry_id(node)?;
        store.open_folder(&entry_id)
    }
}

impl PstMsg {
    fn msg(&self) -> &dyn Message {
        match self {
            Self::Unicode(m) => m.as_ref(),
            Self::Ansi(m) => m.as_ref(),
        }
    }

    fn attachment(&self, sub_node: NodeId) -> io::Result<Rc<dyn PstAttachment>> {
        Ok(match self {
            Self::Unicode(m) => UnicodeAttachment::read(m.clone(), sub_node, None)?,
            Self::Ansi(m) => AnsiAttachment::read(m.clone(), sub_node, None)?,
        })
    }

    fn embedded(&self, object: NodeId) -> io::Result<PstMsg> {
        Ok(match self {
            Self::Unicode(m) => PstMsg::Unicode(m.open_embedded(object, None)?),
            Self::Ansi(m) => PstMsg::Ansi(m.open_embedded(object, None)?),
        })
    }

    /// The message inside attachment `sub_node`, found in the attachment's own sub-node tree.
    fn attachment_message(&self, sub_node: NodeId) -> io::Result<Option<PstMsg>> {
        Ok(match self {
            Self::Unicode(m) => m.open_attachment_message(sub_node, None)?.map(PstMsg::Unicode),
            Self::Ansi(m) => m.open_attachment_message(sub_node, None)?.map(PstMsg::Ansi),
        })
    }
}

// ---- property values -------------------------------------------------------

fn as_string(v: Option<&PropertyValue>, cpid: Option<u32>) -> Option<String> {
    let s = match v? {
        PropertyValue::Unicode(u) => u.to_string(),
        PropertyValue::String8(s) => decode_codepage(s.buffer(), cpid),
        _ => return None,
    };
    let s = s.trim_end_matches('\0').to_string();
    (!s.is_empty()).then_some(s)
}

fn as_i32(v: Option<&PropertyValue>) -> Option<i32> {
    match v? {
        PropertyValue::Integer32(i) => Some(*i),
        PropertyValue::Integer16(i) => Some(i32::from(*i)),
        PropertyValue::Boolean(b) => Some(i32::from(*b)),
        _ => None,
    }
}

fn as_bytes(v: Option<&PropertyValue>) -> Option<&[u8]> {
    match v? {
        PropertyValue::Binary(b) if !b.buffer().is_empty() => Some(b.buffer()),
        _ => None,
    }
}

/// A FILETIME (100 ns since 1601) as Unix seconds.
fn as_unix(v: Option<&PropertyValue>) -> Option<i64> {
    match v? {
        PropertyValue::Time(t) if *t > 0 => Some(t / 10_000_000 - 11_644_473_600),
        _ => None,
    }
}

fn entry_node(bytes: &[u8]) -> Option<NodeId> {
    EntryId::try_from(bytes).ok().map(|e| e.node_id())
}

/// Every column of one table row that has a value.
fn row_values(table: &dyn TableContext, row: &TableRowData) -> Vec<(u16, PropertyValue)> {
    let context = table.context();
    let Ok(values) = row.columns(context) else { return Vec::new() };
    context
        .columns()
        .iter()
        .zip(values)
        .filter_map(|(column, value)| {
            let value = value?;
            table.read_column(&value, column.prop_type()).ok().map(|v| (column.prop_id(), v))
        })
        .collect()
}

fn find(values: &[(u16, PropertyValue)], id: u16) -> Option<&PropertyValue> {
    values.iter().find(|(p, _)| *p == id).map(|(_, v)| v)
}

// ---- folders ---------------------------------------------------------------

struct FolderInfo {
    node: NodeId,
    path: Vec<String>,
    role: Option<Role>,
    count: u32,
    mail: bool,
}

/// The nodes of the special folders, from the store's own entry IDs.
#[derive(Default)]
struct SpecialFolders {
    sent: Option<NodeId>,
    trash: Option<NodeId>,
    drafts: Option<NodeId>,
    junk: Option<NodeId>,
}

impl SpecialFolders {
    fn read_folder_props(&mut self, folder: &dyn Folder) {
        let props = folder.properties();
        if self.drafts.is_none() {
            self.drafts = as_bytes(props.get(PR_IPM_DRAFTS_ENTRYID)).and_then(entry_node);
        }
        if self.junk.is_none() {
            if let Some(PropertyValue::MultipleBinary(ids)) = props.get(PR_ADDITIONAL_REN_ENTRYIDS) {
                self.junk = ids.get(REN_JUNK).and_then(|b| entry_node(b.buffer()));
            }
        }
    }

    fn role_of(&self, node: NodeId) -> Option<Role> {
        let id = u32::from(node);
        let is = |n: Option<NodeId>| n.is_some_and(|n| u32::from(n) == id);
        if is(self.trash) {
            Some(Role::Trash)
        } else if is(self.sent) {
            Some(Role::Sent)
        } else if is(self.drafts) {
            Some(Role::Drafts)
        } else if is(self.junk) {
            Some(Role::Spam)
        } else {
            None
        }
    }
}

/// Whether a folder holds mail by its container class (none means mail: old stores leave it unset).
fn is_mail_container(class: Option<&str>) -> bool {
    match class {
        None => true,
        Some(c) => {
            let c = c.to_ascii_lowercase();
            c.is_empty() || c.starts_with("ipf.note") || c.starts_with("ipf.imap")
        }
    }
}

fn is_mail_class(class: &str) -> bool {
    let c = class.to_ascii_lowercase();
    c.starts_with("ipm.note") || c.starts_with("ipm.schedule.meeting")
}

/// Every normal folder below the IPM subtree, parents before children.
/// Search folders are left out by node type.
fn walk_folders(store: &PstStore) -> io::Result<Vec<FolderInfo>> {
    let dyn_store = store.store();
    let props = dyn_store.properties();
    let mut special = SpecialFolders {
        trash: props.ipm_wastebasket_entry_id().ok().map(|e| e.node_id()),
        sent: as_bytes(props.get(PR_IPM_SENTMAIL_ENTRYID)).and_then(entry_node),
        ..Default::default()
    };
    if let Ok(root) = store.open_folder(NID_ROOT_FOLDER) {
        special.read_folder_props(root.as_ref());
    }
    // An ANSI store's folder names are in the code page the store says it
    // was written in, when it says one; windows-1252 otherwise.
    let cp = as_i32(props.get(PR_MESSAGE_CODEPAGE)).or_else(|| as_i32(props.get(PR_INTERNET_CPID))).and_then(|c| u32::try_from(c).ok());
    let ipm_id = props.ipm_sub_tree_entry_id()?;
    let ipm = dyn_store.open_folder(&ipm_id)?;
    special.read_folder_props(ipm.as_ref());

    let mut out = Vec::new();
    // Every folder node is walked once: a corrupt hierarchy that lists a
    // folder under itself, or one folder under many parents, ends here.
    let mut visited: HashSet<u32> = HashSet::from([u32::from(ipm_id.node_id())]);
    let mut stack: Vec<(Rc<dyn Folder>, Vec<String>, usize)> = vec![(ipm, Vec::new(), 0)];
    let mut inbox_found = false;
    while let Some((folder, path, depth)) = stack.pop() {
        let Some(hierarchy) = folder.hierarchy_table().cloned() else { continue };
        let mut children = Vec::new();
        for row in hierarchy.rows_matrix() {
            let node = NodeId::from(u32::from(row.id()));
            if !matches!(node.id_type(), Ok(NodeIdType::NormalFolder)) {
                continue;
            }
            if !visited.insert(u32::from(node)) {
                tracing::warn!("[mail-import] PST folder {:#x} listed twice, walked once", u32::from(node));
                continue;
            }
            let Ok(child) = store.open_folder(node) else { continue };
            let name = as_string(child.properties().get(PR_DISPLAY_NAME), cp).unwrap_or_else(|| format!("Folder {}", u32::from(node)));
            let class = as_string(child.properties().get(PR_CONTAINER_CLASS), cp);
            let count = as_i32(child.properties().get(PR_CONTENT_COUNT)).unwrap_or(0).max(0) as u32;
            special.read_folder_props(child.as_ref());
            let mut role = special.role_of(node);
            // Outlook stamps the default folders' entry IDs (calendar, contacts, drafts,
            // the additional REN list) on the root folder and on the Inbox: the first
            // top-level folder that carries any of them is the Inbox. The store keeps no
            // Inbox entry ID of its own outside the receive folder table, which the
            // crate does not read.
            if role.is_none() && depth == 0 && !inbox_found {
                let p = child.properties();
                if [PR_IPM_APPOINTMENT_ENTRYID, PR_IPM_CONTACT_ENTRYID, PR_IPM_DRAFTS_ENTRYID, PR_ADDITIONAL_REN_ENTRYIDS].iter().any(|id| p.get(*id).is_some()) {
                    role = Some(Role::Inbox);
                    inbox_found = true;
                }
            }
            let mut child_path = path.clone();
            child_path.push(name);
            children.push((child, child_path, node, role, count, is_mail_container(class.as_deref())));
        }
        // Push in reverse so the stack pops them in table order.
        let mut descend = Vec::new();
        for (child, child_path, node, role, count, mail) in children {
            out.push(FolderInfo { node, path: child_path.clone(), role, count, mail });
            if depth + 1 < MAX_FOLDER_DEPTH {
                descend.push((child, child_path, depth + 1));
            }
        }
        stack.extend(descend.into_iter().rev());
    }
    // Roles read from folders walked later (a junk ID on the Inbox) apply to folders walked earlier.
    for f in &mut out {
        if f.role.is_none() {
            f.role = special.role_of(f.node);
        }
    }
    Ok(out)
}

pub(crate) fn scan(path: &Path, kind: SourceKind) -> Result<Scan, String> {
    let store = PstStore::open(path)?;
    let folders = walk_folders(&store).map_err(|e| format!("{E_MAIL_IMPORT_UNREADABLE}: {}: {e}", path.display()))?;
    let mail: Vec<SourceFolder> = folders
        .iter()
        .filter(|f| f.mail)
        .map(|f| SourceFolder { path: f.path.clone(), role: f.role, count: Some(f.count), account: None })
        .collect();
    let total = mail.iter().map(|f| u64::from(f.count.unwrap_or(0))).sum();
    Ok(Scan { kind, accounts: Vec::new(), folders: mail, total: Some(total) })
}

pub(crate) fn for_each(path: &Path, _kind: SourceKind, f: &mut dyn FnMut(ImportedMessage, &Progress) -> bool) -> Result<Summary, String> {
    let store = PstStore::open(path)?;
    let folders = walk_folders(&store).map_err(|e| format!("{E_MAIL_IMPORT_UNREADABLE}: {}: {e}", path.display()))?;
    // Progress counts the mail folders `scan` lists; the others are still walked so their
    // items are counted in `skipped_non_mail`.
    let mut progress = Progress {
        folders_total: folders.iter().filter(|f| f.mail).count() as u32,
        total: Some(folders.iter().filter(|f| f.mail).map(|f| u64::from(f.count)).sum()),
        ..Default::default()
    };
    for folder in &folders {
        if folder.mail {
            progress.current_folder = folder.path.clone();
        }
        let contents = store.open_folder(folder.node).ok().and_then(|f| f.contents_table().cloned());
        if let Some(contents) = contents {
            for row in contents.rows_matrix() {
                let node = NodeId::from(u32::from(row.id()));
                let message = match store.open_message(node) {
                    Ok(m) => m,
                    Err(e) => {
                        tracing::warn!("[mail-import] PST message {:#x} unreadable: {e}", u32::from(node));
                        progress.failed += 1;
                        continue;
                    }
                };
                let props = message.msg().properties();
                let class = as_string(props.get(PR_MESSAGE_CLASS), None).unwrap_or_default();
                if !is_mail_class(&class) {
                    progress.skipped_non_mail += 1;
                    continue;
                }
                let flags = as_i32(props.get(PR_MESSAGE_FLAGS)).unwrap_or(0);
                let flagged = as_i32(props.get(PR_FLAG_STATUS)) == Some(FLAG_STATUS_FLAGGED);
                let mut embed_budget = MAX_EMBEDDED_PER_MESSAGE;
                let parts = match message_parts(&message, 0, &mut embed_budget) {
                    Ok(p) => p,
                    Err(e) => {
                        tracing::warn!("[mail-import] PST message {:#x} not converted: {e}", u32::from(node));
                        progress.failed += 1;
                        continue;
                    }
                };
                let imported = ImportedMessage {
                    folder: folder.path.clone(),
                    account: None,
                    role: folder.role,
                    raw: mapi_mime::build(&parts),
                    seen: flags & MSGFLAG_READ != 0,
                    flagged,
                    draft: flags & MSGFLAG_UNSENT != 0,
                    converted: true,
                };
                progress.completed += 1;
                if !f(imported, &progress) {
                    return Ok(progress.summary(true));
                }
            }
        }
        if folder.mail {
            progress.folders_done += 1;
        }
    }
    Ok(progress.summary(false))
}

// ---- one message -------------------------------------------------------------

fn address(name: Option<String>, email: Option<String>, addrtype: Option<String>, smtp: Option<String>) -> Option<Address> {
    let exchange = addrtype.as_deref().is_some_and(|t| t.eq_ignore_ascii_case("EX"));
    let email = if exchange { smtp.or(email.filter(|e| e.contains('@'))) } else { email.filter(|e| e.contains('@')).or(smtp) };
    if name.is_none() && email.is_none() {
        return None;
    }
    Some(Address { name: name.unwrap_or_default(), email: email.unwrap_or_default() })
}

/// The MIME parts of one message (and, recursively, its embedded messages).
fn message_parts(message: &PstMsg, depth: usize, embed_budget: &mut usize) -> io::Result<MessageParts> {
    let props = message.msg().properties();
    let cpid = as_i32(props.get(PR_MESSAGE_CODEPAGE)).or_else(|| as_i32(props.get(PR_INTERNET_CPID))).and_then(|c| u32::try_from(c).ok());
    let html_cpid = as_i32(props.get(PR_INTERNET_CPID)).and_then(|c| u32::try_from(c).ok()).or(cpid);
    let s = |id: u16| as_string(props.get(id), cpid);

    let mut parts = MessageParts {
        transport_headers: s(PR_TRANSPORT_MESSAGE_HEADERS),
        subject: s(PR_SUBJECT).map(|subject| {
            // A subject may start with SOH and a prefix length (MS-OXCMSG 2.2.1.46).
            if subject.starts_with('\u{1}') {
                subject.chars().skip(2).collect()
            } else {
                subject
            }
        }),
        from: address(s(PR_SENT_REPRESENTING_NAME), s(PR_SENT_REPRESENTING_EMAIL_ADDRESS), s(PR_SENT_REPRESENTING_ADDRTYPE), s(PR_SENT_REPRESENTING_SMTP_ADDRESS))
            .or_else(|| address(s(PR_SENDER_NAME), s(PR_SENDER_EMAIL_ADDRESS), s(PR_SENDER_ADDRTYPE), s(PR_SENDER_SMTP_ADDRESS))),
        date: as_unix(props.get(PR_CLIENT_SUBMIT_TIME))
            .or_else(|| as_unix(props.get(PR_MESSAGE_DELIVERY_TIME)))
            .or_else(|| as_unix(props.get(PR_CREATION_TIME))),
        message_id: s(PR_INTERNET_MESSAGE_ID),
        id_key: as_bytes(props.get(PR_SEARCH_KEY)).or_else(|| as_bytes(props.get(PR_RECORD_KEY))).map(<[u8]>::to_vec),
        in_reply_to: s(PR_IN_REPLY_TO_ID),
        references: s(PR_INTERNET_REFERENCES),
        text: s(PR_BODY),
        html: match props.get(PR_HTML) {
            Some(PropertyValue::Binary(b)) if !b.buffer().is_empty() => Some(decode_codepage(b.buffer(), html_cpid)),
            other => as_string(other, html_cpid),
        },
        ..Default::default()
    };

    if let Some(recipients) = message.msg().recipient_table() {
        for row in recipients.rows_matrix() {
            let values = row_values(recipients.as_ref(), row);
            let get = |id: u16| as_string(find(&values, id), cpid);
            let Some(a) = address(get(PR_DISPLAY_NAME), get(PR_EMAIL_ADDRESS), get(PR_ADDRTYPE), get(PR_SMTP_ADDRESS)) else { continue };
            match as_i32(find(&values, PR_RECIPIENT_TYPE)).map(|t| t & 0xF) {
                Some(MAPI_CC) => parts.cc.push(a),
                Some(MAPI_BCC) => parts.bcc.push(a),
                Some(MAPI_TO) | None => parts.to.push(a),
                _ => {}
            }
        }
    }

    if parts.html.is_none() {
        if let Some(compressed) = as_bytes(props.get(PR_RTF_COMPRESSED)) {
            match lzfu::decompress(compressed) {
                Ok(body) => {
                    if let Some(html) = rtf::html_from_rtf(&body) {
                        parts.html = Some(html);
                    } else {
                        if parts.text.is_none() {
                            parts.text = Some(rtf::text_from_rtf(&body));
                        }
                        if !contains(&body, b"\\fromtext") {
                            parts.rtf = Some(body[..rtf::document_len(&body)].to_vec());
                        }
                    }
                }
                Err(e) => tracing::warn!("[mail-import] RTF body not decompressed: {e}"),
            }
        }
    }

    let class = as_string(props.get(PR_MESSAGE_CLASS), None).unwrap_or_default().to_ascii_lowercase();
    let smime = class.starts_with("ipm.note.smime");

    if let Some(table) = message.msg().attachment_table() {
        for row in table.rows_matrix() {
            let sub_node = NodeId::from(u32::from(row.id()));
            let row_method = as_i32(find(&row_values(table.as_ref(), row), PR_ATTACH_METHOD));
            match attachment(message, sub_node, row_method, depth, cpid, embed_budget) {
                Ok(Some(a)) => parts.attachments.push(a),
                Ok(None) => {}
                Err(e) => tracing::warn!("[mail-import] attachment {:#x} not read: {e}", u32::from(sub_node)),
            }
        }
    }

    if smime {
        // The one attachment holds the real MIME: a multipart/signed entity as it
        // was sent, or the opaque smime.p7m of an encrypted or opaque-signed message.
        if let Some(Attachment { body: AttachmentBody::Bytes(bytes), mime_type, filename, .. }) = parts.attachments.first() {
            let mime = mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
            parts.mime_body = Some(if mime.starts_with("multipart/signed") && contains(bytes, b"Content-Type") {
                bytes.clone()
            } else {
                mapi_mime::smime_entity(filename, bytes)
            });
        }
    }
    Ok(parts)
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// One attachment. `row_method` is the attachment table's `PidTagAttachMethod`: Outlook can
/// leave it (and `PidTagAttachDataObject`) out of an embedded message's attachment object.
fn attachment(message: &PstMsg, sub_node: NodeId, row_method: Option<i32>, depth: usize, cpid: Option<u32>, embed_budget: &mut usize) -> io::Result<Option<Attachment>> {
    // The crate looks an embedded message up where MS-PST does not always put it; when that
    // read fails for an embedded message, the attachment's own sub-node tree still holds it.
    let att = match message.attachment(sub_node) {
        Ok(att) => Some(att),
        Err(e) if row_method == Some(ATTACH_EMBEDDED_MSG) => {
            tracing::debug!("[mail-import] embedded attachment {:#x}: {e}", u32::from(sub_node));
            None
        }
        Err(e) => return Err(e),
    };
    let props = att.as_ref().map(|a| a.properties());
    let get = |id: u16| props.and_then(|p| p.get(id));
    let s = |id: u16| as_string(get(id), cpid);
    let display = s(PR_DISPLAY_NAME);
    let method = as_i32(get(PR_ATTACH_METHOD)).or(row_method).unwrap_or(0);
    if method == ATTACH_EMBEDDED_MSG {
        if depth + 1 > MAX_EMBED_DEPTH || *embed_budget == 0 {
            return Ok(None);
        }
        *embed_budget -= 1;
        let inner = match get(PR_ATTACH_DATA) {
            Some(PropertyValue::Object(object)) => message.embedded(object.node()).map(Some).or_else(|_| message.attachment_message(sub_node))?,
            _ => message.attachment_message(sub_node)?,
        };
        let Some(inner) = inner else { return Ok(None) };
        let inner_parts = message_parts(&inner, depth + 1, embed_budget)?;
        let base = display.or_else(|| inner_parts.subject.clone()).unwrap_or_else(|| "message".into());
        let name = if base.to_ascii_lowercase().ends_with(".eml") { base } else { format!("{base}.eml") };
        return Ok(Some(Attachment { filename: name, mime_type: None, content_id: None, body: AttachmentBody::Message(Box::new(inner_parts)) }));
    }
    let filename = s(PR_ATTACH_LONG_FILENAME).or_else(|| s(PR_ATTACH_FILENAME)).or_else(|| display.clone()).unwrap_or_default();
    match att.as_ref().and_then(|a| a.data()) {
        Some(AttachmentData::Binary(b)) => Ok(Some(Attachment {
            filename,
            mime_type: s(PR_ATTACH_MIME_TAG),
            content_id: s(PR_ATTACH_CONTENT_ID),
            body: AttachmentBody::Bytes(b.buffer().to_vec()),
        })),
        _ => Ok(None),
    }
}
