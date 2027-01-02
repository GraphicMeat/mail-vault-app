//! Old mbox imports moved out of the server's uid range.
//!
//! Before imports got a range of their own (`message_store::is_import_uid`), mbox
//! import numbered its messages from `max local uid + 1`: uids the server has
//! or will give its own mail. Such a file sits at `cur/<U>:2,A…` and hides the
//! server's message U three ways: the list shows the server row and drops the
//! import, the cache believes U is already stored, and backup counts U as
//! backed up. A folder's pass sorts every archived file at a server uid:
//!
//! - its Message-ID is the one the server lists under U: a real copy, left;
//! - the server does not list it at all: moved into the import range;
//! - the server lists it under another uid V (a copy of server mail the old
//!   importer brought in): when it is the same message as V (`same_message`)
//!   it becomes the vault's copy at V, or is set aside in `orphaned/` when the
//!   vault has one there already; else it moves into the import range. An
//!   Outlook (Graph) folder leaves it where it is.
//!
//! The same pass also looks at the import range itself: an import copy of a
//! message the server now lists (an mbox imported into the folder, then
//! uploaded to the server; saved mail a renumbered folder did not list for a
//! while) goes to the server's uid, or aside, by the same rule, so the folder
//! lists that message once and it stays saved. Graph leaves it too.
//!
//! Nothing is deleted. Every move and set-aside goes into the folder's ledger,
//! which `replay` applies to the backup folder too: the backup's pre-sync copies
//! by uid in both directions, and would otherwise put U straight back.

use crate::maildir::{self, ORPHAN_DIR};
use crate::message_store;
use crate::pgp::DECRYPTED_DIR;
use crate::records::drive;
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use tracing::warn;

/// Beside `cur/`: every move and set-aside a pass made, cumulative.
pub const LEDGER_FILE: &str = ".import-rehome.json";
/// Beside `cur/`: a full pass ran on this folder. Written by the caller,
/// holding the highest server uid that pass saw (`read_stamp`).
pub const DONE_FILE: &str = ".import-rehome-done";

/// The folder's stamp: `None` when no full pass ran, `Some(None)` for a
/// stamp an earlier build wrote empty (it recorded no uid, so the folder
/// gets one more full pass), `Some(Some(uid))` the highest server uid the
/// pass saw.
pub fn read_stamp(mailbox_dir: &Path) -> Option<Option<u32>> {
    let text = fs::read_to_string(mailbox_dir.join(DONE_FILE)).ok()?;
    Some(text.trim().parse().ok())
}

/// Below this many compared files the fence never trips: too few to tell.
const FENCE_MIN: u32 = 10;

/// What the same-message rule reads of one message's header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    /// Normalized, as `maildir::read_message_id` gives it.
    pub id: Option<String>,
    /// Decoded, whitespace runs squashed to one space (`subject_key`).
    pub subject: String,
    pub date_secs: Option<i64>,
}

/// The header of a message in memory. `raw` may be the whole message.
pub fn head_of(raw: &[u8]) -> Head {
    let (subject, date_secs) = match mailparse::parse_headers(maildir::header_section(raw)) {
        Ok((headers, _)) => (
            // Decoded the way the server's rows are (the fetch decodes the raw
            // value with the lenient `decode_rfc2047`): mailparse leaves an
            // encoded word that touches plain text raw, and the two would then
            // never compare equal.
            headers
                .iter()
                .find(|h| h.get_key().eq_ignore_ascii_case("Subject"))
                .map(|h| crate::mime::decode_rfc2047(h.get_value_raw()))
                .unwrap_or_default(),
            headers.get_first_value("Date").and_then(|d| maildir::header_date_secs(&d)),
        ),
        Err(_) => (String::new(), None),
    };
    Head { id: maildir::message_id_in(raw), subject: subject_key(&subject), date_secs }
}

/// `head_of` a vault file, from its first 128 KiB.
pub fn read_head(path: &Path) -> Option<Head> {
    Some(head_of(maildir::read_header_text(path)?.as_bytes()))
}

/// The content the rule compares: the bytes after the header section, CRLF
/// read as LF, trailing whitespace dropped.
pub fn body_of(raw: &[u8]) -> Vec<u8> {
    let rest = &raw[maildir::header_section(raw).len()..];
    let mut out = Vec::with_capacity(rest.len());
    for (i, &b) in rest.iter().enumerate() {
        if b == b'\r' && rest.get(i + 1) == Some(&b'\n') {
            continue;
        }
        out.push(b);
    }
    while out.last().is_some_and(u8::is_ascii_whitespace) {
        out.pop();
    }
    out
}

/// Whether the vault file at `copy` is the message `head`/`body` describe:
/// same Message-ID, same Subject, same content. Never the whole file: headers
/// differ between two copies of one message (Takeout adds X-GM-THRID and
/// X-Gmail-Labels).
pub fn same_as_copy(head: &Head, body: &[u8], copy: &Path) -> bool {
    head.id.is_some()
        && read_head(copy).is_some_and(|c| c.id == head.id && c.subject == head.subject)
        && fs::read(copy).is_ok_and(|raw| body_of(&raw) == body)
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A Subject as the rule compares it: whitespace runs squashed, and the
/// placeholder a server row carries for a message without one
/// (`(No Subject)`, what the fetch writes) read as none, so such a message
/// matches its own row.
fn subject_key(subject: &str) -> String {
    let subject = squash(subject);
    if subject == "(No Subject)" {
        String::new()
    } else {
        subject
    }
}

struct ServerRow {
    message_id: String,
    subject: String,
    date_secs: Option<i64>,
}

/// What the header cache says the server holds in one folder.
#[derive(Default)]
pub struct ServerView {
    by_uid: HashMap<u32, ServerRow>,
    /// Every uid a Message-ID is listed under, in row order: a folder can hold
    /// two messages sharing one (a list copy, a message filed again).
    by_id: HashMap<String, Vec<u32>>,
    /// Uid and size of the dated rows with no Message-ID, by Subject and Date:
    /// all a message without one (a Takeout chat or draft) can be matched by.
    /// Kept apart: the rehome of server uids keys files by the server's id.
    no_id: HashMap<(String, i64), Vec<(u32, Option<u64>)>>,
}

impl ServerView {
    /// From the header cache's rows (`custody::cache::all_headers`). A row
    /// without a uid says nothing here and is skipped; one without a
    /// Message-ID counts only for a message without one.
    pub fn from_headers(rows: &[Value]) -> Self {
        let mut view = Self::default();
        view.extend(rows);
        view
    }

    /// `from_headers` a chunk at a time, for a caller that reads the cache in
    /// pieces.
    pub fn extend(&mut self, rows: &[Value]) {
        let view = self;
        for row in rows {
            let text = |k: &str| row.get(k).and_then(Value::as_str);
            let Some(uid) = row.get("uid").and_then(Value::as_u64).and_then(|u| u32::try_from(u).ok()) else { continue };
            // Rows written by the frontend carry `messageId`; ones serialized
            // from `EmailHeader` carry `message_id`.
            let id = maildir::normalize_message_id(text("messageId").or_else(|| text("message_id")).unwrap_or(""));
            // `messageDate` is the Date header; a row without one has it in `date`.
            let date_secs = text("messageDate").or_else(|| text("date")).and_then(maildir::header_date_secs);
            let subject = subject_key(text("subject").unwrap_or(""));
            if id.is_empty() {
                if let Some(date) = date_secs {
                    view.no_id.entry((subject, date)).or_default().push((uid, row.get("size").and_then(Value::as_u64)));
                }
                continue;
            }
            let uids = view.by_id.entry(id.clone()).or_default();
            if !uids.contains(&uid) {
                uids.push(uid);
            }
            view.by_uid.insert(uid, ServerRow { message_id: id, subject, date_secs });
        }
    }

    /// Rows held: what the view costs in memory.
    pub fn rows(&self) -> usize {
        self.by_uid.len() + self.no_id.values().map(Vec::len).sum::<usize>()
    }

    /// Whether the server lists a message with `head`'s Message-ID, Subject
    /// and Date: the same-message rule when only its header is known. A
    /// message with no Message-ID matches a dated row with none, by Subject
    /// and Date alone.
    ///
    /// Every row under the Message-ID is tested, not only one of them.
    pub fn lists_same(&self, head: &Head) -> bool {
        match &head.id {
            Some(_) => !self.uids_of(head).is_empty(),
            None => head.date_secs.is_some_and(|date| self.no_id.contains_key(&(head.subject.clone(), date))),
        }
    }

    /// The uids of the rows that are `head`'s message by the same rule.
    /// Empty for a message without a Message-ID: its rows keep no uid here.
    pub fn uids_of(&self, head: &Head) -> Vec<u32> {
        let Some(uids) = head.id.as_ref().and_then(|id| self.by_id.get(id)) else { return Vec::new() };
        uids.iter().copied().filter(|v| self.row_matches(*v, head)).collect()
    }

    fn row_matches(&self, uid: u32, head: &Head) -> bool {
        self.by_uid.get(&uid).is_some_and(|row| {
            head.id.as_deref() == Some(row.message_id.as_str())
                && row.subject == head.subject
                && head.date_secs.is_some()
                && row.date_secs == head.date_secs
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Planned {
    /// The file's exact name in `cur/`.
    pub name: String,
    pub uid: u32,
    /// Empty for a message without one.
    pub message_id: String,
    pub twin: Option<Twin>,
}

/// The server's copy of a planned file's message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Twin {
    pub uid: u32,
    /// The vault holds a copy there and its content was compared; else only
    /// what the server lists was.
    pub compared: bool,
}

#[derive(Debug, Default)]
pub struct Plan {
    pub to_import: Vec<Planned>,
    /// Copies of mail the server lists under `twin`: to that uid while the
    /// vault holds nothing there, else aside.
    pub set_aside: Vec<Planned>,
    /// Archived files at a uid the server lists, whose Message-ID was compared.
    pub compared: u32,
    /// Of those, the ones whose Message-ID is not the server's at their uid.
    pub mismatched: u32,
    /// The fence tripped and nothing is planned; the caller warns.
    pub suspicious: bool,
}

/// What a pass would do to `<mailbox_dir>/cur`. Reads only, so it runs
/// outside the mailbox lock; `apply` re-checks every name it acts on.
///
/// Only archived files below the import range at a uid the server lists are
/// read, one bounded header read each; then the archived import copies
/// (`import_twins`), one header read each. `protected` holds uids of mail
/// composed here, never the importer's.
///
/// The fence: a normalization bug on either side would read every file as
/// "not the server's" and move a whole vault. That bug has one signature, no
/// file's Message-ID found anywhere on the server, so with at least
/// `FENCE_MIN` files compared and not one of them confirmed (listed at its
/// own uid or under another), nothing is planned. A folder full of old
/// imports still confirms through its real copies, or through imports of
/// mail the server holds under another uid.
pub fn plan(mailbox_dir: &Path, server: &ServerView, is_graph: bool, protected: &HashSet<u32>) -> Plan {
    plan_above(mailbox_dir, server, is_graph, protected, 0)
}

/// `plan` of the files at uids above `above` alone, for a stamped folder
/// (`read_stamp`): the server gives out uids in order, so an import it
/// had not reached when the folder was stamped only meets a server row at a
/// uid above the stamp's. Below it every file was sorted by an earlier pass.
pub fn plan_above(mailbox_dir: &Path, server: &ServerView, is_graph: bool, protected: &HashSet<u32>, above: u32) -> Plan {
    let mut plan = Plan::default();
    // Maildir files only: a pass renames by file name, and a JMAP record (or
    // its shared blob) is never one to rename. Its uid still counts as taken
    // (`next_import_uid`, `carry_out`'s target check).
    let files = message_store::maildir_paths_at(mailbox_dir);
    let held = Held::new(mailbox_dir, &files);
    let mut uids: Vec<u32> = files.keys().copied().filter(|u| *u > above && !message_store::is_import_uid(*u) && !protected.contains(u)).collect();
    uids.sort_unstable();
    let mut confirmed = 0u32;
    for uid in uids {
        let path = &files[&uid];
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !maildir::carries_archived(&name) {
            continue;
        }
        let Some(row) = server.by_uid.get(&uid) else { continue };
        let Some(head) = read_head(path) else { continue };
        let Some(id) = head.id.clone() else { continue };
        plan.compared += 1;
        // The row read last under the id, as when the index kept one per id.
        let listed_at = server.by_id.get(&id).and_then(|uids| uids.last()).copied();
        // The row's own Message-ID spelled another way: a domain literal keeps
        // its brackets in the raw header and loses them in the envelope.
        let unbracketed = |id: &str| id.replace(['[', ']'], "");
        if id == row.message_id || listed_at == Some(uid) || unbracketed(&id) == unbracketed(&row.message_id) {
            confirmed += 1;
            continue;
        }
        plan.mismatched += 1;
        let mut planned = Planned { name, uid, message_id: id, twin: None };
        match listed_at {
            None => plan.to_import.push(planned),
            Some(v) => {
                confirmed += 1;
                if is_graph {
                    continue;
                }
                if !protected.contains(&v) && same_message(path, &head, v, server, &held) {
                    planned.twin = Some(Twin { uid: v, compared: held.at(v).is_some() });
                    plan.set_aside.push(planned);
                } else {
                    plan.to_import.push(planned);
                }
            }
        }
    }
    plan.set_aside.extend(import_twins(server, is_graph, protected, &held));
    if plan.compared >= FENCE_MIN && confirmed == 0 {
        plan.to_import.clear();
        plan.set_aside.clear();
        plan.suspicious = true;
    }
    plan
}

/// The vault's copies by uid, a JMAP record's blob before a Maildir file. The
/// records are read on the first question, which few folders ask.
struct Held<'a> {
    mailbox_dir: &'a Path,
    files: &'a HashMap<u32, PathBuf>,
    records: OnceCell<HashMap<u32, PathBuf>>,
}

impl<'a> Held<'a> {
    fn new(mailbox_dir: &'a Path, files: &'a HashMap<u32, PathBuf>) -> Self {
        Held { mailbox_dir, files, records: OnceCell::new() }
    }

    fn at(&self, uid: u32) -> Option<&PathBuf> {
        self.records.get_or_init(|| message_store::record_blobs_at(self.mailbox_dir)).get(&uid).or_else(|| self.files.get(&uid))
    }
}

/// The import copies (archived, at an import-range uid) of a message the
/// server lists: the same message as one of the rows under its Message-ID, by
/// `same_message`, or for one without an id, a row without one (`idless_twin`).
/// They are what an upload of an imported mbox leaves behind beside the
/// server's own copy, and saved mail a renumbered folder lists again. Never
/// counted by the fence, which judges files at server uids only; a Graph
/// folder keeps them.
fn import_twins(server: &ServerView, is_graph: bool, protected: &HashSet<u32>, held: &Held) -> Vec<Planned> {
    if is_graph {
        return Vec::new();
    }
    let mut uids: Vec<u32> = held.files.keys().copied().filter(|u| message_store::is_import_uid(*u) && !protected.contains(u)).collect();
    uids.sort_unstable();
    let mut out = Vec::new();
    for uid in uids {
        let path = &held.files[&uid];
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !maildir::carries_archived(&name) {
            continue;
        }
        let Some(head) = read_head(path) else { continue };
        let twin = match head.id {
            Some(_) => {
                let mut twins = server.uids_of(&head);
                // A copy the vault holds already before a free uid.
                twins.sort_by_key(|v| held.at(*v).is_none());
                twins.into_iter().find(|v| !protected.contains(v) && same_message(path, &head, *v, server, held))
            }
            None => idless_twin(path, &head, server, protected, held),
        };
        if twin.is_some() {
            let twin = twin.map(|uid| Twin { uid, compared: held.at(uid).is_some() });
            out.push(Planned { name, uid, message_id: head.id.unwrap_or_default(), twin });
        }
    }
    out
}

/// The uid of the server's copy of a message without a Message-ID: a row at
/// its Subject and Date whose vault copy has the same content, or with no
/// vault copy there, whose size is the file's to the byte.
fn idless_twin(path: &Path, head: &Head, server: &ServerView, protected: &HashSet<u32>, held: &Held) -> Option<u32> {
    let rows = server.no_id.get(&(head.subject.clone(), head.date_secs?))?;
    let size = fs::metadata(path).ok()?.len();
    let mut body = None;
    let mut free = None;
    for (v, listed) in rows.iter().filter(|(v, _)| !protected.contains(v)) {
        let Some(copy) = held.at(*v) else {
            free = free.or_else(|| (*listed == Some(size)).then_some(*v));
            continue;
        };
        if read_head(copy).as_ref() != Some(head) {
            continue;
        }
        let body = body.get_or_insert_with(|| fs::read(path).map(|raw| body_of(&raw)).ok());
        if body.is_some() && *body == fs::read(copy).ok().map(|raw| body_of(&raw)) {
            return Some(*v);
        }
    }
    free
}

/// A plan of the import copies alone (`import_twins`), for a folder whose
/// server-range files were sorted for good by an earlier pass.
pub fn plan_import_twins(mailbox_dir: &Path, server: &ServerView, is_graph: bool, protected: &HashSet<u32>) -> Plan {
    let files = message_store::maildir_paths_at(mailbox_dir);
    Plan { set_aside: import_twins(server, is_graph, protected, &Held::new(mailbox_dir, &files)), ..Default::default() }
}

/// Whether the file at `path` is the message the server lists under `v`:
/// same Message-ID (the caller's lookup), same Subject, same content. The
/// content is compared with the vault's own copy at `v`; another message
/// there never counts.
///
/// Without a copy only the server's header is known, so Subject and
/// Date stand in for the content: two messages sharing a Message-ID, a
/// Subject and a Date but not a body read as the same one. Telling them apart
/// would take downloading V.
fn same_message(path: &Path, head: &Head, v: u32, server: &ServerView, held: &Held) -> bool {
    match held.at(v) {
        Some(copy) => fs::read(path).is_ok_and(|raw| same_as_copy(head, &body_of(&raw), copy)),
        None => server.row_matches(v, head),
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// `(from, to)`: files moved into the import range.
    pub moved: Vec<(u32, u32)>,
    /// Uids set aside in `orphaned/`.
    pub set_aside: Vec<u32>,
    /// Planned names gone by the time the lock was held: not a full pass.
    pub skipped: u32,
    pub errors: u32,
}

impl Report {
    /// Adds what another part of the same pass (a chunk) did.
    pub fn absorb(&mut self, other: Report) {
        self.moved.extend(other.moved);
        self.set_aside.extend(other.set_aside);
        self.skipped += other.skipped;
        self.errors += other.errors;
    }
}

/// One step of a pass, as `record` wrote it into the ledger: the file `name`
/// at `uid` moves to `to`, or with `to` empty is set aside. `twin`: the uid of
/// the copy that stays in its place, and has to be saved first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub name: String,
    pub uid: u32,
    pub to: Option<u32>,
    pub twin: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct LedgerEntry {
    from: u32,
    /// `None`: set aside.
    to: Option<u32>,
    #[serde(rename = "messageId")]
    message_id: String,
}

/// No ledger reads as empty; one that cannot be parsed is an error, so a pass
/// never writes a new one over entries it could not read.
fn read_ledger(mailbox_dir: &Path) -> Result<Vec<LedgerEntry>, String> {
    match fs::read(mailbox_dir.join(LEDGER_FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{LEDGER_FILE} unreadable: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{LEDGER_FILE} unreadable: {e}")),
    }
}

/// Carry out `plan` on `<mailbox_dir>/cur` in one go: `record`, then
/// `carry_out` of every step. The caller holds the mailbox lock. A caller
/// with many steps runs the two halves itself, `carry_out` a chunk per hold.
pub fn apply(mailbox_dir: &Path, plan: &Plan) -> Result<Report, String> {
    let (steps, skipped) = record(mailbox_dir, plan)?;
    let mut report = carry_out(mailbox_dir, &steps);
    report.skipped += skipped;
    Ok(report)
}

/// The first half of a pass: the steps `plan` still has to take, written to
/// the ledger at once, before any file moves, and the count of planned names
/// already gone (renamed, deleted since the plan). A move takes the next uid
/// of the import range this folder has not used, in `cur/` or in the ledger,
/// and keeps the file's flags. The caller holds the mailbox lock.
///
/// A pass cut short after this leaves entries whose files never moved, which
/// `replay` completes: the ledger is written once per pass, never per chunk.
pub fn record(mailbox_dir: &Path, plan: &Plan) -> Result<(Vec<Step>, u32), String> {
    let cur = message_store::maildir_messages_dir(mailbox_dir);
    let still_there = |p: &&Planned| cur.join(&p.name).is_file();
    let moves: Vec<&Planned> = plan.to_import.iter().filter(still_there).collect();
    let asides: Vec<&Planned> = plan.set_aside.iter().filter(still_there).collect();
    let skipped = (plan.to_import.len() + plan.set_aside.len() - moves.len() - asides.len()) as u32;
    if moves.is_empty() && asides.is_empty() {
        return Ok((Vec::new(), skipped));
    }
    let mut ledger = read_ledger(mailbox_dir)?;
    let mut steps = Vec::with_capacity(moves.len() + asides.len());
    if !moves.is_empty() {
        // A full listing of `cur/`: only a pass that moves anything needs it.
        let mut next = next_import_uid(mailbox_dir, &ledger);
        for p in &moves {
            let to = next.ok_or("The import uid range is full")?;
            next = to.checked_add(1);
            ledger.push(LedgerEntry { from: p.uid, to: Some(to), message_id: p.message_id.clone() });
            steps.push(Step { name: p.name.clone(), uid: p.uid, to: Some(to), twin: None });
        }
    }
    if !asides.is_empty() {
        let mut held = message_store::raw_paths_at(mailbox_dir);
        moves.iter().for_each(|p| _ = held.remove(&p.uid));
        for p in &asides {
            let Some(twin) = p.twin else { continue };
            let src = cur.join(&p.name);
            let to = match held.get(&twin.uid) {
                // Came since the plan, or is an earlier step's.
                Some(copy) if !twin.compared && !same_body(&src, copy) => continue,
                Some(_) => None,
                None => {
                    held.insert(twin.uid, src);
                    Some(twin.uid)
                }
            };
            ledger.push(LedgerEntry { from: p.uid, to, message_id: p.message_id.clone() });
            steps.push(Step { name: p.name.clone(), uid: p.uid, to, twin: Some(twin.uid) });
        }
        if steps.is_empty() {
            return Ok((steps, skipped));
        }
    }
    let json = serde_json::to_vec(&ledger).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&mailbox_dir.join(LEDGER_FILE), &json).map_err(|e| format!("Failed to write {LEDGER_FILE}: {e}"))?;
    Ok((steps, skipped))
}

/// Add `(from, to, message_id)` entries to the folder's ledger, for a pass
/// that renumbers files itself (`transport_switch`): `replay` then carries the
/// same moves to the backup folder. Written before any file moves, like
/// `record`.
pub(crate) fn append_entries(mailbox_dir: &Path, entries: &[(u32, Option<u32>, String)]) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut ledger = read_ledger(mailbox_dir)?;
    ledger.extend(entries.iter().map(|(from, to, id)| LedgerEntry { from: *from, to: *to, message_id: id.clone() }));
    let json = serde_json::to_vec(&ledger).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&mailbox_dir.join(LEDGER_FILE), &json).map_err(|e| format!("Failed to write {LEDGER_FILE}: {e}"))
}

/// One past every import-range uid in `cur/` and in the folder's ledger: the
/// first a pass that moves files into the range may hand out.
pub(crate) fn next_free_import_uid(mailbox_dir: &Path) -> Result<Option<u32>, String> {
    Ok(next_import_uid(mailbox_dir, &read_ledger(mailbox_dir)?))
}

/// The second half: the renames of `steps`, all of `record`'s or one chunk
/// of them, under the mailbox lock the caller holds. It writes no ledger. A
/// name gone since `record` is skipped. A move whose target uid another
/// writer took between chunks is set aside instead, never written over or
/// doubled: the ledger names it either way, and `replay` sets aside whatever
/// still sits at a recorded uid.
pub fn carry_out(mailbox_dir: &Path, steps: &[Step]) -> Report {
    let mut report = Report::default();
    let cur = message_store::maildir_messages_dir(mailbox_dir);
    // Read once per call, and only when a step asks.
    let mut held: Option<HashMap<u32, PathBuf>> = None;
    for step in steps {
        let src = cur.join(&step.name);
        if !src.is_file() {
            report.skipped += 1;
            continue;
        }
        let held = held.get_or_insert_with(|| message_store::raw_paths_at(mailbox_dir));
        let target = step.to.filter(|to| !held.contains_key(to));
        if let (None, Some(twin)) = (target, step.twin) {
            // The copy that stays was fetched since `record`, or deleted.
            if held.get(&twin).is_none_or(|copy| step.to.is_some() && !same_body(&src, copy)) {
                report.skipped += 1;
                continue;
            }
            if let Err(e) = save_copy(mailbox_dir, held, twin) {
                warn!("import_rehome: {} not set aside: {}", step.name, e);
                report.errors += 1;
                continue;
            }
        }
        let result = match target {
            Some(to) => fs::rename(&src, cur.join(maildir::with_uid(&step.name, to))).map_err(|e| e.to_string()),
            None => set_aside(mailbox_dir, &src, &step.name),
        };
        match result {
            Ok(()) => {
                held.remove(&step.uid);
                move_decrypted(mailbox_dir, step.uid, target);
                match target {
                    Some(to) => {
                        held.insert(to, cur.join(maildir::with_uid(&step.name, to)));
                        report.moved.push((step.uid, to));
                    }
                    None => report.set_aside.push(step.uid),
                }
            }
            Err(e) => {
                warn!("import_rehome: {} of {} failed: {}", if target.is_some() { "move" } else { "set aside" }, step.name, e);
                report.errors += 1;
            }
        }
    }
    report
}

fn same_body(a: &Path, b: &Path) -> bool {
    matches!((fs::read(a), fs::read(b)), (Ok(a), Ok(b)) if body_of(&a) == body_of(&b))
}

/// The vault's copy at `uid` is saved mail from here on, if it was only a
/// cached one: a saved copy of the same message is about to go.
fn save_copy(mailbox_dir: &Path, held: &mut HashMap<u32, PathBuf>, uid: u32) -> Result<(), String> {
    let path = match held.get(&uid) {
        Some(path) if path.file_name().is_some_and(|n| maildir::vault_filename_uid(&n.to_string_lossy()) == Some(uid)) => path.clone(),
        // A blob: its record has the flags.
        _ => message_store::held_path(mailbox_dir, uid).ok_or("the copy that stays is gone")?,
    };
    let archived = |flags: &[String]| flags.iter().any(|f| f == "archived");
    let renamed = message_store::set_flags_at(&path, uid, |flags| {
        let add = (!archived(flags)).then(|| "archived".to_string());
        flags.iter().cloned().chain(add).collect()
    })?;
    if let Some(name) = renamed.filter(|_| !message_store::is_record_path(&path)) {
        held.insert(uid, path.with_file_name(name));
    }
    Ok(())
}

/// One past every import-range uid in `cur/` and in the ledger (moved to, or
/// set aside from), or the range's first uid (`message_store::next_import_uid`).
/// `None` once the range is full.
fn next_import_uid(mailbox_dir: &Path, ledger: &[LedgerEntry]) -> Option<u32> {
    let in_cur = message_store::raw_paths_at(mailbox_dir).into_keys();
    message_store::next_import_uid(in_cur.chain(ledger_import_uids(ledger)))
}

/// Every import-range uid the ledger names, as a target or as a copy set
/// aside from it: none of them may be handed out again, or `replay` would
/// act on the new file at that uid.
fn ledger_import_uids(ledger: &[LedgerEntry]) -> impl Iterator<Item = u32> + '_ {
    ledger.iter().flat_map(|e| [Some(e.from), e.to]).flatten().filter(|u| message_store::is_import_uid(*u))
}

/// The highest import-range uid the folder's ledger names, for an importer
/// seeding its own allocator (`None`: no ledger, none named, or unreadable).
pub fn highest_recorded_import_uid(mailbox_dir: &Path) -> Option<u32> {
    ledger_import_uids(&read_ledger(mailbox_dir).ok()?).max()
}

fn set_aside(mailbox_dir: &Path, path: &Path, name: &str) -> Result<(), String> {
    let orphan_dir = mailbox_dir.join(ORPHAN_DIR);
    fs::create_dir_all(&orphan_dir).map_err(|e| e.to_string())?;
    let to = maildir::free_orphan_path(&orphan_dir, name);
    fs::rename(path, &to).map_err(|e| e.to_string())?;
    drive::renamed(path, &to)
}

/// An OpenPGP message's decrypted copy follows its file: renamed with a move,
/// into `orphaned/.decrypted/` with a set-aside. Left behind, it would open as
/// the body of whatever message lands on the old uid next.
pub(crate) fn move_decrypted(mailbox_dir: &Path, from: u32, to: Option<u32>) {
    let dir = mailbox_dir.join(DECRYPTED_DIR);
    let src = dir.join(format!("{from}.eml"));
    if !src.exists() {
        return;
    }
    let dst = match to {
        Some(to) => dir.join(format!("{to}.eml")),
        None => {
            let aside = mailbox_dir.join(ORPHAN_DIR).join(DECRYPTED_DIR);
            if let Err(e) = fs::create_dir_all(&aside) {
                warn!("import_rehome: {:?}: {}", aside, e);
                return;
            }
            maildir::free_orphan_path(&aside, &format!("{from}.eml"))
        }
    };
    if let Err(e) = fs::rename(&src, &dst) {
        warn!("import_rehome: {:?} -> {:?}: {}", src, dst, e);
    }
}

/// Apply the vault folder's ledger to both copies of the folder, the vault's
/// and the backup folder's: a file at an entry's `from` that still carries its
/// Message-ID moves to `to` when that uid is free there, else is set aside.
/// The backup's pre-sync copies by uid both ways outside the mailbox lock, so
/// a folder the vault already re-homed gets U back from the backup folder
/// unless this runs first. Returns whether it changed the vault's `cur/`.
///
/// Costs a missing-file open when the folder has no ledger, and one header
/// read per entry whose `from` a side still holds.
pub fn replay_at(vault_mailbox_dir: &Path, mirror_root: &Path, mirror_mailbox_dir: &Path) -> bool {
    let ledger = match read_ledger(vault_mailbox_dir) {
        Ok(ledger) if !ledger.is_empty() => ledger,
        Ok(_) => return false,
        Err(e) => {
            warn!("import_rehome: replay skipped for {:?}: {}", vault_mailbox_dir, e);
            return false;
        }
    };
    let vault_cur = message_store::maildir_messages_dir(vault_mailbox_dir);
    let vault_touched = replay_into(vault_mailbox_dir, &vault_cur, &mut message_store::maildir_paths_at(vault_mailbox_dir), &ledger);
    // The local replay has completed. Each mirror ledger entry is a bounded
    // external unit with no local registry/custody/gate scope held.
    if let Ok(handle) = crate::mirror_mutation::MirrorRoot::resolve(mirror_root) {
      if let Ok(dir) = handle.rebase(mirror_root, mirror_mailbox_dir) {
        let cur = maildir::mirror_cur_in(&dir);
        let mut files = HashMap::new();
        let mut next = None;
        for entry in &ledger {
            if let Err(e) = handle.mutate_versioned(&cur, |_, revision| {
                if next != Some(revision) { files = maildir::mirror_file_map(&cur); }
                next = Some(revision.wrapping_add(1));
                replay_into(&dir, &cur, &mut files, std::slice::from_ref(entry));

            }) { warn!("import_rehome: mirror replay skipped: {}", e); }
        }
      }
    }
    vault_touched
}

#[cfg(test)]
fn replay(vault_mailbox_dir: &Path, mirror_mailbox_dir: &Path) -> bool {
    replay_at(vault_mailbox_dir, mirror_mailbox_dir, mirror_mailbox_dir)
}

/// `replay` onto one side: `files` lists `cur`, the message directory inside
/// `mailbox_dir`.
fn replay_into(mailbox_dir: &Path, cur: &Path, files: &mut HashMap<u32, PathBuf>, ledger: &[LedgerEntry]) -> bool {
    let mut changed = false;
    for entry in ledger {
        let Some(path) = files.get(&entry.from).cloned() else { continue };
        // Without a Message-ID the number names it: one of the import range is
        // never given out twice.
        let idless = entry.message_id.is_empty() && message_store::is_import_uid(entry.from);
        if !idless && !drive::has_id(&path, &entry.message_id) {
            continue;
        }
        // Another message took the server's number since: a local copy stays.
        let taken = entry.to.filter(|to| message_store::is_import_uid(entry.from) && !message_store::is_import_uid(*to)).and_then(|to| files.get(&to));
        if taken.is_some_and(|other| !drive::is_encrypted(&path) && !drive::is_encrypted(other) && !same_body(&path, other)) {
            continue;
        }
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        // The uid is the name's leading digits under either side's rule.
        let target = entry
            .to
            .filter(|to| !files.contains_key(to))
            .and_then(|to| name.strip_prefix(&entry.from.to_string()).map(|rest| (to, cur.join(format!("{to}{rest}")))));
        let result = match &target {
            Some((_, dst)) => fs::rename(&path, dst).map_err(|e| e.to_string()).and_then(|()| drive::renamed(&path, dst)),
            None => set_aside(mailbox_dir, &path, &name),
        };
        match result {
            Ok(()) => {
                files.remove(&entry.from);
                let to = target.map(|(to, dst)| {
                    files.insert(to, dst);
                    to
                });
                move_decrypted(mailbox_dir, entry.from, to);
                changed = true;
            }
            Err(e) => warn!("import_rehome: replay of {:?} failed: {}", path, e),
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::maildir::{IMPORT_UID_BASE, INFO_PREFIX};
    use serde_json::json;

    const DATE: &str = "Mon, 1 Jan 2024 10:00:00 +0000";

    fn eml(id: &str, subject: &str, date: &str, extra: &str, body: &str) -> String {
        format!("Message-ID: {id}\r\nSubject: {subject}\r\nDate: {date}\r\n{extra}\r\n{body}\r\n")
    }

    fn name(uid: u32, flags: &str) -> String {
        format!("{uid}{INFO_PREFIX}{flags}.eml")
    }

    fn put(mailbox: &Path, uid: u32, flags: &str, content: &str) -> PathBuf {
        let cur = mailbox.join("cur");
        fs::create_dir_all(&cur).unwrap();
        let path = cur.join(name(uid, flags));
        fs::write(&path, content).unwrap();
        path
    }

    fn row(uid: u32, id: &str, subject: &str, date: &str) -> Value {
        json!({"uid": uid, "messageId": id, "subject": subject, "messageDate": date})
    }

    fn view(rows: &[Value]) -> ServerView {
        ServerView::from_headers(rows)
    }

    fn cur_uids(mailbox: &Path) -> Vec<u32> {
        let mut uids: Vec<u32> = maildir::uid_file_map(&mailbox.join("cur")).into_keys().collect();
        uids.sort_unstable();
        uids
    }

    fn run(mailbox: &Path, server: &ServerView, is_graph: bool) -> (Plan, Report) {
        let plan = plan(mailbox, server, is_graph, &HashSet::new());
        let report = apply(mailbox, &plan).unwrap();
        (plan, report)
    }

    /// A message with no Message-ID (a Takeout chat or draft) has only its
    /// Subject and Date to go by, and matches only a row with no id either: a
    /// row carrying an id names some other message. No Date, no match.
    #[test]
    fn a_message_without_an_id_matches_an_idless_row_by_subject_and_date() {
        let chat = head_of(b"Subject: Chat with  Ann\r\nDate: Mon, 1 Jan 2024 10:00:00 +0000\r\n\r\nhi");
        let idless = |date: &str| json!({"uid": 3, "subject": "Chat with Ann", "messageDate": date});
        assert!(view(&[idless(DATE)]).lists_same(&chat));
        assert!(!view(&[idless("Mon, 1 Jan 2024 10:00:01 +0000")]).lists_same(&chat), "another second, another chat");
        assert!(!view(&[row(3, "<c@x>", "Chat with Ann", DATE)]).lists_same(&chat), "a row with an id is another message");
        let undated = head_of(b"Subject: Chat with Ann\r\n\r\nhi");
        assert!(!view(&[json!({"uid": 3, "subject": "Chat with Ann"})]).lists_same(&undated));
        // The rehome plan never sees such a row: it keys files by the server's id.
        assert!(view(&[idless(DATE)]).by_uid.is_empty());
    }

    /// Two server rows can share a Message-ID (a list copy under another
    /// Subject, a message filed again): each is tested, whichever row was
    /// read last.
    #[test]
    fn every_row_under_one_message_id_is_compared() {
        let one = head_of(eml("<n@x>", "One", DATE, "", "body").as_bytes());
        let other = head_of(eml("<n@x>", "Another subject", DATE, "", "body").as_bytes());
        for rows in [
            [row(5, "<n@x>", "One", DATE), row(6, "<n@x>", "Another subject", DATE)],
            [row(6, "<n@x>", "Another subject", DATE), row(5, "<n@x>", "One", DATE)],
        ] {
            let v = view(&rows);
            assert!(v.lists_same(&one) && v.lists_same(&other), "{rows:?}");
            assert_eq!((v.uids_of(&one), v.uids_of(&other)), (vec![5], vec![6]));
        }
        let third = head_of(eml("<n@x>", "A third", DATE, "", "body").as_bytes());
        assert!(!view(&[row(5, "<n@x>", "One", DATE)]).lists_same(&third), "the rule is unchanged");
    }

    /// The file's Subject is decoded the way the server's rows are
    /// (`mime::decode_rfc2047`), so an encoded word that touches plain text,
    /// which mailparse leaves raw, still compares equal; and a message without
    /// a Subject matches the `(No Subject)` a fetched row carries for it.
    #[test]
    fn a_subject_reads_the_same_from_the_file_and_from_the_server() {
        let raw_subject = "=?utf-8?Q?Dovan=C4=97l=C4=97_?=naujagimiui";
        let head = head_of(eml("<d@x>", raw_subject, DATE, "", "body").as_bytes());
        let decoded = crate::mime::decode_rfc2047(raw_subject.as_bytes());
        assert_eq!(head.subject, decoded);
        assert!(!head.subject.contains("=?"), "{}", head.subject);
        assert!(view(&[row(5, "<d@x>", &decoded, DATE)]).lists_same(&head));

        let bare = head_of(format!("Message-ID: <e@x>\r\nDate: {DATE}\r\n\r\nbody\r\n").as_bytes());
        assert_eq!(bare.subject, "");
        assert!(view(&[row(5, "<e@x>", "(No Subject)", DATE)]).lists_same(&bare));
    }

    #[test]
    fn a_view_read_in_chunks_is_the_view_read_at_once() {
        let rows = [row(5, "<a@x>", "A", DATE), row(6, "<b@x>", "B", DATE), json!({"uid": 7, "subject": "Chat", "messageDate": DATE})];
        let mut chunked = ServerView::default();
        chunked.extend(&rows[..2]);
        chunked.extend(&rows[2..]);
        assert_eq!((chunked.rows(), view(&rows).rows()), (3, 3));
        let b = head_of(eml("<b@x>", "B", DATE, "", "body").as_bytes());
        assert!(chunked.lists_same(&b));
    }

    #[test]
    fn a_bracketed_id_in_the_file_matches_a_bare_one_on_the_server() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<A@x>", "Hi", DATE, "", "body"));
        let p = plan(t.path(), &view(&[row(5, "A@x", "Hi", DATE)]), false, &HashSet::new());
        assert_eq!((p.compared, p.mismatched), (1, 0));
        assert!(p.to_import.is_empty() && p.set_aside.is_empty());
    }

    #[test]
    fn a_clean_mailbox_moves_nothing_and_counts_what_it_compared() {
        let t = tempfile::tempdir().unwrap();
        let mut rows = Vec::new();
        for uid in 1..=3 {
            put(t.path(), uid, "AS", &eml(&format!("<m{uid}@x>"), "Hi", DATE, "", "body"));
            rows.push(row(uid, &format!("<m{uid}@x>"), "Hi", DATE));
        }
        let (p, r) = run(t.path(), &view(&rows), false);
        assert_eq!((p.compared, p.mismatched), (3, 0));
        assert!(r.moved.is_empty() && r.set_aside.is_empty());
        assert_eq!(cur_uids(t.path()), vec![1, 2, 3]);
        assert!(!t.path().join(LEDGER_FILE).exists(), "a pass that moved nothing writes no ledger");
    }

    #[test]
    fn an_unknown_id_at_a_server_uid_moves_into_the_import_range_with_its_flags() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "AS", &eml("<import@x>", "Old", DATE, "", "imported"));
        let (_, r) = run(t.path(), &view(&[row(5, "<server@x>", "Real", DATE)]), false);
        assert_eq!(r.moved, vec![(5, IMPORT_UID_BASE)]);
        assert!(t.path().join("cur").join(name(IMPORT_UID_BASE, "AS")).is_file(), "flags kept");

        // A later pass continues after it.
        put(t.path(), 6, "A", &eml("<import2@x>", "Old", DATE, "", "imported 2"));
        let (_, r) = run(t.path(), &view(&[row(5, "<server@x>", "Real", DATE), row(6, "<server6@x>", "Real", DATE)]), false);
        assert_eq!(r.moved, vec![(6, IMPORT_UID_BASE + 1)]);
        assert_eq!(read_ledger(t.path()).unwrap().len(), 2, "the ledger is cumulative");
    }

    #[test]
    fn a_copy_of_server_mail_with_a_matching_vault_copy_is_set_aside_not_deleted() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<dup@x>", "Hi", DATE, "X-Gmail-Labels: Inbox\r\nX-GM-THRID: 1\r\n", "same body"));
        put(t.path(), 9, "S", &eml("<dup@x>", "Hi", DATE, "Received: by mx\r\n", "same body\r\n\r\n"));
        let server = view(&[row(5, "<other@x>", "Other", DATE), row(9, "<dup@x>", "Hi", DATE)]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!(r.set_aside, vec![5]);
        assert_eq!(cur_uids(t.path()), vec![9]);
        assert!(t.path().join("cur").join(name(9, "AS")).is_file(), "the cached copy takes over being saved");
        assert!(t.path().join(ORPHAN_DIR).join(name(5, "A")).is_file(), "set aside, still on disk");
    }

    #[test]
    fn a_copy_whose_body_differs_from_the_vault_copy_moves_into_the_import_range() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<dup@x>", "Hi", DATE, "", "one body"));
        put(t.path(), 9, "S", &eml("<dup@x>", "Hi", DATE, "", "another body"));
        let server = view(&[row(5, "<other@x>", "Other", DATE), row(9, "<dup@x>", "Hi", DATE)]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!(r.moved, vec![(5, IMPORT_UID_BASE)]);
        assert!(r.set_aside.is_empty());
    }

    #[test]
    fn without_a_vault_copy_subject_and_date_stand_in_for_the_content() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<same@x>", "Hi", DATE, "", "body"));
        put(t.path(), 6, "A", &eml("<later@x>", "Hi", "Tue, 2 Jan 2024 10:00:00 +0000", "", "body"));
        // The server's subject is decoded; the file's may be RFC 2047.
        put(t.path(), 7, "A", &eml("<enc@x>", "=?UTF-8?B?R3LDvMOfZQ==?=", DATE, "", "body"));
        let server = view(&[
            row(5, "<s5@x>", "S", DATE),
            row(6, "<s6@x>", "S", DATE),
            row(7, "<s7@x>", "S", DATE),
            row(20, "<same@x>", "Hi", DATE),
            row(21, "<later@x>", "Hi", DATE),
            row(22, "<enc@x>", "Grüße", DATE),
        ]);
        let (_, r) = run(t.path(), &server, false);
        assert!(r.set_aside.is_empty());
        assert_eq!(r.moved, vec![(6, IMPORT_UID_BASE), (5, 20), (7, 22)], "a different Date is a different message");
    }

    #[test]
    fn an_outlook_folder_leaves_a_copy_of_server_mail_where_it_is() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<dup@x>", "Hi", DATE, "", "body"));
        let server = view(&[row(5, "<other@x>", "Other", DATE), row(20, "<dup@x>", "Hi", DATE)]);
        let (p, r) = run(t.path(), &server, true);
        assert_eq!(p.mismatched, 1);
        assert!(r.moved.is_empty() && r.set_aside.is_empty());
        assert_eq!(cur_uids(t.path()), vec![5]);
    }

    #[test]
    fn no_message_id_no_server_row_no_archived_flag_or_a_protected_uid_is_left() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 1, "A", "Subject: no id\r\n\r\nbody\r\n");
        put(t.path(), 2, "A", &eml("<unknown@x>", "Hi", DATE, "", "body"));
        put(t.path(), 3, "S", &eml("<cache@x>", "Hi", DATE, "", "body"));
        put(t.path(), 4, "A", &eml("<draft@x>", "Hi", DATE, "", "body"));
        let server = view(&[row(1, "<s1@x>", "S", DATE), row(3, "<s3@x>", "S", DATE), row(4, "<s4@x>", "S", DATE)]);
        let p = plan(t.path(), &server, false, &HashSet::from([4]));
        assert!(p.to_import.is_empty() && p.set_aside.is_empty(), "{p:?}");
        assert_eq!(p.compared, 0);
    }

    #[test]
    fn the_fence_moves_nothing_when_no_file_is_found_on_the_server() {
        let t = tempfile::tempdir().unwrap();
        let mut rows = Vec::new();
        for uid in 1..=10 {
            put(t.path(), uid, "A", &eml(&format!("<file{uid}@x>"), "Hi", DATE, "", "body"));
            rows.push(row(uid, &format!("<server{uid}@x>"), "Hi", DATE));
        }
        let (p, r) = run(t.path(), &view(&rows), false);
        assert!(p.suspicious);
        assert_eq!((p.compared, p.mismatched), (10, 10));
        assert!(r.moved.is_empty() && r.set_aside.is_empty());
        assert_eq!(cur_uids(t.path()).len(), 10);
    }

    /// The folder this repair is for: a few real copies among many more old
    /// imports. More than half mismatch, which is not the fence's signature.
    #[test]
    fn a_folder_mostly_of_old_imports_is_repaired() {
        let t = tempfile::tempdir().unwrap();
        let mut rows = Vec::new();
        for uid in 1..=2 {
            put(t.path(), uid, "AS", &eml(&format!("<real{uid}@x>"), "Hi", DATE, "", "body"));
            rows.push(row(uid, &format!("<real{uid}@x>"), "Hi", DATE));
        }
        for uid in 3..=14 {
            put(t.path(), uid, "A", &eml(&format!("<import{uid}@x>"), "Hi", DATE, "", "body"));
            rows.push(row(uid, &format!("<server{uid}@x>"), "Hi", DATE));
        }
        let (p, r) = run(t.path(), &view(&rows), false);
        assert!(!p.suspicious);
        assert_eq!(r.moved.len(), 12);
        assert_eq!(cur_uids(t.path())[..2], [1, 2]);
    }

    #[test]
    fn a_decrypted_copy_moves_with_its_file() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<import@x>", "Old", DATE, "", "body"));
        put(t.path(), 6, "A", &eml("<dup@x>", "Hi", DATE, "", "body"));
        put(t.path(), 20, "A", &eml("<dup@x>", "Hi", DATE, "", "body"));
        let dec = t.path().join(DECRYPTED_DIR);
        fs::create_dir_all(&dec).unwrap();
        fs::write(dec.join("5.eml"), "plain 5").unwrap();
        fs::write(dec.join("6.eml"), "plain 6").unwrap();
        let server = view(&[row(5, "<s5@x>", "S", DATE), row(6, "<s6@x>", "S", DATE), row(20, "<dup@x>", "Hi", DATE)]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!((r.moved.clone(), r.set_aside.clone()), (vec![(5, IMPORT_UID_BASE)], vec![6]));
        assert_eq!(fs::read_to_string(dec.join(format!("{IMPORT_UID_BASE}.eml"))).unwrap(), "plain 5");
        assert!(!dec.join("5.eml").exists() && !dec.join("6.eml").exists());
        assert_eq!(fs::read_to_string(t.path().join(ORPHAN_DIR).join(DECRYPTED_DIR).join("6.eml")).unwrap(), "plain 6");
        assert_eq!(maildir::orphan_stats(t.path()).count, 1, "the decrypted copy is not counted as orphaned mail");
    }

    #[test]
    fn a_name_renamed_since_the_plan_is_skipped() {
        let t = tempfile::tempdir().unwrap();
        let path = put(t.path(), 5, "A", &eml("<import@x>", "Old", DATE, "", "body"));
        let p = plan(t.path(), &view(&[row(5, "<s@x>", "S", DATE)]), false, &HashSet::new());
        fs::rename(&path, t.path().join("cur").join(name(5, "AS"))).unwrap();
        let r = apply(t.path(), &p).unwrap();
        assert!(r.moved.is_empty());
        assert_eq!(r.skipped, 1);
        assert!(!t.path().join(LEDGER_FILE).exists());
    }

    #[test]
    fn replay_carries_the_vault_moves_to_the_backup_folder_and_back() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let content = eml("<import@x>", "Old", DATE, "", "body");
        put(vault.path(), 5, "A", &content);
        put(mirror.path(), 5, "A", &content);
        let (_, r) = run(vault.path(), &view(&[row(5, "<s@x>", "S", DATE)]), false);
        let b = IMPORT_UID_BASE;
        assert_eq!(r.moved, vec![(5, b)]);

        assert!(!replay(vault.path(), mirror.path()), "the vault already holds B");
        assert_eq!(cur_uids(mirror.path()), vec![b]);

        // The pre-sync restored U into the vault anyway: moved again, and with
        // B taken, set aside.
        put(vault.path(), 5, "A", &content);
        assert!(replay(vault.path(), mirror.path()));
        assert_eq!(cur_uids(vault.path()), vec![b]);
        assert!(vault.path().join(ORPHAN_DIR).join(name(5, "A")).is_file());

        // With B free, U goes to B.
        fs::remove_file(vault.path().join("cur").join(name(b, "A"))).unwrap();
        put(vault.path(), 5, "A", &content);
        assert!(replay(vault.path(), mirror.path()));
        assert_eq!(cur_uids(vault.path()), vec![b]);
    }

    #[test]
    fn replay_leaves_the_real_message_that_later_took_the_uid() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        put(vault.path(), 5, "A", &eml("<import@x>", "Old", DATE, "", "body"));
        run(vault.path(), &view(&[row(5, "<s@x>", "S", DATE)]), false);
        put(vault.path(), 5, "A", &eml("<s@x>", "S", DATE, "", "the server's own"));
        put(mirror.path(), 5, "A", &eml("<s@x>", "S", DATE, "", "the server's own"));
        assert!(!replay(vault.path(), mirror.path()));
        assert_eq!(cur_uids(vault.path()), vec![5, IMPORT_UID_BASE]);
        assert_eq!(cur_uids(mirror.path()), vec![5]);
    }

    #[test]
    fn replay_without_a_ledger_reads_nothing() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        put(vault.path(), 5, "A", &eml("<a@x>", "S", DATE, "", "body"));
        put(mirror.path(), 5, "A", &eml("<a@x>", "S", DATE, "", "body"));
        let before = maildir::READ_MESSAGE_ID_CALLS.with(|c| c.get());
        assert!(!replay(vault.path(), mirror.path()));
        assert_eq!(maildir::READ_MESSAGE_ID_CALLS.with(|c| c.get()), before);
    }

    // ---- import copies of mail the server now lists (an mbox imported, then uploaded) ----

    const B: u32 = IMPORT_UID_BASE;

    /// The import copy at B and the upload's copy at the server's uid 9 are one
    /// message (same Message-ID, Subject and body; the headers may differ):
    /// the import copy is set aside, through the ledger, and the server's stays.
    #[test]
    fn an_import_copy_of_a_server_message_with_the_same_body_is_set_aside() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &eml("<m@x>", "Hi", DATE, "X-Gmail-Labels: Inbox\r\n", "the body"));
        put(t.path(), 9, "AS", &eml("<m@x>", "Hi", DATE, "", "the body\r\n"));
        let server = view(&[row(9, "<m@x>", "Hi", DATE)]);
        let (p, r) = run(t.path(), &server, false);
        assert_eq!(p.set_aside.iter().map(|s| s.uid).collect::<Vec<_>>(), vec![B]);
        assert_eq!((p.compared, p.mismatched, p.suspicious), (1, 0, false), "only the server-range copy is compared");
        assert_eq!(r.set_aside, vec![B]);
        assert_eq!(cur_uids(t.path()), vec![9]);
        assert!(t.path().join(ORPHAN_DIR).join(name(B, "A")).is_file(), "set aside, still on disk");
        assert_eq!(read_ledger(t.path()).unwrap(), vec![LedgerEntry { from: B, to: None, message_id: "m@x".into() }]);
    }

    /// The same Message-ID, Subject and Date, but the vault's copy at the
    /// server uid says another body: not the same message, so it stays.
    #[test]
    fn an_import_copy_whose_body_differs_from_the_servers_copy_stays() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &eml("<m@x>", "Hi", DATE, "", "one body"));
        put(t.path(), 9, "A", &eml("<m@x>", "Hi", DATE, "", "another body"));
        let (p, r) = run(t.path(), &view(&[row(9, "<m@x>", "Hi", DATE)]), false);
        assert!(p.set_aside.is_empty() && p.to_import.is_empty(), "{p:?}");
        assert!(r.set_aside.is_empty());
        assert_eq!(cur_uids(t.path()), vec![9, B]);
    }

    /// No vault copy at the server's uid: its row's Subject and Date decide,
    /// every row under the Message-ID tested.
    #[test]
    fn without_the_servers_copy_subject_and_date_decide_for_an_import_copy() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &eml("<m@x>", "Hi", DATE, "", "body"));
        put(t.path(), B + 1, "A", &eml("<late@x>", "Hi", "Tue, 2 Jan 2024 10:00:00 +0000", "", "body"));
        put(t.path(), B + 2, "A", &eml("<n@x>", "Second", DATE, "", "body"));
        let server = view(&[row(7, "<m@x>", "Hi", DATE), row(8, "<late@x>", "Hi", DATE), row(10, "<n@x>", "First", DATE), row(11, "<n@x>", "Second", DATE)]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!(r.moved, vec![(B, 7), (B + 2, 11)], "another Date is another message; the second row under <n@x> is this one");
        assert_eq!(cur_uids(t.path()), vec![7, 11, B + 1]);
    }

    /// Saved mail a renumbered folder did not list stays saved when the server
    /// lists it again: under the server's number, or by the copy cached there.
    /// A second copy goes aside, and another message's file is never touched.
    #[test]
    fn a_local_copy_takes_the_servers_number_and_stays_saved() {
        let t = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        for (i, id) in ["<free@x>", "<free@x>", "<cached@x>", "<taken@x>"].iter().enumerate() {
            for dir in [t.path(), mirror.path()] {
                put(dir, B + i as u32, "AF", &eml(id, "Hi", DATE, "", "body"));
            }
        }
        put(t.path(), 8, "S", &eml("<cached@x>", "Hi", DATE, "", "body"));
        put(t.path(), 9, "S", &eml("<other@x>", "Hi", DATE, "", "body"));
        let server = view(&[row(7, "<free@x>", "Hi", DATE), row(8, "<cached@x>", "Hi", DATE), row(9, "<taken@x>", "Hi", DATE)]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!((r.moved, r.set_aside, r.errors), (vec![(B, 7)], vec![B + 1, B + 2], 0));
        for kept in [name(7, "AF"), name(8, "AS"), name(9, "S"), name(B + 3, "AF")] {
            assert!(t.path().join("cur").join(&kept).is_file(), "{kept}");
        }
        replay(t.path(), mirror.path());
        assert_eq!(cur_uids(mirror.path()), vec![7, B + 3]);
        assert!(run(t.path(), &server, false).0.set_aside.is_empty(), "done once");
    }

    /// The server's number was taken between two steps of a pass by a message
    /// that is not the one the header promised: the local copy stays, and no
    /// replay of the ledger sets it aside.
    #[test]
    fn a_local_copy_stays_when_its_number_is_taken_by_another_body() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &eml("<m@x>", "Hi", DATE, "", "body"));
        let p = plan(t.path(), &view(&[row(7, "<m@x>", "Hi", DATE)]), false, &HashSet::new());
        let (steps, _) = record(t.path(), &p).unwrap();
        put(t.path(), 7, "S", &eml("<m@x>", "Hi", DATE, "", "another body"));
        let r = carry_out(t.path(), &steps);
        assert_eq!((r.skipped, r.moved.len(), r.set_aside.len()), (1, 0, 0));
        replay(t.path(), tempfile::tempdir().unwrap().path());
        assert_eq!(cur_uids(t.path()), vec![7, B]);
    }

    /// Without a Message-ID the content decides, or the size to the byte where
    /// the vault has no copy. Two that differ in content only stay two.
    #[test]
    fn a_local_copy_without_an_id_is_matched_by_content_or_size() {
        let t = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let cron = |body: &str| format!("Subject: cron\r\nDate: {DATE}\r\n\r\n{body}\r\n");
        for (i, body) in ["held", "listed", "only here"].iter().enumerate() {
            put(t.path(), B + i as u32, "A", &cron(body));
            put(mirror.path(), B + i as u32, "A", &cron(body));
        }
        put(t.path(), 5, "A", &cron("held"));
        let listed = |uid: u32, body: &str| json!({"uid": uid, "subject": "cron", "messageDate": DATE, "size": cron(body).len()});
        let server = view(&[listed(5, "held"), listed(6, "listed"), listed(7, "a longer body")]);
        let (_, r) = run(t.path(), &server, false);
        assert_eq!((r.moved, r.set_aside), (vec![(B + 1, 6)], vec![B]));
        assert_eq!(cur_uids(t.path()), vec![5, 6, B + 2]);
        replay(t.path(), mirror.path());
        assert_eq!(cur_uids(mirror.path()), vec![6, B + 2], "the backup folder follows");
    }

    /// Left: an import copy with no Message-ID whose row names no size, one
    /// without the archived flag, a protected uid, one no row lists, and any
    /// on a Graph folder.
    #[test]
    fn an_import_copy_is_left_without_an_id_an_archived_flag_a_row_or_on_graph() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &format!("Subject: Hi\r\nDate: {DATE}\r\n\r\nbody\r\n"));
        put(t.path(), B + 1, "S", &eml("<cache@x>", "Hi", DATE, "", "body"));
        put(t.path(), B + 2, "A", &eml("<kept@x>", "Hi", DATE, "", "body"));
        put(t.path(), B + 3, "A", &eml("<local@x>", "Hi", DATE, "", "body"));
        let server = view(&[
            json!({"uid": 5, "subject": "Hi", "messageDate": DATE}),
            row(6, "<cache@x>", "Hi", DATE),
            row(7, "<kept@x>", "Hi", DATE),
        ]);
        let p = plan(t.path(), &server, false, &HashSet::from([B + 2]));
        assert!(p.set_aside.is_empty(), "{p:?}");

        let g = tempfile::tempdir().unwrap();
        put(g.path(), B, "A", &eml("<m@x>", "Hi", DATE, "", "body"));
        let (p, r) = run(g.path(), &view(&[row(9, "<m@x>", "Hi", DATE)]), true);
        assert!(p.set_aside.is_empty() && r.set_aside.is_empty());
        assert_eq!(cur_uids(g.path()), vec![B]);
    }

    /// The fence judges files at server uids only: an import copy of server
    /// mail neither trips it nor lifts it. Ten mismatched old imports plus a
    /// twin stay suspicious (nothing planned); a twin alone is set aside.
    #[test]
    fn import_copies_neither_trip_nor_lift_the_fence() {
        let t = tempfile::tempdir().unwrap();
        let mut rows = vec![row(99, "<twin@x>", "Hi", DATE)];
        for uid in 1..=10 {
            put(t.path(), uid, "A", &eml(&format!("<file{uid}@x>"), "Hi", DATE, "", "body"));
            rows.push(row(uid, &format!("<server{uid}@x>"), "Hi", DATE));
        }
        put(t.path(), B, "A", &eml("<twin@x>", "Hi", DATE, "", "body"));
        let p = plan(t.path(), &view(&rows), false, &HashSet::new());
        assert!(p.suspicious);
        assert_eq!((p.compared, p.mismatched), (10, 10));
        assert!(p.set_aside.is_empty() && p.to_import.is_empty());

        let alone = tempfile::tempdir().unwrap();
        put(alone.path(), B, "A", &eml("<twin@x>", "Hi", DATE, "", "body"));
        let p = plan(alone.path(), &view(&[row(99, "<twin@x>", "Hi", DATE)]), false, &HashSet::new());
        assert!(!p.suspicious);
        assert_eq!(p.compared, 0);
        assert_eq!(p.set_aside.iter().map(|s| s.uid).collect::<Vec<_>>(), vec![B]);
    }

    /// The mirror's copy at the import uid goes aside too when the backup
    /// replays the ledger.
    #[test]
    fn replay_sets_aside_the_mirrors_copy_of_a_set_aside_import() {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        let content = eml("<m@x>", "Hi", DATE, "", "body");
        put(vault.path(), B, "A", &content);
        put(vault.path(), 9, "A", &content);
        put(mirror.path(), B, "A", &content);
        run(vault.path(), &view(&[row(9, "<m@x>", "Hi", DATE)]), false);
        assert!(!replay(vault.path(), mirror.path()), "the vault's side is done already");
        assert!(cur_uids(mirror.path()).is_empty());
        assert!(mirror.path().join(ORPHAN_DIR).join(name(B, "A")).is_file());
    }

    /// A pass carried out a chunk at a time ends where one carried out at once
    /// does, and the ledger is written once, by `record`: removing it after
    /// that shows no chunk writes it again.
    #[test]
    fn a_pass_carried_out_in_chunks_ends_as_one_carried_out_at_once() {
        let fill = |dir: &Path| -> ServerView {
            let mut rows = Vec::new();
            for uid in 1..=3 {
                put(dir, uid, "A", &eml(&format!("<old{uid}@x>"), "Old", DATE, "", "imported"));
                rows.push(row(uid, &format!("<s{uid}@x>"), "S", DATE));
            }
            put(dir, 4, "AS", &eml("<real@x>", "Real", DATE, "", "real"));
            rows.push(row(4, "<real@x>", "Real", DATE));
            for i in 0..3 {
                let id = format!("<twin{i}@x>");
                put(dir, B + i, "A", &eml(&id, "Twin", DATE, "", "twin"));
                if i > 0 {
                    put(dir, 20 + i, "S", &eml(&id, "Twin", DATE, "", "twin"));
                }
                rows.push(row(20 + i, &id, "Twin", DATE));
            }
            view(&rows)
        };
        let (once, chunked) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let server = fill(once.path());
        let (_, all) = run(once.path(), &server, false);

        let server = fill(chunked.path());
        let p = plan(chunked.path(), &server, false, &HashSet::new());
        let (steps, skipped) = record(chunked.path(), &p).unwrap();
        assert_eq!((steps.len(), skipped), (6, 0));
        let ledger = std::fs::read(chunked.path().join(LEDGER_FILE)).unwrap();
        fs::remove_file(chunked.path().join(LEDGER_FILE)).unwrap();
        let mut report = Report::default();
        for chunk in steps.chunks(2) {
            report.absorb(carry_out(chunked.path(), chunk));
        }
        assert!(!chunked.path().join(LEDGER_FILE).exists(), "no chunk writes the ledger");
        fs::write(chunked.path().join(LEDGER_FILE), &ledger).unwrap();

        assert_eq!((report.moved.clone(), report.set_aside.clone()), (all.moved.clone(), all.set_aside.clone()));
        assert_eq!(cur_uids(chunked.path()), cur_uids(once.path()));
        assert_eq!(read_ledger(chunked.path()).unwrap(), read_ledger(once.path()).unwrap());
        let aside = |dir: &Path| -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(dir.join(ORPHAN_DIR)).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names
        };
        assert_eq!(aside(chunked.path()), aside(once.path()));
        assert_eq!(all.moved.len() + all.set_aside.len(), 6, "{all:?}");
    }

    /// Between two chunks another writer took the uid a move was given: the
    /// file is set aside rather than written over or doubled under that uid.
    #[test]
    fn a_move_whose_target_was_taken_between_chunks_is_set_aside() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<old@x>", "Old", DATE, "", "imported"));
        let p = plan(t.path(), &view(&[row(5, "<s@x>", "S", DATE)]), false, &HashSet::new());
        let (steps, _) = record(t.path(), &p).unwrap();
        assert_eq!(steps, vec![Step { name: name(5, "A"), uid: 5, to: Some(B), twin: None }]);
        put(t.path(), B, "AF", &eml("<new@x>", "New", DATE, "", "another writer's"));
        let r = carry_out(t.path(), &steps);
        assert_eq!((r.moved.len(), r.set_aside.clone()), (0, vec![5]));
        assert_eq!(cur_uids(t.path()), vec![B]);
        assert_eq!(fs::read_to_string(t.path().join("cur").join(name(B, "AF"))).unwrap(), eml("<new@x>", "New", DATE, "", "another writer's"));
    }

    /// An import uid set aside is never handed out again, to a later move or
    /// to an importer seeding its allocator: the ledger's replay would act on
    /// whatever sat there next.
    #[test]
    fn a_set_aside_import_uid_is_never_handed_out_again() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), B, "A", &eml("<m@x>", "Hi", DATE, "", "body"));
        put(t.path(), 9, "A", &eml("<m@x>", "Hi", DATE, "", "body"));
        run(t.path(), &view(&[row(9, "<m@x>", "Hi", DATE)]), false);
        assert_eq!(highest_recorded_import_uid(t.path()), Some(B));
        put(t.path(), 5, "A", &eml("<old@x>", "Old", DATE, "", "imported"));
        let (_, r) = run(t.path(), &view(&[row(5, "<s@x>", "S", DATE), row(9, "<m@x>", "Hi", DATE)]), false);
        assert_eq!(r.moved, vec![(5, B + 1)]);
        assert_eq!(highest_recorded_import_uid(t.path()), Some(B + 1));
        assert_eq!(highest_recorded_import_uid(tempfile::tempdir().unwrap().path()), None);
    }

    #[test]
    fn an_unreadable_ledger_stops_a_pass_before_it_moves_anything() {
        let t = tempfile::tempdir().unwrap();
        put(t.path(), 5, "A", &eml("<import@x>", "Old", DATE, "", "body"));
        fs::write(t.path().join(LEDGER_FILE), "not json").unwrap();
        let p = plan(t.path(), &view(&[row(5, "<s@x>", "S", DATE)]), false, &HashSet::new());
        assert!(apply(t.path(), &p).is_err());
        assert_eq!(cur_uids(t.path()), vec![5]);
    }

    /// A pass renames and sets aside by file name: a JMAP record (and its
    /// shared blob) is never planned, while a Maildir file beside it still is.
    #[test]
    fn a_pass_never_plans_a_record() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::message_store::set_vault_format(root, crate::message_store::Format::Jmap).unwrap();
        let mailbox = crate::message_store::mailbox_dir(root, "acct", "INBOX");
        crate::message_store::write(root, "acct", "INBOX", 5, eml("<import5@x>", "Five", DATE, "", "body").as_bytes(), &["archived".to_string()]).unwrap();
        put(&mailbox, 6, "A", &eml("<import6@x>", "Six", DATE, "", "body"));
        let server = view(&[row(5, "<real5@x>", "Real five", DATE), row(6, "<real6@x>", "Real six", DATE)]);
        let plan = plan(&mailbox, &server, false, &HashSet::new());
        let planned: Vec<u32> = plan.to_import.iter().chain(&plan.set_aside).map(|p| p.uid).collect();
        assert_eq!(planned, vec![6], "only the Maildir file");
        assert!(plan_import_twins(&mailbox, &server, false, &HashSet::new()).set_aside.is_empty());
        // The record's uid is still taken for a move target.
        assert_eq!(next_import_uid(&mailbox, &[]), Some(IMPORT_UID_BASE));
        crate::message_store::write(root, "acct", "INBOX", IMPORT_UID_BASE, b"Subject: i\r\n\r\nx", &[]).unwrap();
        assert_eq!(next_import_uid(&mailbox, &[]), Some(IMPORT_UID_BASE + 1));
    }

    /// A copy whose Message-ID ends in a domain literal (the raw header keeps
    /// `[1.2.3.4]`, the server's envelope drops the brackets) is still the
    /// server's message U: a real copy, left where it is. Seen on a live
    /// vault: a re-pass would have moved freshly fetched copies of server mail.
    #[test]
    fn a_copy_whose_id_is_a_bracketed_domain_literal_stays() {
        let dir = tempfile::tempdir().unwrap();
        let mailbox = dir.path().join("INBOX");
        put(&mailbox, 5, "AS", &eml("<1.2@[172.25.241.138]>", "Invoice", DATE, "", "body"));
        let server = view(&[row(5, "<1.2@172.25.241.138>", "Invoice", DATE)]);
        let (plan, report) = run(&mailbox, &server, false);
        assert!(plan.to_import.is_empty() && plan.set_aside.is_empty(), "{plan:?}");
        assert!(report.moved.is_empty());
        assert_eq!(cur_uids(&mailbox), vec![5]);
        // Same uid, same Subject, another Message-ID: another message, moved.
        let dir = tempfile::tempdir().unwrap();
        let mailbox = dir.path().join("INBOX");
        put(&mailbox, 1, "A", &eml("<welcome-old@x>", "Welcome", "Mon, 2 Mar 2026 10:00:00 +0000", "", "old"));
        let server = view(&[row(1, "<welcome-new@x>", "Welcome", "Wed, 3 Jun 2026 06:34:36 +0000")]);
        let (plan, _) = run(&mailbox, &server, false);
        assert_eq!(plan.to_import.len(), 1, "{plan:?}");
    }
}
