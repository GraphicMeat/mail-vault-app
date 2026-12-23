//! The search index in the daemon (spec 2026-09-14 §5.3): a port of the app's
//! `src-tauri/src/search_index.rs` with `AppHandle` replaced by this state, which
//! owns the vault root (the daemon restarts on a vault switch) and the event bus.
//! Only the `search-index` thread opens the index (it runs quick_check).
//!
//! Lock order: `db` may be held while `root` or `phase` is taken; never take
//! `root`, `phase`, `enabled` or `config` and then `db`.

use crate::events::EventBus;
use mailvault_core::search_index::plan::{bodies_action, collect_burst, needs_full, plan, BodiesAction, Plan, Signal, COALESCE, SWEEP_EVERY};
use mailvault_core::search_index::reconcile::{self, AttachmentMeta, IndexConfig, IndexDoc};
use mailvault_core::search_index::slot::{install_if_current, SwitchGuard};
use mailvault_core::search_index::{self as core, db, lock, SharedConn};
use mailvault_core::message_store;
use mailvault_core::vault_eml::{collect_attachment_parts, parse_eml_bytes_light, part_filename};
use serde_json::Value;
use std::path::{Path, PathBuf};
use rusqlite::OptionalExtension;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

/// The index never competes with the user: after a click, a delete or a flag
/// change the worker holds off until the UI has been quiet this long...
const FOREGROUND_QUIET: Duration = Duration::from_millis(400);
/// ...but never longer than this per step, so steady activity slows the build instead of stalling it.
const FOREGROUND_MAX_WAIT: Duration = Duration::from_millis(2000);
const FOREGROUND_POLL: Duration = Duration::from_millis(25);

/// RPCs a person waits on. Sync, prefetch and index calls are not: they must not hold the index back.
pub fn is_foreground_method(method: &str) -> bool {
    crate::rpc_registry::is_foreground(method)
}

/// Called for every foreground RPC.
pub fn note_foreground(st: &SearchIndexState) {
    st.last_foreground.store(st.epoch.elapsed().as_millis() as u64 + 1, SeqCst);
}

/// Time since the last foreground RPC; `None` when there never was one.
fn since_foreground(st: &SearchIndexState) -> Option<Duration> {
    match st.last_foreground.load(SeqCst) {
        0 => None,
        stamp => Some(st.epoch.elapsed().saturating_sub(Duration::from_millis(stamp - 1))),
    }
}

/// How long the worker should sleep now given the quiet time so far and how long it has waited already.
fn foreground_pause(quiet_for: Option<Duration>, waited: Duration) -> Option<Duration> {
    let quiet_for = quiet_for?;
    (quiet_for < FOREGROUND_QUIET && waited < FOREGROUND_MAX_WAIT).then_some(FOREGROUND_POLL)
}

/// Called between batches and attachment parts on the index thread only: returns once the user has stopped
/// (or the wait cap passed, or a configure/rebuild asked the pass to end).
pub(crate) fn yield_to_foreground(st: &SearchIndexState) {
    let start = Instant::now();
    while !st.interrupt.load(SeqCst) {
        let Some(pause) = foreground_pause(since_foreground(st), start.elapsed()) else { return };
        std::thread::sleep(pause);
    }
}

/// `yield_to_foreground` for an async caller (the Archive & delete job's
/// worker): the same quiet time and per-call cap, but the pause is a tokio
/// sleep, so the runtime it runs on keeps polling its other tasks.
pub(crate) async fn wait_foreground_quiet(st: &SearchIndexState) {
    #[cfg(test)]
    st.foreground_quiet_calls.fetch_add(1, SeqCst);
    let start = Instant::now();
    while let Some(pause) = foreground_pause(since_foreground(st), start.elapsed()) {
        tokio::time::sleep(pause).await;
    }
}

const RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(10), Duration::from_secs(30)];

pub struct SearchIndexState {
    pub db: SharedConn,
    pub(crate) root: Mutex<Option<PathBuf>>,
    pub(crate) vault_root: PathBuf,
    /// Where `app.db` lives. A sweep that removes a message has to forget the
    /// tags and field values keyed to it, and that store is not this one.
    pub(crate) app_dir: PathBuf,
    /// The custody store, for its header cache: the server listing a sweep
    /// checks before removing the row of a file that is gone (eviction).
    /// Attached once at startup; its own lock, never taken while `db` is held.
    pub(crate) custody_db: Mutex<Option<Arc<mailvault_core::custody::SharedConn>>>,
    pub(crate) mail_dir_ok: bool,
    pub(crate) bus: EventBus,
    pub(crate) config: Mutex<Option<IndexConfig>>,
    /// None until the first configure; Some(false) = destroyed or switched off.
    pub(crate) enabled: Mutex<Option<bool>>,
    pub(crate) signals: Mutex<Option<mpsc::Sender<Signal>>>,
    pub(crate) phase: Mutex<&'static str>, // starting | recovering | indexing | idle | error | off
    pub(crate) error_detail: Mutex<Option<String>>,
    pub(crate) recovery_queued: AtomicBool,
    pub(crate) operation_generation: AtomicU64,
    pub(crate) destroy_generation: AtomicU64,
    pub(crate) rebuild_pending: AtomicBool,
    pub(crate) interrupt: AtomicBool,
    /// The deleted messages a view was asked to leave out, by (account, mailbox,
    /// uid): known here still once the index has dropped their own rows
    /// (`gone_messages`).
    gone_seen: Mutex<std::collections::HashMap<(String, String, u32), core::query::GoneMessage>>,
    /// When the user last acted (`is_foreground_method`), as ms since `epoch` + 1; 0 = never.
    pub(crate) last_foreground: AtomicU64,
    epoch: Instant,
    pub(crate) switch: SwitchGuard,
    pub(crate) destroy_reply: Mutex<Vec<mpsc::Sender<Result<(), &'static str>>>>,
    /// Test-only: counts actual `read_dir` calls `prescan_folder_counts` makes
    /// (never a folder it already knows), per-state so parallel tests never
    /// interfere with each other's count.
    #[cfg(test)]
    pub(crate) prescan_reads: AtomicUsize,
    /// Test-only: records real async foreground-quiet checks by this state.
    #[cfg(test)]
    pub(crate) foreground_quiet_calls: AtomicUsize,
    /// Per-state log of real account SQL scopes, used to prove mailbox chunking without global fault hooks.
    #[cfg(test)]
    pub(crate) search_scopes: Mutex<Vec<Option<Vec<String>>>>,
    #[cfg(test)]
    pub(crate) search_batch_hook: Mutex<Option<std::sync::Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    pub(crate) open_before_install_hook: Mutex<Option<std::sync::Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    pub(crate) worker_passes: AtomicUsize,
    /// Test-only: index lock holds the Message-ID lookups take, to prove they
    /// release the lock between chunks.
    #[cfg(test)]
    pub(crate) lookup_holds: AtomicUsize,
}

impl SearchIndexState {
    pub fn attach_custody_db(&self, db: Arc<mailvault_core::custody::SharedConn>) {
        *g(&self.custody_db) = Some(db);
    }

    pub fn new(vault_root: PathBuf, app_dir: PathBuf, mail_dir_ok: bool, bus: EventBus) -> Arc<Self> {
        Arc::new(Self {
            db: Mutex::new(None),
            root: Mutex::new(None),
            vault_root,
            app_dir,
            custody_db: Mutex::new(None),
            mail_dir_ok,
            bus,
            config: Mutex::new(None),
            enabled: Mutex::new(None),
            signals: Mutex::new(None),
            phase: Mutex::new("starting"),
            error_detail: Mutex::new(None),
            recovery_queued: AtomicBool::new(false),
            operation_generation: AtomicU64::new(0),
            destroy_generation: AtomicU64::new(0),
            rebuild_pending: AtomicBool::new(false),
            interrupt: AtomicBool::new(false),
            gone_seen: Mutex::default(),
            last_foreground: AtomicU64::new(0),
            epoch: Instant::now(),
            switch: SwitchGuard::default(),
            destroy_reply: Mutex::new(Vec::new()),
            #[cfg(test)]
            prescan_reads: AtomicUsize::new(0),
            #[cfg(test)]
            foreground_quiet_calls: AtomicUsize::new(0),
            #[cfg(test)]
            search_scopes: Mutex::new(Vec::new()),
            #[cfg(test)]
            search_batch_hook: Mutex::new(None),
            #[cfg(test)]
            open_before_install_hook: Mutex::new(None),
            #[cfg(test)]
            worker_passes: AtomicUsize::new(0),
            #[cfg(test)]
            lookup_holds: AtomicUsize::new(0),
        })
    }
}

pub(crate) fn g<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// The text the index holds for a list row: the longer of its text part and its
/// HTML part as text. Newsletters often ship a one-line text stub ("View this
/// email in your browser") with the whole message only in the HTML.
fn body_of(row: &serde_json::Value) -> String {
    body_text(row.get("text").and_then(|v| v.as_str()), row.get("html").and_then(|v| v.as_str()))
}

/// `body_of` over a parsed message's parts (`body.previews`).
pub(crate) fn body_text(text: Option<&str>, html: Option<&str>) -> String {
    let text = core::text::text_part_text(text.unwrap_or(""));
    let text = text.as_str();
    let html = html.map(core::text::html_to_text).unwrap_or_default();
    // Trimmed, so a whitespace-only text part never beats real HTML text.
    if html.trim().chars().count() > text.trim().chars().count() { html } else { text.to_string() }
}

/// A list-row address as `Name <address>`, or the bare address.
fn addr_text(v: &serde_json::Value) -> String {
    let a = v.get("address").and_then(|x| x.as_str()).unwrap_or("");
    match v.get("name").and_then(|x| x.as_str()) {
        Some(n) if !n.is_empty() => format!("{n} <{a}>"),
        _ => a.to_string(),
    }
}

/// Upper bound on a MIME part's decoded body size, without decoding it: a
/// part's raw bytes (its own headers + still-encoded body) are always >= the
/// decoded body, since base64/quoted-printable only ever grow bytes. Lets
/// callers reject an oversized attachment before `get_body_raw()` allocates
/// the full decode.
fn encoded_part_size(part: &mailparse::ParsedMail) -> u64 {
    part.raw_bytes.len() as u64
}

/// `ParseFn` for core: the list-row parser, so rows and the index agree on one parser.
/// `filename` is the name the listed entry's flags read off
/// (`message_store::flags_name`); its flags are the ones the store listed it
/// under (`message_store::flags_in_name`).
pub fn index_doc_from_light(raw: &[u8], uid: u32, filename: &str) -> Option<IndexDoc> {
    let email = parse_eml_bytes_light(raw, uid, message_store::flags_in_name(filename)).ok()?;
    let mut row = serde_json::to_value(&email).ok()?;
    let body_text = body_of(&row);
    let obj = row.as_object_mut()?;
    for k in ["text", "html", "flags"] {
        obj.remove(k);
    }
    let from = obj.get("from").cloned().unwrap_or(serde_json::Value::Null);
    let mut addrs = vec![addr_text(&from)];
    let mut to_addrs = Vec::new();
    for key in ["to", "cc", "bcc", "replyTo"] {
        if let Some(list) = obj.get(key).and_then(|v| v.as_array()) {
            addrs.extend(list.iter().map(addr_text));
            // Reply-To is the sender's own choice of return address, not a
            // recipient: a view for "addressed to me" must not match on it.
            if key != "replyTo" {
                to_addrs.extend(list.iter().map(addr_text));
            }
        }
    }
    // Attachment candidates need the real MIME tree; the light parse above
    // only surfaces text/html + headers. A full re-parse failure here just
    // means no candidates get listed (an unparseable message already fails
    // the light parse above and returns None before this point).
    let attachment_candidates = mailparse::parse_mail(raw)
        .map(|parsed| {
            let mut parts = Vec::new();
            collect_attachment_parts(&parsed, &mut parts);
            parts
                .into_iter()
                .map(|part| AttachmentMeta {
                    filename: part_filename(part),
                    mime: part.ctype.mimetype.clone(),
                    size: encoded_part_size(part),
                })
                .collect()
        })
        .unwrap_or_default();
    Some(IndexDoc {
        message_id: obj.get("messageId").and_then(|v| v.as_str()).map(String::from),
        date_utc: obj.get("date").and_then(|v| v.as_str()).and_then(mailvault_core::maildir::header_date_secs),
        from_addr: from.get("address").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        from_name: from.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        addrs: addrs.into_iter().filter(|a| !a.is_empty()).collect(),
        to_addrs: to_addrs.into_iter().filter(|a| !a.is_empty()).collect(),
        subject: obj.get("subject").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        body_text,
        has_attachments: obj.get("hasAttachments").and_then(|v| v.as_bool()).unwrap_or(false),
        row_json: serde_json::to_string(&row).ok()?,
        attachment_candidates,
    })
}

/// Read one attachment part's raw bytes off disk and re-parse the message it
/// lives in, for `reconcile::run_pending_extractions`'s `read_part` callback.
/// Looks the message up by uid (not by the `filename` recorded at the last
/// reconcile) so a flag rename since then does not miss it; `part_index` is
/// still keyed off `collect_attachment_parts`'s order, which is stable for a
/// given message body.
pub(crate) fn read_attachment_part(
    maildir_root: &Path,
    account_id: &str,
    vault_dir: &str,
    uid: u32,
    _filename: &str,
    part_index: usize,
) -> Option<(mailvault_core::search_index::attachments::AttachmentInput, IndexDoc)> {
    let mailbox_dir = message_store::mailbox_dir_at(maildir_root, account_id, vault_dir);
    let entry = message_store::find_at(&mailbox_dir, uid)?;
    let raw = message_store::read_listed(&mailbox_dir, uid, &entry.name).ok()?;
    let current_filename = entry.name;
    let parsed = mailparse::parse_mail(&raw).ok()?;
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    let part = parts.get(part_index)?;
    let mime = part.ctype.mimetype.clone();
    let filename = part_filename(part);
    let doc = index_doc_from_light(&raw, uid, &current_filename)?;
    // Size-check the ENCODED bytes before ever decoding: get_body_raw() fully
    // base64-decodes the part into RAM, so a hostile multi-hundred-MB
    // attachment must be rejected before that allocation, not after. `extract()`
    // checks `input.size` against MAX_PART_BYTES before touching `input.bytes`
    // for anything but the actual text/office/pdf/image extraction branches,
    // so an empty placeholder here is safe and correctly classifies as too_large.
    let encoded_size = encoded_part_size(part);
    if encoded_size > mailvault_core::search_index::attachments::MAX_PART_BYTES {
        return Some((
            mailvault_core::search_index::attachments::AttachmentInput {
                filename,
                mime,
                size: encoded_size,
                bytes: Vec::new(),
            },
            doc,
        ));
    }
    let bytes = part.get_body_raw().ok()?;
    Some((
        mailvault_core::search_index::attachments::AttachmentInput {
            filename,
            mime,
            size: bytes.len() as u64,
            bytes,
        },
        doc,
    ))
}

/// Most attachment parts the view builder reads for one message.
const BUILDER_MAX_PARTS: usize = 4;

/// The text of the open message's attachments, for the view builder: each
/// non-image part through the same extractor the index uses. A part that
/// fails or has no text is skipped. Images are not read (OCR is slow and
/// noisy for a hover-time answer).
pub(crate) fn attachment_texts(raw: &[u8]) -> Vec<String> {
    use mailvault_core::search_index::attachments::{extract, AttachmentInput, MAX_PART_BYTES};
    let Ok(parsed) = mailparse::parse_mail(raw) else { return Vec::new() };
    let mut parts = Vec::new();
    collect_attachment_parts(&parsed, &mut parts);
    let extractor = crate::attachment_extract::current_extractor();
    let mut out = Vec::new();
    for part in parts.into_iter().take(BUILDER_MAX_PARTS) {
        let mime = part.ctype.mimetype.clone();
        if mime.to_lowercase().starts_with("image/") || encoded_part_size(part) > MAX_PART_BYTES {
            continue;
        }
        let Ok(bytes) = part.get_body_raw() else { continue };
        let input = AttachmentInput { filename: part_filename(part), mime, size: bytes.len() as u64, bytes };
        if let ("ok", Some(text)) = extract(&input, true, true, extractor) {
            if !text.trim().is_empty() {
                out.push(text);
            }
        }
    }
    out
}

/// `flags` with its read state replaced: both spellings of seen (`seen`, the
/// name's; `\\Seen`, the server's) come off, and go back on when `seen`.
pub(crate) fn with_read_state(flags: &mut Vec<String>, seen: bool) {
    flags.retain(|f| !f.eq_ignore_ascii_case("seen") && !f.eq_ignore_ascii_case("\\Seen"));
    if seen {
        flags.extend(["seen".to_string(), "\\Seen".to_string()]);
    }
}

/// A row whose JSON names no Message-ID takes the index's `message_id`
/// column: rows stored before row identity (and header-only rows) can lack it
/// in JSON while the column holds it.
fn fill_message_id(obj: &mut serde_json::Map<String, Value>, column: Option<&str>) {
    let named = |key: &str| obj.get(key).is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty()));
    if named("messageId") || named("message_id") { return; }
    if let Some(id) = column.filter(|id| !id.is_empty()) {
        obj.insert("messageId".into(), id.into());
    }
}

/// One row per hit from the stored header cache. Current filename flags remain
/// authoritative; the reader revalidates the message when a result is opened.
pub fn assemble_rows(page: &core::query::SearchPage) -> Vec<serde_json::Value> {
    page.hits
        .iter()
        .filter_map(|h| {
            let mut row: serde_json::Value = serde_json::from_str(&h.row_json).ok()?;
            let subject = row.get("subject").and_then(Value::as_str).unwrap_or("");
            let from = addr_text(&row["from"]);
            let to = ["to", "cc", "bcc"]
                .iter()
                .filter_map(|key| row.get(*key)?.as_array())
                .flatten()
                .map(addr_text)
                .collect::<Vec<_>>()
                .join(" ");
            let mut matched_in = Vec::new();
            for (label, text) in [("subject", subject), ("from", from.as_str()), ("to", to.as_str())] {
                if page.needles.iter().any(|needle| core::text::contains_folded(text, needle)) {
                    matched_in.push(label);
                }
            }
            if h.body_matched {
                matched_in.push("body");
            }
            // The only match the reader cannot show: the term is in a file, not
            // in the message. The row says so rather than leaving the user to
            // hunt for text that is not there.
            if h.attach_matched {
                matched_in.push("attachment");
            }
            let mut flags = message_store::flags_in_name(&h.filename);
            // The header cache's read state, where `fill_hit_seen` found a row, is
            // the server's; the file name's lags a change made elsewhere.
            if let Some(seen) = h.seen {
                with_read_state(&mut flags, seen);
            }
            let obj = row.as_object_mut()?;
            fill_message_id(obj, h.message_id.as_deref());
            obj.insert("uid".into(), h.uid.into());
            obj.insert("vaultDir".into(), h.vault_dir.clone().into());
            obj.insert("flags".into(), serde_json::json!(flags));
            obj.insert("isArchived".into(), flags.iter().any(|f| f == "archived").into());
            obj.insert("matchedIn".into(), serde_json::json!(matched_in));
            // The same preview line a list read stamps (`attach_snippets`): a
            // hit is a list row, and preview lines apply to it too.
            if let Some(snippet) = h.snippet.as_deref().filter(|s| !s.is_empty()) {
                obj.insert("previewText".into(), snippet.into());
            }
            Some(row)
        })
        .collect()
}

pub fn status_json(st: &SearchIndexState) -> Value {
    // `enabled` is read and released before `db` is locked (lock order).
    let enabled = *g(&st.enabled);
    if enabled == Some(false) {
        return serde_json::json!({ "available": false, "state": "off", "indexed": 0, "total": 0, "sizeBytes": 0, "complete": false, "firstPassDone": false, "errorKey": null, "errorDetail": null });
    }
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else {
        let state = *g(&st.phase);
        let detail = g(&st.error_detail).clone();
        return serde_json::json!({
            "available": false, "state": state, "indexed": 0, "total": 0, "sizeBytes": 0,
            "complete": false, "firstPassDone": false,
            "errorKey": if state == "error" { Some("searchIndex.recoveryFailed") } else { None },
            "errorDetail": detail,
        });
    };
    let (c, first_pass_done) = match db::counts_checked(conn).and_then(|counts| db::first_pass_done_checked(conn).map(|first_pass| (counts, first_pass))) {
        Ok(health) => health,
        Err(_detail) => {
            drop(guard);
            request_recovery(st);
            let state = *g(&st.phase);
            let detail = g(&st.error_detail).clone();
            return serde_json::json!({
                "available": false, "state": state, "indexed": 0, "total": 0, "sizeBytes": 0,
                "complete": false, "firstPassDone": false,
                "errorKey": if state == "error" { Some("searchIndex.recoveryFailed") } else { None },
                "errorDetail": detail,
            });
        }
    };
    let size = g(&st.root).as_ref().map(|r| db::db_size_bytes(r)).unwrap_or(0);
    let state = *g(&st.phase);
    let detail = g(&st.error_detail).clone();
    serde_json::json!({
        "available": true,
        "state": state,
        "indexed": c.indexed,
        "total": c.total,
        "sizeBytes": size,
        "complete": c.total > 0 && c.indexed >= c.total,
        "firstPassDone": first_pass_done,
        "errorKey": if state == "error" { Some("searchIndex.recoveryFailed") } else { None },
        "errorDetail": detail,
    })
}

/// Turned off in settings: no answer will come until it is turned on again.
pub(crate) fn is_off(st: &SearchIndexState) -> bool {
    *g(&st.enabled) == Some(false)
}

pub(crate) fn emit(st: &SearchIndexState) {
    st.bus.emit("search-index-progress", status_json(st));
}

/// Returns explicit availability reasons so the daemon coordinator can decide
/// whether the local lane needs to read files.
pub(crate) struct SearchPageReply {
    pub page: core::query::SearchPage,
    pub coverage: db::ScopeCoverage,
}

pub(crate) fn search_page_reply(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
) -> Result<Result<SearchPageReply, &'static str>, String> {
    let mut reply = match with_index(st, request, |conn| {
        core::query::search(conn, request).and_then(|page| {
            db::scope_coverage(conn, &request.account_id, request.mailboxes.as_deref())
                .map(|coverage| SearchPageReply { page, coverage })
        })
    })? {
        Ok(reply) => reply,
        Err(reason) => return Ok(Err(reason)),
    };
    fill_hit_seen(st, &mut reply.page);
    // A requested folder the index never listed may be one the vault has no
    // mail in at all; only the disk can tell, read here with the index lock
    // released so a slow drive never stalls another reader.
    db::settle_unlisted_folders(&mut reply.coverage, &st.vault_root.join("Maildir"), &request.account_id);
    #[cfg(test)]
    {
        let hook = g(&st.search_batch_hook).clone();
        if let Some(hook) = hook {
            hook();
        }
    }
    Ok(Ok(reply))
}

/// The closest search to one that found nothing (core `close_match`); `None`
/// too when the index cannot say.
pub(crate) fn close_match(st: &SearchIndexState, scope: &[core::query::SearchedFolders], query: &str, sender: Option<&str>) -> Option<core::query::CloseMatch> {
    with_ready_index(st, |conn| core::query::close_match(conn, scope, query, sender)).ok()?.ok()?
}

/// One page and its total, with no coverage: what a saved view reads, over
/// every account `request.account_ids` names in a single statement.
pub(crate) fn search_page(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
) -> Result<Result<core::query::SearchPage, &'static str>, String> {
    let mut page = match with_index(st, request, |conn| core::query::search(conn, request))? {
        Ok(page) => page,
        Err(reason) => return Ok(Err(reason)),
    };
    fill_hit_seen(st, &mut page);
    Ok(Ok(page))
}

/// Who sent what a request finds, most mail first, over every account
/// `request.account_ids` names; the inner `Err` says why the index cannot
/// answer, as for `search_page`.
pub(crate) fn sender_counts(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
    limit: usize,
) -> Result<Result<Vec<core::query::SenderSuggestion>, &'static str>, String> {
    with_index(st, request, |conn| core::query::sender_counts(conn, request, limit))
}

/// Messages a request finds per `(account_id, vault_dir)`, and with
/// `with_unread` how many of them are unread by the header cache's read state;
/// the inner `Err` says why the index cannot answer, as for `search_page`.
pub(crate) fn folder_counts(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
    with_unread: bool,
) -> Result<Result<Vec<(String, String, u64, u64)>, &'static str>, String> {
    with_index_seen(st, request, with_unread, None, |conn| core::query::folder_counts(conn, request, with_unread))
}

/// The header cache's read state for every message of `account_ids`: read once
/// and handed to each `count_with_unread` of one refresh, rather than read
/// again from custody for every view.
pub(crate) fn read_state_for(st: &SearchIndexState, account_ids: &[String]) -> Vec<core::query::HeaderSeen> {
    header_seen_for(st, &core::query::SearchRequest { account_ids: account_ids.to_vec(), ..Default::default() })
}

/// How many messages a request finds and how many are unread, by `seen`
/// (`read_state_for`) where it has a row and the file name elsewhere; the inner
/// `Err` says why the index cannot answer, as for `search_page`.
pub(crate) fn count_with_unread(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
    seen: &[core::query::HeaderSeen],
) -> Result<Result<(u64, u64), &'static str>, String> {
    with_index_seen(st, request, true, Some(seen), |conn| core::query::count_with_unread(conn, request))
}

/// Every `(account_id, vault_dir, uid)` a request matches, uncapped and
/// without row JSON, under one index lock hold; the inner `Err` says why the
/// index cannot answer (`off`, `unavailable`, `building`).
pub(crate) fn member_keys(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
) -> Result<Result<Vec<(String, String, u32)>, &'static str>, String> {
    with_index(st, request, |conn| core::query::member_keys(conn, request))
}

/// Runs `query` on the index once its first pass is done, or says why it
/// cannot. An error asks for a recovery: the connection may be the fault.
fn with_index<T>(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
    query: impl FnOnce(&rusqlite::Connection) -> Result<T, String>,
) -> Result<Result<T, &'static str>, String> {
    with_index_seen(st, request, false, None, query)
}

/// `with_index`, with the header cache's read state installed when the
/// request filters on it or `count_unread` asks to count by it: `given` when
/// the caller already read it, else read here.
fn with_index_seen<T>(
    st: &SearchIndexState,
    request: &core::query::SearchRequest,
    count_unread: bool,
    given: Option<&[core::query::HeaderSeen]>,
    query: impl FnOnce(&rusqlite::Connection) -> Result<T, String>,
) -> Result<Result<T, &'static str>, String> {
    let unread = request.unread.is_some() || count_unread;
    // Read before the index lock is taken: custody has its own lock.
    let read = if unread && given.is_none() { header_seen_for(st, request) } else { Vec::new() };
    let header_seen = given.unwrap_or(&read);
    with_ready_index(st, |conn| {
        #[cfg(test)]
        g(&st.search_scopes).push(request.mailboxes.clone());
        if unread {
            // A failed overlay (a full temp store) must not read as a broken
            // index, which this closure's `Err` would start recovering: the
            // file names decide instead.
            if let Err(error) = core::query::install_header_seen(conn, header_seen) {
                warn!("search read state: overlay not installed, file names stand: {error}");
                let _ = core::query::install_header_seen(conn, &[]);
            }
        }
        let result = query(conn);
        if unread {
            // Never outlives its request: a later caller that filters on read
            // state without installing its own reads the file names.
            let _ = core::query::install_header_seen(conn, &[]);
        }
        result
    })
}

/// Whether the index will answer a query now (on, first pass done): the gate
/// `with_ready_index` applies, asked ahead so a search that will get
/// `building` or `off` back does not first read custody for it. The index lock
/// is taken and released here, before custody's.
fn index_answers(st: &SearchIndexState) -> bool {
    if *g(&st.enabled) == Some(false) {
        return false;
    }
    let guard = lock(&st.db);
    guard.as_ref().is_some_and(|conn| db::first_pass_done_checked(conn).unwrap_or(false))
}

/// The header cache's read state for the messages an `unread` filter will
/// judge: every cached header of the request's accounts (and mailboxes, when it
/// names some). Read state lives there, kept by sync; a vault file's name keeps
/// the state it was stored with. Asked for only when the request filters or
/// counts by read state. Empty when the index will not answer, or custody does not: the filter then reads the file
/// names, as before. A custody hold reads one unit of rows
/// (`cache::READ_STATE_UNIT`), so a mark-read or a sync write waits for 900
/// rows at most, however large the folder.
fn header_seen_for(st: &SearchIndexState, request: &core::query::SearchRequest) -> Vec<core::query::HeaderSeen> {
    use mailvault_core::custody::{cache, lock as custody_lock};
    if !index_answers(st) {
        return Vec::new();
    }
    let accounts: Vec<&String> = if request.account_ids.is_empty() { vec![&request.account_id] } else { request.account_ids.iter().collect() };
    let named: Option<Vec<String>> = request
        .mailboxes
        .as_ref()
        .filter(|boxes| !boxes.is_empty())
        .map(|boxes| boxes.iter().map(|b| core::text::vault_dir_name(b)).collect());
    let Some(custody) = g(&st.custody_db).clone() else { return Vec::new() };
    let mut rows = Vec::new();
    for account in accounts {
        let folders = {
            let guard = custody_lock(&custody);
            let Some(conn) = guard.as_ref() else { return Vec::new() };
            match cache::vault_folders(conn, account) {
                Ok(folders) => folders,
                Err(error) => {
                    warn!("search read state: header cache folders unreadable, file names stand: {error}");
                    continue;
                }
            }
        };
        for (dir, paths) in &folders {
            if named.as_ref().is_some_and(|named| !named.contains(dir)) {
                continue;
            }
            let mut after = 0;
            loop {
                let guard = custody_lock(&custody);
                let Some(conn) = guard.as_ref() else { return Vec::new() };
                let unit = cache::read_states_after(conn, account, paths, after);
                drop(guard);
                let (states, next) = match unit {
                    Ok(unit) => unit,
                    Err(error) => {
                        warn!("search read state: header cache folder unreadable, file names stand: {error}");
                        break;
                    }
                };
                rows.extend(states.into_iter().map(|(uid, state)| core::query::HeaderSeen {
                    account_id: account.clone(),
                    vault_dir: dir.clone(),
                    uid,
                    seen: state.seen,
                    message_id: state.message_id,
                }));
                match next {
                    Some(cursor) => after = cursor,
                    None => break,
                }
            }
        }
    }
    rows
}

/// Stamps each hit the header cache holds a row for with its read state
/// (`SearchHit::seen`), for the result row to show: the same rule as the
/// filter (`cache::read_states_*`, and a state whose Message-ID contradicts the
/// hit's speaks for another message). A hit with no row (gone from the server,
/// local-only, not cached yet) keeps what its file name says.
fn fill_hit_seen(st: &SearchIndexState, page: &mut core::query::SearchPage) {
    use mailvault_core::custody::{cache, lock as custody_lock};
    if page.hits.is_empty() {
        return;
    }
    let Some(custody) = g(&st.custody_db).clone() else { return };
    let mut wanted: std::collections::HashMap<String, std::collections::HashMap<String, Vec<u32>>> = std::collections::HashMap::new();
    for hit in &page.hits {
        wanted.entry(hit.account_id.clone()).or_default().entry(hit.vault_dir.clone()).or_default().push(hit.uid);
    }
    let mut states = std::collections::HashMap::new();
    for (account, dirs) in wanted {
        let folders = {
            let guard = custody_lock(&custody);
            let Some(conn) = guard.as_ref() else { return };
            match cache::vault_folders(conn, &account) {
                Ok(folders) => folders,
                Err(_) => continue,
            }
        };
        for (dir, uids) in dirs {
            let Some(paths) = folders.get(&dir) else { continue };
            for unit in uids.chunks(cache::READ_STATE_UNIT) {
                let guard = custody_lock(&custody);
                let Some(conn) = guard.as_ref() else { return };
                if let Ok(found) = cache::read_states_of(conn, &account, paths, unit) {
                    states.extend(found.into_iter().map(|(uid, state)| ((account.clone(), dir.clone(), uid), state)));
                }
            }
        }
    }
    for hit in &mut page.hits {
        hit.seen = states
            .get(&(hit.account_id.clone(), hit.vault_dir.clone(), hit.uid))
            .filter(|state| state.applies_to(hit.message_id.as_deref()))
            .map(|state| state.seen);
    }
}

/// `with_index` without a search request: one index lock hold, or why the
/// index cannot answer (`off`, `unavailable`, `building`).
fn with_ready_index<T>(
    st: &SearchIndexState,
    query: impl FnOnce(&rusqlite::Connection) -> Result<T, String>,
) -> Result<Result<T, &'static str>, String> {
    if *g(&st.enabled) == Some(false) {
        return Ok(Err("off"));
    }
    let result = {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else {
            return Ok(Err("unavailable"));
        };
        // A first build (or a rebuild) still misses mail the scan finds.
        match db::first_pass_done_checked(conn) {
            Ok(false) => return Ok(Err("building")),
            Err(e) => Err(e),
            Ok(true) => query(conn),
        }
    };
    match result {
        Ok(result) => Ok(Ok(result)),
        Err(error) => {
            request_recovery(st);
            Err(error)
        }
    }
}

/// How many indexed messages there are, over every account: the `N` the
/// view builder weighs a word's document frequency against.
pub(crate) fn total_docs(st: &SearchIndexState) -> Result<Result<u64, &'static str>, String> {
    with_ready_index(st, |conn| {
        conn.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0))
            .map(|n| n.max(0) as u64)
            .map_err(|e| e.to_string())
    })
}

/// What the index holds of one message, for the view builder.
pub(crate) struct IndexedMessage {
    /// Its body text is in the index (`BODY_INDEXED`), so a word of it the
    /// index has never seen is noise rather than mail not read yet. Part of
    /// the `views.keywords` cache key: the indexer reaching the body retires
    /// the answer worked out before it did.
    pub body_indexed: bool,
    /// The Message-ID indexed for this uid: a uid reused after a mailbox
    /// reset is a different message.
    pub message_id: Option<String>,
}

/// The index's row for one message (`None` when it has none), or why the
/// index cannot answer. Also the readiness gate a cached answer goes through.
pub(crate) fn indexed_message(
    st: &SearchIndexState,
    account_id: &str,
    mailbox: &str,
    uid: u32,
) -> Result<Result<Option<IndexedMessage>, &'static str>, String> {
    let vault_dir = core::text::vault_dir_name(mailbox);
    with_ready_index(st, |conn| {
        conn.prepare_cached(
            "SELECT body_state, message_id FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3 LIMIT 1",
        )
        .and_then(|mut stmt| {
            stmt.query_row(rusqlite::params![account_id, vault_dir, uid], |r| {
                Ok(IndexedMessage {
                    body_indexed: r.get::<_, i64>(0)? == reconcile::BODY_INDEXED,
                    message_id: r.get::<_, Option<String>>(1)?,
                })
            })
            .optional()
        })
        .map_err(|e| e.to_string())
    })
}

/// Every account the index holds mail for, for a request that names none.
pub(crate) fn indexed_accounts(st: &SearchIndexState) -> Result<Result<Vec<String>, &'static str>, String> {
    with_ready_index(st, |conn| {
        conn.prepare_cached("SELECT DISTINCT account_id FROM messages ORDER BY account_id")
            .and_then(|mut stmt| stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>())
            .map_err(|e| e.to_string())
    })
}

/// How many indexed messages hold `term`, matched the way a search for it
/// is (`query::word_clause`): 3+ characters is a phrase in the trigram
/// table, a shorter CJK word is its characters in the unicode61 one. Counting
/// stops at `cap` (`keywords::df_cap`): past it the word is cut whatever its
/// exact count, and a word in half the mail is half the index to walk. One
/// lock hold per term, so the indexer and a click get the lock between probes.
pub(crate) fn term_doc_count(
    st: &SearchIndexState,
    term: &str,
    cap: Option<u64>,
) -> Result<Result<u64, &'static str>, String> {
    let (sql, needle) = if term.chars().count() >= 3 {
        (
            "SELECT count(*) FROM (SELECT 1 FROM msg_fts WHERE msg_fts MATCH ?1 LIMIT ?2)",
            core::query::fts_string(term),
        )
    } else if term.chars().any(core::text::is_cjk) {
        (
            "SELECT count(*) FROM (SELECT 1 FROM msg_cjk WHERE msg_cjk MATCH ?1 LIMIT ?2)",
            core::query::fts_string(&core::text::cjk_units(term)),
        )
    } else {
        // Under a trigram and not CJK: no table can count it.
        return Ok(Ok(0));
    };
    // SQLite reads a negative LIMIT as none.
    let limit: i64 = cap.map_or(-1, |cap| i64::try_from(cap).unwrap_or(i64::MAX));
    with_ready_index(st, |conn| {
        conn.prepare_cached(sql)
            .and_then(|mut stmt| stmt.query_row(rusqlite::params![needle, limit], |r| r.get::<_, i64>(0)))
            .map(|n| n.max(0) as u64)
            .map_err(|e| e.to_string())
    })
}

pub fn search_reply(st: &SearchIndexState, request: &core::query::SearchRequest) -> Result<serde_json::Value, String> {
    let result = match search_page_reply(st, request)? {
        Ok(result) => result,
        Err(reason) => return Ok(serde_json::json!({ "available": false, "reason": reason })),
    };
    let rows = assemble_rows(&result.page);
    let counts = {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else {
            return Ok(serde_json::json!({ "available": false, "reason": "unavailable" }));
        };
        db::counts_checked(conn)
    };
    let counts = match counts {
        Ok(counts) => counts,
        Err(error) => {
            request_recovery(st);
            return Err(error);
        }
    };
    let uncovered_vault_dirs = result.coverage.uncovered_vault_dirs.clone();
    Ok(serde_json::json!({
        "available": true,
        "mode": "index",
        "rows": rows,
        "total": result.page.total,
        "coverage": result.coverage,
        "uncoveredVaultDirs": uncovered_vault_dirs,
        "indexed": counts.indexed,
        "totalMessages": counts.total,
        "complete": counts.total > 0 && counts.indexed >= counts.total,
    }))
}

/// Forget the tags and custom field values of messages this account no longer
/// has anywhere.
///
/// A move is a removal plus an insertion, and the two halves can land in
/// either order, so "its row was removed" is never on its own a reason to
/// forget what a person wrote about a message. Every candidate is checked
/// against the whole account first — and that check happens here, while the
/// index lock is held, *before* `app.db` is opened, so no path in the daemon
/// ever holds both the other way round.
pub fn prune_metadata(st: &SearchIndexState, account_id: &str, removed_keys: &[String]) -> Result<usize, String> {
    if removed_keys.is_empty() {
        return Ok(0);
    }
    let gone: Vec<String> = {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else { return Ok(0) };
        let mut stmt = conn
            .prepare_cached(&format!(
                "SELECT EXISTS(SELECT 1 FROM messages m WHERE m.account_id = ?1 AND {} = ?2)",
                core::query::MSG_KEY_SQL
            ))
            .map_err(|e| e.to_string())?;
        let mut gone = Vec::new();
        for key in removed_keys {
            let still_here: i64 = stmt.query_row((account_id, key), |r| r.get(0)).map_err(|e| e.to_string())?;
            if still_here == 0 {
                gone.push(key.clone());
            }
        }
        gone
    };
    mailvault_core::app_db::with(&st.app_dir, |conn| mailvault_core::app_db::metadata::prune(conn, account_id, &gone))
}

/// Lookups per index lock hold in `known_message_ids` and `message_id_twins`:
/// a foreground read waits at most one chunk behind a whole selection's.
pub(crate) const LOOKUP_UNIT: usize = 200;

/// What the index holds for `uids` of one folder: the row's `Message-ID`, or
/// `None` for a row that has none. A uid absent from the map is one the index
/// has no row for at all — the caller must not invent a key for it.
///
/// `Err` while the index is closed, so a caller that would otherwise read
/// "nothing is indexed" as "nothing exists" stops instead.
pub fn known_message_ids(
    st: &SearchIndexState,
    account_id: &str,
    mailbox: &str,
    uids: &[u32],
) -> Result<std::collections::HashMap<u32, Option<String>>, String> {
    if uids.is_empty() && lock(&st.db).is_none() {
        return Err("search index is not open".into());
    }
    let vault_dir = core::text::vault_dir_name(mailbox);
    let mut out = std::collections::HashMap::new();
    // One chunk per lock hold, released between chunks.
    for chunk in uids.chunks(LOOKUP_UNIT) {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else { return Err("search index is not open".into()) };
        #[cfg(test)]
        st.lookup_holds.fetch_add(1, SeqCst);
        let mut stmt = conn
            .prepare_cached("SELECT message_id FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3")
            .map_err(|e| e.to_string())?;
        for uid in chunk {
            let found: Option<Option<String>> = stmt
                .query_row((account_id, vault_dir.as_str(), *uid), |r| r.get::<_, Option<String>>(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(message_id) = found {
                out.insert(*uid, message_id);
            }
        }
    }
    Ok(out)
}

/// The account's other vault copies of `message_ids`: `(vault_dir, uid,
/// message_id)` for every indexed row of `account_id` whose Message-ID is one
/// of them, outside `except_dir` (the folder the caller already holds). A
/// Gmail message has one copy per label folder (INBOX, All Mail, Bin), all
/// under one Message-ID. Looked up through `messages_msgid`; never another
/// account's rows. `Err` while the index is closed.
pub fn message_id_twins(
    st: &SearchIndexState,
    account_id: &str,
    except_dir: &str,
    message_ids: &[String],
) -> Result<Vec<(String, u32, String)>, String> {
    let ids: Vec<&String> = message_ids.iter().filter(|id| !id.trim().is_empty()).collect();
    if ids.is_empty() && lock(&st.db).is_none() {
        return Err("search index is not open".into());
    }
    let mut out = Vec::new();
    // One chunk per lock hold, released between chunks.
    for chunk in ids.chunks(LOOKUP_UNIT) {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else { return Err("search index is not open".into()) };
        #[cfg(test)]
        st.lookup_holds.fetch_add(1, SeqCst);
        let mut stmt = conn
            .prepare_cached("SELECT vault_dir, uid FROM messages WHERE account_id = ?1 AND message_id = ?2 AND vault_dir <> ?3")
            .map_err(|e| e.to_string())?;
        for id in chunk {
            let rows = stmt
                .query_map((account_id, id.as_str(), except_dir), |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (dir, uid) = row.map_err(|e| e.to_string())?;
                out.push((dir, uid, (*id).clone()));
            }
        }
    }
    Ok(out)
}

/// The messages behind `gone` (mailbox to uids), deleted in the app, as their
/// other copies are recognized by. One read here before is remembered: its own
/// row leaves the index sooner than its copies do.
pub fn gone_messages(st: &SearchIndexState, account_id: &str, gone: &std::collections::HashMap<String, Vec<u32>>) -> Vec<core::query::GoneMessage> {
    let at = |mailbox: &str, uid: u32| (account_id.to_owned(), mailbox.to_owned(), uid);
    let mut seen = g(&st.gone_seen);
    for (mailbox, uids) in gone {
        let unread: Vec<u32> = uids.iter().copied().filter(|uid| !seen.contains_key(&at(mailbox, *uid))).collect();
        for chunk in unread.chunks(LOOKUP_UNIT) {
            let guard = lock(&st.db);
            let Some(conn) = guard.as_ref() else { break };
            match core::query::gone_messages(conn, account_id, mailbox, chunk) {
                Ok(found) => seen.extend(found.into_iter().map(|(uid, m)| (at(mailbox, uid), m))),
                Err(e) => tracing::warn!("[search-index] deleted messages in {mailbox} not looked up: {e}"),
            }
        }
    }
    gone.iter().flat_map(|(mailbox, uids)| uids.iter().filter_map(|uid| seen.get(&at(mailbox, *uid)).cloned()).collect::<Vec<_>>()).collect()
}

/// `Ok` while the index is on and indexing message bodies: the condition
/// Index Only eviction needs before it asks `body_indexed_uids`.
pub fn indexes_bodies(st: &SearchIndexState) -> Result<(), String> {
    if *g(&st.enabled) != Some(true) {
        return Err("the search index is off".into());
    }
    if g(&st.config).as_ref().map(|c| c.bodies) != Some(true) {
        return Err("the search index does not index message bodies".into());
    }
    Ok(())
}

/// The uids of one folder whose index row holds the message's body text
/// (`BODY_INDEXED`): what Index Only may evict, since search keeps finding
/// them by their text once the file is gone. `Err` while the index is
/// closed, switched off, or not indexing bodies at all: an Index Only
/// account then evicts nothing.
pub fn body_indexed_uids(st: &SearchIndexState, account_id: &str, mailbox: &str) -> Result<std::collections::HashSet<u32>, String> {
    indexes_bodies(st)?;
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Err("search index is not open".into()) };
    let vault_dir = core::text::vault_dir_name(mailbox);
    let mut stmt = conn
        .prepare_cached("SELECT uid FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND body_state = ?3")
        .map_err(|e| e.to_string())?;
    let uids = stmt
        .query_map((account_id, vault_dir.as_str(), reconcile::BODY_INDEXED), |r| r.get::<_, u32>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    Ok(uids)
}

/// Whether the index holds any row at all for an account. An account it knows
/// nothing about is one whose folders have not been indexed yet, which is not
/// the same answer as "these messages are gone".
pub fn holds_account(st: &SearchIndexState, account_id: &str) -> Result<bool, String> {
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Err("search index is not open".into()) };
    conn.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE account_id = ?1)", [account_id], |r| r.get::<_, i64>(0))
        .map(|n| n == 1)
        .map_err(|e| e.to_string())
}

/// Remove only this retired account's indexed messages and scan markers.
/// An unopened persisted index is an unknown residual for explicit retry.
/// Waits out a compaction (`forget_uids` says why); callers are on blocking threads.
pub fn forget_account(st: &SearchIndexState, account_id: &str) -> Result<(), String> {
    let _rewrite_done = st.switch.hold_rewrite();
    let mut guard = lock(&st.db);
    let Some(conn) = guard.as_mut() else {
        let file = st.vault_root.join(db::DB_DIR).join(db::DB_FILE);
        return if file.exists() { Err("search index unavailable".into()) } else { Ok(()) };
    };
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM msg_fts WHERE rowid IN (SELECT id FROM messages WHERE account_id = ?1)", [account_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM msg_cjk WHERE rowid IN (SELECT id FROM messages WHERE account_id = ?1)", [account_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM messages WHERE account_id = ?1", [account_id]).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM mailbox_scan WHERE account_id = ?1", [account_id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    let remains: i64 = conn.query_row("SELECT COUNT(*) FROM messages WHERE account_id = ?1", [account_id], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if remains == 0 { Ok(()) } else { Err("search index rows remain".into()) }
}

/// Notes to Self's raw candidates: every message this index says came from
/// `sql_own` with a non-empty recipient list. `[]` while the index is off or
/// closed — the board is a convenience view, not a claim about the mail.
pub fn notes_candidates(
    st: &SearchIndexState,
    sql_own: &std::collections::HashSet<String>,
) -> Result<Vec<core::query::NoteCandidate>, String> {
    if *g(&st.enabled) == Some(false) {
        return Ok(Vec::new());
    }
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Ok(Vec::new()) };
    core::query::notes_to_self_candidates(conn, sql_own)
}

/// The view editor's sender suggestions. None while the index is off or
/// closed: a suggestion list is a convenience, not a claim about the mail.
pub fn suggest_senders(
    st: &SearchIndexState,
    accounts: &[String],
    prefix: &str,
    limit: usize,
) -> Result<Vec<core::query::SenderSuggestion>, String> {
    if *g(&st.enabled) == Some(false) {
        return Ok(Vec::new());
    }
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Ok(Vec::new()) };
    core::query::suggest_senders(conn, accounts, prefix, limit)
}

/// The view editor's query-field suggestions (words/phrases from subjects and
/// attachment names). None while the index is off or closed, same as
/// `suggest_senders`.
pub fn suggest_terms(
    st: &SearchIndexState,
    accounts: &[String],
    prefix: &str,
    offset: usize,
    limit: usize,
) -> Result<Vec<core::query::TermSuggestion>, String> {
    if *g(&st.enabled) == Some(false) {
        return Ok(Vec::new());
    }
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Ok(Vec::new()) };
    core::query::suggest_terms(conn, accounts, prefix, offset, limit)
}

/// The search bar's typeahead (`search.suggest`). Asked on every pause in
/// typing, so it never waits on the index: a sweep batch holding it gets
/// ~100 ms, then the keystroke goes without suggestions, the same way a list
/// read goes without its preview line (`attach_snippets`). Nothing while the
/// index is off, closed or failing: a suggestion list is a convenience, not a
/// claim about the mail.
pub fn suggest_search(st: &SearchIndexState, accounts: &[String], mailboxes: &[String], prefix: &str, limit: usize) -> Vec<core::query::SearchSuggestion> {
    if *g(&st.enabled) == Some(false) || prefix.trim().is_empty() {
        return Vec::new();
    }
    let ask = |conn: Option<&rusqlite::Connection>| {
        conn.and_then(|c| core::query::suggest_search(c, accounts, mailboxes, prefix, limit).ok()).unwrap_or_default()
    };
    for _ in 0..20 {
        match st.db.try_lock() {
            Ok(guard) => return ask(guard.as_ref()),
            Err(std::sync::TryLockError::Poisoned(p)) => return ask(p.into_inner().as_ref()),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    Vec::new()
}

/// `folders.activity`: the newest message date (ms) of each folder path, for the Smart folder mode.
/// Paths without a row are left out; `None` when the index cannot answer (off, closed, busy for
/// longer than a background caller should wait, failing). The caller treats that as "unknown".
pub fn folder_activity(st: &SearchIndexState, account_id: &str, paths: &[String]) -> Option<std::collections::HashMap<String, i64>> {
    if *g(&st.enabled) == Some(false) {
        return None;
    }
    let dirs: Vec<String> = paths.iter().map(|p| core::text::vault_dir_name(p)).collect();
    let ask = |conn: Option<&rusqlite::Connection>| -> Option<std::collections::HashMap<String, i64>> {
        let newest: std::collections::HashMap<String, i64> = core::query::newest_for_mailboxes(conn?, account_id, &dirs).ok()?.into_iter().collect();
        Some(paths.iter().filter_map(|p| newest.get(&core::text::vault_dir_name(p)).map(|ms| (p.clone(), *ms))).collect())
    };
    // A sweep batch may hold the index: wait a few seconds at most, then say unknown.
    for _ in 0..100 {
        match st.db.try_lock() {
            Ok(guard) => return ask(guard.as_ref()),
            Err(std::sync::TryLockError::Poisoned(p)) => return ask(p.into_inner().as_ref()),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    None
}

/// The index's list rows for `uids` of one folder: `row_json` (headers,
/// attachments list, no body) with `flags` and `isArchived` read off the
/// CURRENT filename, so a flag rename since the last sweep is not stale here.
/// Only uids the index holds, in request order; the caller reads the rest
/// from their files. Empty while the index is closed. Replaces the
/// archived-headers cache file, which was these rows with a second copy of
/// the body text.
pub fn rows_reply(st: &SearchIndexState, account_id: &str, mailbox: &str, uids: &[u32]) -> Vec<serde_json::Value> {
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return Vec::new() };
    let vault_dir = core::text::vault_dir_name(mailbox);
    let rows = (|| -> Result<Vec<Value>, String> {
        let mut stmt = conn.prepare_cached("SELECT filename, row_json, flags, message_id FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3").map_err(|e| e.to_string())?;
        let mut rows = Vec::new();
        for uid in uids {
            let Some((filename, row_json, letters, column_mid)) = stmt.query_row((account_id, vault_dir.as_str(), *uid), |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?))).optional().map_err(|e| e.to_string())? else { continue };
            let Ok(mut row) = serde_json::from_str::<serde_json::Value>(&row_json) else { continue };
            // A JMAP record's name holds no flags: the row's letters answer for it.
            let flags = message_store::listed_flags(&filename, &letters);
            let Some(obj) = row.as_object_mut() else { continue };
            fill_message_id(obj, column_mid.as_deref());
            obj.insert("uid".into(), (*uid).into());
            obj.insert("isArchived".into(), flags.iter().any(|f| f == "archived").into());
            obj.insert("flags".into(), serde_json::json!(flags));
            // A vault row names its message; its generation is pending.
            let _ = mailvault_core::row_identity::stamp(&mut row, account_id, mailbox, None);
            rows.push(row);
        }
        Ok(rows)
    })();
    match rows {
        Ok(rows) => rows,
        Err(e) => {
            warn!("vault_rows: {e}");
            drop(guard);
            request_recovery(st);
            Vec::new()
        }
    }
}

fn yes() -> bool {
    true
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigArgs {
    #[serde(default = "yes")]
    pub enabled: bool,
    pub bodies: bool,
    #[serde(default)]
    pub attachments: bool,
    #[serde(default)]
    pub image_text: bool,
}

pub(crate) struct SweepOutcome {
    pub parsed: usize,
    pub completed: bool,
    pub success: bool,
    pub error: Option<String>,
}

fn send(st: &SearchIndexState, s: Signal) {
    if let Some(tx) = g(&st.signals).as_ref() {
        let _ = tx.send(s);
    }
}

fn set_error(st: &SearchIndexState, detail: impl Into<String>) {
    *g(&st.error_detail) = Some(detail.into());
    *g(&st.phase) = "error";
}

fn clear_error(st: &SearchIndexState) {
    *g(&st.error_detail) = None;
}

/// A runtime query/status failure wakes the existing worker once. The caller
/// must release the SQLite guard before calling this.
fn request_recovery(st: &SearchIndexState) {
    if *g(&st.enabled) != Some(true) {
        return;
    }
    if st.recovery_queued.swap(true, SeqCst) {
        return;
    }
    clear_error(st);
    *g(&st.phase) = "recovering";
    st.interrupt.store(true, SeqCst);
    send(st, Signal::Recover);
}

pub(crate) fn request_search_recovery(st: &SearchIndexState) {
    request_recovery(st);
}

/// The vault's files are moving; its reopen() queues the open for afterwards.
/// Before the root is resolved and quick_check runs: a close() from here on
/// makes this open stale. Never opens while unconfigured or off (spec §5.5).
pub(crate) fn open_into(st: &SearchIndexState) -> Result<(), db::OpenError> {
    if st.switch.is_switching() {
        *g(&st.phase) = "recovering";
        return Ok(());
    }
    if *g(&st.enabled) != Some(true) {
        return Ok(()); // unconfigured or off: never create the file
    }
    if !st.mail_dir_ok {
        *g(&st.root) = None;
        let error = db::OpenError::Io("mail vault is unavailable".into());
        set_error(st, error.to_string());
        return Err(error);
    }
    let switch_gen = st.switch.current();
    let operation_gen = st.operation_generation.load(SeqCst);
    *lock(&st.db) = None; // one connection per file: a stale exclusive lock would make this open BUSY
    *g(&st.phase) = "recovering";
    clear_error(st);
    match db::open(&st.vault_root) {
        Ok(conn) => {
            #[cfg(test)]
            if let Some(hook) = g(&st.open_before_install_hook).clone() {
                hook();
            }
            if st.operation_generation.load(SeqCst) != operation_gen || *g(&st.enabled) != Some(true) {
                return Ok(()); // explicit off/Delete/Rebuild arrived during open
            }
            if !install_if_current(&st.db, &st.switch, switch_gen, conn) { return Ok(()) }
            *g(&st.root) = Some(st.vault_root.clone());
            // Configure can be accepted while open runs without taking the DB
            // mutex. Recheck its generation after installation and discard the
            // connection if a newer off/Delete won.
            if st.switch.current() != switch_gen || st.operation_generation.load(SeqCst) != operation_gen || *g(&st.enabled) != Some(true) {
                *lock(&st.db) = None;
                *g(&st.root) = None;
                *g(&st.phase) = if *g(&st.enabled) == Some(false) { "off" } else { "recovering" };
            }
            Ok(())
        }
        Err(e) => {
            warn!("search index open failed: {e}");
            *g(&st.root) = None;
            set_error(st, e.to_string());
            Err(e)
        }
    }
}

/// Before a vault operation: stop the sweep and release the files. Waits on
/// the DB mutex, so callers run it on a blocking thread. Until `reopen`, no
/// open in flight installs its connection and the worker neither sweeps nor deletes.
pub fn close(st: &SearchIndexState) {
    st.interrupt.store(true, SeqCst); // a running sweep stops at its next check
    st.switch.begin_switch(&st.db); // drop = checkpoint + remove -wal
    *g(&st.root) = None;
}

/// After a vault operation, success or not: the worker opens whatever root is
/// current then. Status reports `available: false` until it has.
pub fn reopen(st: &SearchIndexState) {
    st.switch.end_switch();
    send(st, Signal::Reopen);
}

/// A vault writer changed `mailbox`: reconcile that folder soon. A channel
/// send, so a writer never waits on the index.
pub fn nudge(st: &SearchIndexState, account_id: &str, mailbox: &str) {
    send(st, Signal::Nudge { account_id: account_id.into(), vault_dir: core::text::vault_dir_name(mailbox) });
}

/// Drop the index rows of files a delete just removed. A folder's pass keeps
/// the row of a gone file while the header cache cannot vouch for the whole
/// folder (Gmail's All Mail, partly cached): that is an evicted copy to it, so
/// a deleted message would stay in every view. The deleter knows better. A
/// closed index is a no-op; its next pass decides. A compaction has the
/// connection out of the slot without the index being closed, so this waits
/// for it (rewrite lock first, as `begin_switch`); callers are on blocking threads.
pub fn forget_uids(st: &SearchIndexState, account_id: &str, mailbox: &str, uids: &[u32]) {
    let _rewrite_done = st.switch.hold_rewrite();
    let guard = lock(&st.db);
    let Some(conn) = guard.as_ref() else { return };
    for uid in uids {
        if let Err(e) = core::writer::forget(conn, account_id, mailbox, *uid) {
            warn!("search index {account_id}/{mailbox}: uid {uid} not forgotten: {e}");
        }
    }
}

/// Stamp each header row of one folder with the list's preview line
/// (`previewText`, the index's `messages.snippet`), for the rows the index has
/// read a body for. Its own name, not `snippet`: vault rows already carry
/// one, and every reader of that must keep seeing exactly what it saw. One
/// query per call. A list read never waits on a sweep: the index is tried for at most
/// ~50 ms, and rows it cannot answer for go out as they are, without one.
pub fn attach_snippets(st: &SearchIndexState, account_id: &str, mailbox: &str, rows: &mut [Value]) {
    let uids: Vec<u32> = rows.iter().filter_map(|r| r.get("uid")?.as_u64()).map(|u| u as u32).collect();
    if uids.is_empty() {
        return;
    }
    let Some(found) = snippets_within(st, account_id, mailbox, &uids, 10).filter(|f| !f.is_empty()) else { return };
    for row in rows.iter_mut() {
        let snippet = row.get("uid").and_then(Value::as_u64).and_then(|u| found.get(&(u as u32)));
        if let (Some(snippet), Some(obj)) = (snippet, row.as_object_mut()) {
            obj.insert("previewText".into(), Value::String(snippet.clone()));
        }
    }
}

/// The index's preview lines of `uids` in one folder, trying its lock up to
/// `tries` times 5 ms apart; `None` when it stayed busy or is closed.
pub fn snippets_within(st: &SearchIndexState, account_id: &str, mailbox: &str, uids: &[u32], tries: usize) -> Option<std::collections::HashMap<u32, String>> {
    let vault_dir = core::text::vault_dir_name(mailbox);
    for _ in 0..tries {
        match st.db.try_lock() {
            Ok(guard) => return guard.as_ref().and_then(|c| db::snippets(c, account_id, &vault_dir, uids).ok()),
            Err(std::sync::TryLockError::Poisoned(p)) => return p.into_inner().as_ref().and_then(|c| db::snippets(c, account_id, &vault_dir, uids).ok()),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    None
}

/// A change wider than one folder (a mailbox rename moves whole directories): a full pass soon.
pub fn sweep_soon(st: &SearchIndexState) {
    send(st, Signal::Sweep);
}

pub fn configure(st: &SearchIndexState, args: ConfigArgs) {
    *g(&st.config) = Some(IndexConfig { bodies: args.bodies, attachments: args.attachments, image_text: args.image_text });
    {
        let mut enabled = g(&st.enabled);
        let before = std::mem::replace(&mut *enabled, Some(args.enabled));
        // An already-off config is idempotent. In particular, a delayed settings
        // hook must not invalidate a destroy that has already claimed the off generation.
        if !args.enabled && before != Some(false) {
            st.operation_generation.fetch_add(1, SeqCst);
        }
    }
    st.interrupt.store(true, SeqCst); // stop a running sweep at its next batch
    send(st, Signal::Configure);
}

pub fn rebuild(st: &SearchIndexState) {
    *g(&st.enabled) = Some(true);
    if g(&st.config).is_none() {
        *g(&st.config) = Some(IndexConfig { bodies: true, attachments: false, image_text: false });
    }
    st.operation_generation.fetch_add(1, SeqCst);
    st.rebuild_pending.store(true, SeqCst);
    st.recovery_queued.store(false, SeqCst);
    clear_error(st);
    *g(&st.phase) = "recovering";
    st.interrupt.store(true, SeqCst);
    send(st, Signal::Rebuild);
}

/// Blocking (waits for the worker): call from spawn_blocking.
pub fn destroy(st: &SearchIndexState, timeout: Duration) -> Value {
    if st.switch.is_switching() {
        return serde_json::json!({"ok": false, "error": "searchIndex.busy"});
    }
    let (before, generation) = {
        let mut enabled = g(&st.enabled);
        let before = std::mem::replace(&mut *enabled, Some(false));
        let generation = st.operation_generation.fetch_add(1, SeqCst) + 1;
        st.destroy_generation.store(generation, SeqCst);
        (before, generation)
    };
    st.rebuild_pending.store(false, SeqCst);
    clear_error(st);
    let (tx, rx) = mpsc::channel();
    g(&st.destroy_reply).push(tx);
    st.interrupt.store(true, SeqCst);
    send(st, Signal::Destroy);
    match rx.recv_timeout(timeout) {
        Ok(Ok(())) => serde_json::json!({"ok": true}),
        Ok(Err(key)) => {
            if key == "searchIndex.busy" && st.operation_generation.load(SeqCst) == generation {
                // A switch began after the check above: nothing was deleted, so nothing is off.
                let mut enabled = g(&st.enabled);
                if *enabled == Some(false) {
                    *enabled = before;
                }
            }
            serde_json::json!({"ok": false, "error": key})
        }
        Err(_) => serde_json::json!({"ok": false, "error": "searchIndex.destroyFailed"}),
    }
}

/// Runs on the worker only, so no second thread touches the files.
fn destroy_index(st: &SearchIndexState, operation_gen: u64) -> Result<(), &'static str> {
    // Review I1: while the vault is unreachable, `st.vault_root` is the
    // app-data FALLBACK root `resolve_mail_dir` hands back, never the real
    // vault. Unlinking there and reporting success would "delete" nothing
    // that matters while the real index survives untouched — worse than an
    // honest failure. `rebuild_index` is already safe here (it reads `root`,
    // which is `None` while unreachable, and returns early); this mirrors it.
    if !st.mail_dir_ok {
        return Err("searchIndex.destroyFailed");
    }
    let mut guard = lock(&st.db);
    let gen = st.switch.current();
    if st.switch.is_switching() || st.operation_generation.load(SeqCst) != operation_gen {
        return Err("searchIndex.busy");
    }
    *guard = None; // drop = checkpoint; keep the mutex through unlinking so a switch cannot begin mid-delete
    *g(&st.root) = None;
    let dir = st.vault_root.join(db::DB_DIR);
    // Reverse order (journal, shm, wal, then the database file itself): an
    // abort mid-delete (a switch starting between two unlinks) never leaves a
    // -wal without the index.db it belongs to.
    for suffix in ["-journal", "-shm", "-wal", ""] {
        // A vault operation may start between the check above and this unlink.
        if st.switch.is_switching() || st.switch.current() != gen || st.operation_generation.load(SeqCst) != operation_gen {
            return Err("searchIndex.busy");
        }
        let path = dir.join(format!("{}{suffix}", db::DB_FILE));
        if let Err(e) = std::fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                warn!("search index destroy: cannot remove {}: {e}", path.display());
                let detail = format!("could not remove {}: {e}", path.display());
                drop(guard);
                set_error(st, detail);
                emit(st);
                return Err("searchIndex.destroyFailed");
            }
        }
    }
    drop(guard);
    *g(&st.phase) = "off";
    clear_error(st);
    emit(st);
    Ok(())
}

pub fn start(st: Arc<SearchIndexState>) {
    let (tx, rx) = mpsc::channel::<Signal>();
    *g(&st.signals) = Some(tx);
    let spawned = std::thread::Builder::new().name("search-index".into()).spawn(move || {
        #[cfg(target_os = "macos")]
        unsafe {
            libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_BACKGROUND, 0);
        }
        info!("search index worker started");
        worker(&st, rx);
    });
    if let Err(e) = spawned {
        warn!("search index worker did not start: {e}");
    }
}

fn worker(st: &SearchIndexState, rx: mpsc::Receiver<Signal>) {
    let mut last_full = Instant::now();
    let mut failed_attempts = 0usize;
    let mut next_retry: Option<Instant> = None;
    loop {
        let enabled = *g(&st.enabled);
        let retrying = enabled == Some(true) && (*g(&st.phase) == "error" || lock(&st.db).is_none());
        let retry_index = failed_attempts.saturating_sub(1).min(RETRY_DELAYS.len() - 1);
        let retry_delay = RETRY_DELAYS[retry_index];
        // An interrupt still set here arrived after the last drain: its signal was
        // either drained already (its pass was cut short) or is queued. Go again now.
        let first = if st.interrupt.load(SeqCst) {
            Signal::Sweep
        } else {
            // Counted from the last full pass, so a stream of nudges cannot postpone it.
            let wait = if retrying {
                next_retry.map_or(retry_delay, |deadline| deadline.saturating_duration_since(Instant::now()))
            } else {
                SWEEP_EVERY.saturating_sub(last_full.elapsed())
            };
            match rx.recv_timeout(wait) {
                Ok(s) => s,
                Err(mpsc::RecvTimeoutError::Timeout) => if retrying { Signal::Recover } else { Signal::Sweep },
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        };
        // Cleared before the drain: a configure/rebuild that lands after this either
        // is drained now or leaves `interrupt` set and a queued signal.
        st.interrupt.store(false, SeqCst);
        // A burst of two or more nudges waits up to COALESCE for the nudges behind it; a lone nudge runs now.
        let signals = collect_burst(first, &rx, COALESCE);
        let explicit = signals.iter().any(|signal| matches!(signal, Signal::Configure | Signal::Rebuild | Signal::Destroy | Signal::Reopen));
        if retrying && next_retry.is_some_and(|deadline| Instant::now() < deadline) && !explicit {
            continue; // the bounded full retry subsumes queued nudges/sweeps/recovery wakes
        }
        // Once the bounded delay expires, any admitted automatic wake is the
        // retry: do not let a scoped nudge clear an error while failed work in
        // another mailbox remains pending.
        let retry_due = retrying && next_retry.map_or(true, |deadline| Instant::now() >= deadline);
        let Plan { reopen, rebuild, recover, destroy, only } = plan(signals);
        if rebuild {
            failed_attempts = 0;
            next_retry = None;
        }
        if destroy {
            next_retry = None;
            let outcome = destroy_index(st, st.destroy_generation.load(SeqCst));
            let waiting = std::mem::take(&mut *g(&st.destroy_reply));
            for tx in waiting {
                let _ = tx.send(outcome);
            }
            if *g(&st.enabled) != Some(true) {
                continue;
            }
            // A configure {enabled:true} landed behind the destroy: plan() dropped its Reopen.
        }
        // Keep an explicit rebuild request through a temporary vault move.
        // Its queued signal can be consumed while switching, so the operation
        // flag is the durable intent until a rebuild actually succeeds.
        let rebuild = rebuild || (!st.switch.is_switching() && st.rebuild_pending.load(SeqCst));
        let enabled = *g(&st.enabled) == Some(true);
        let closed = enabled && lock(&st.db).is_none();
        let first_pass_missing = if enabled {
            let guard = lock(&st.db);
            guard.as_ref().map_or(true, |conn| !db::first_pass_done_checked(conn).unwrap_or(false))
        } else {
            false
        };
        let full = needs_full(last_full.elapsed(), only.is_none() || reopen || destroy || rebuild || recover || retry_due || closed || first_pass_missing);
        #[cfg(test)]
        st.worker_passes.fetch_add(1, SeqCst);
        let healthy = run_pass(st, reopen || destroy || retry_due, rebuild, recover || retry_due, if full { None } else { only });
        let completed_full_pass = healthy && full && !st.interrupt.load(SeqCst) && *g(&st.phase) == "idle";
        if completed_full_pass {
            failed_attempts = 0;
            next_retry = None;
            st.recovery_queued.store(false, SeqCst);
        } else if !healthy && !st.interrupt.load(SeqCst) {
            failed_attempts = failed_attempts.saturating_add(1);
            if *g(&st.phase) == "error" || (*g(&st.enabled) == Some(true) && lock(&st.db).is_none()) {
                let delay_index = failed_attempts.saturating_sub(1).min(RETRY_DELAYS.len() - 1);
                next_retry = Some(Instant::now() + RETRY_DELAYS[delay_index]);
            }
        }
        // Not cut short = complete. A pass skipped because the index is unconfigured
        // or closed counts too: the configure or reopen that changes that forces its
        // own full pass. Resetting here is also what keeps a zero timeout from spinning.
        if full && healthy && !st.interrupt.load(SeqCst) {
            last_full = Instant::now();
        }
    }
}

fn run_pass(st: &SearchIndexState, reopen: bool, rebuild: bool, recover: bool, only: Option<Vec<(String, String)>>) -> bool {
    if st.switch.is_switching() {
        return true; // the vault operation's reopen() sends a Reopen, which is a full pass
    }
    let enabled = *g(&st.enabled);
    let closed = enabled == Some(true) && lock(&st.db).is_none();
    if *g(&st.enabled) != Some(true) {
        // Off: release a connection a configure {enabled:false} left open, once.
        if lock(&st.db).take().is_some() {
            *g(&st.root) = None;
            *g(&st.phase) = "off";
            clear_error(st);
            emit(st);
        }
        return true;
    }
    if enabled.is_none() { return true; }
    let Some(config) = *g(&st.config) else { return true }; // nothing until the frontend configures
    let operation_gen = st.operation_generation.load(SeqCst);
    let rebuild = rebuild || st.rebuild_pending.load(SeqCst);
    if rebuild {
        if let Err(error) = rebuild_index(st, operation_gen) {
            set_error(st, error);
            emit(st);
            return false;
        }
        st.rebuild_pending.store(false, SeqCst);
        if let Err(error) = open_into(st) {
            set_error(st, error.to_string());
            emit(st);
            return false;
        }
    } else if reopen || closed || recover {
        match open_into(st) {
            Ok(()) => {}
            Err(db::OpenError::Rebuildable(detail)) => {
                warn!("search index structure is not usable; rebuilding derived index: {detail}");
                if let Err(error) = rebuild_index(st, operation_gen) {
                    set_error(st, error);
                    emit(st);
                    return false;
                }
                if let Err(error) = open_into(st) {
                    set_error(st, error.to_string());
                    emit(st);
                    return false;
                }
            }
            Err(error) => {
                set_error(st, error.to_string());
                emit(st);
                return false;
            }
        }
    }
    // Read after a reopen or rebuild, which resolve the vault root afresh.
    let Some(root) = g(&st.root).clone() else { return *g(&st.phase) != "error" };
    let maildir = root.join("Maildir");

    // Every pass, not only after a configure: one drained while the index was
    // closed, or a toggle that lost a race with a vault switch, lands here.
    let action = {
        let guard = lock(&st.db);
        match guard.as_ref() {
            None => Err("search index closed".to_string()),
            Some(conn) => db::meta_get_checked(conn, "bodies_enabled").and_then(|stored| {
                let action = bodies_action(stored.as_deref(), config.bodies);
                if action == BodiesAction::RecordOnly {
                    db::meta_set(conn, "bodies_enabled", if config.bodies { "1" } else { "0" })
                        .map_err(|e| e.to_string())?;
                }
                Ok(action)
            }),
        }
    };
    let action = match action {
        Ok(action) => action,
        Err(error) => {
            set_error(st, format!("search index configuration read failed: {error}"));
            emit(st);
            return false;
        }
    };
    if action == BodiesAction::Toggle {
        match reconcile::set_bodies_enabled(&st.db, config.bodies) {
            Ok(()) => {}
            Err(e) if e.contains("closed") => return false,
            Err(e) => {
                set_error(st, format!("bodies toggle failed: {e}"));
                emit(st);
                return false;
            }
        }
    }
    let outcome = sweep(st, &maildir, config, if reopen || closed || recover || rebuild { None } else { only }, operation_gen);
    if let Some(error) = outcome.error {
        set_error(st, error);
        emit(st);
        return false;
    }
    if !outcome.success {
        return false;
    }
    // Attachment text extraction: gated on the same `attachments` toggle the
    // sweep above used to decide whether to write pending rows at all. Runs
    // under the same `conn` sweep just released, never a second connection.
    if config.attachments {
        let extractor = crate::attachment_extract::current_extractor();
        // config.attachments already reflects the JS-side premium check
        // (useSearchIndexConfig.js gates it on hasPremiumAccess); no
        // Rust-side general-premium entitlement exists to re-check here.
        let premium = true;
        let switch_gen = st.switch.current();
        match reconcile::run_pending_extractions(
                &st.db,
                premium,
                config.image_text,
                config.bodies,
                extractor,
                |account_id, vault_dir, uid, filename, part_index| {
                    yield_to_foreground(st);
                    read_attachment_part(&maildir, account_id, vault_dir, uid, filename, part_index)
                },
                &|| !st.interrupt.load(SeqCst)
                    && st.operation_generation.load(SeqCst) == operation_gen
                    && st.switch.current() == switch_gen
                    && !st.switch.is_switching(),
            ) {
            Ok(_) => {}
            Err(error) => {
                set_error(st, format!("attachment extraction failed: {error}"));
                emit(st);
                return false;
            }
        }
    }
    // Deferred optimize + VACUUM + WAL truncate after bodies-off, only when nothing is pending.
    if !st.interrupt.load(SeqCst) && st.operation_generation.load(SeqCst) == operation_gen {
        match reconcile::compact_if_pending(&st.db, &st.switch) {
            Ok(true) => emit(st),
            Ok(false) => {}
            Err(e) => {
                set_error(st, format!("search index compaction failed: {e}"));
                emit(st);
                return false;
            }
        }
    }
    if st.operation_generation.load(SeqCst) != operation_gen || st.interrupt.load(SeqCst) || *g(&st.enabled) != Some(true) {
        return false;
    }
    clear_error(st);
    *g(&st.phase) = "idle";
    emit(st);
    true
}

/// Delete the index files and open a fresh index. A file that will not go is
/// never reopened: the index stays unavailable instead.
fn rebuild_index(st: &SearchIndexState, operation_gen: u64) -> Result<(), String> {
    if !st.mail_dir_ok || st.switch.is_switching() {
        return Err("mail vault is unavailable or switching".into());
    }
    let gen = st.switch.current();
    let root = st.vault_root.clone();
    let mut guard = lock(&st.db);
    if st.switch.is_switching() || st.switch.current() != gen || st.operation_generation.load(SeqCst) != operation_gen || *g(&st.enabled) != Some(true) {
        return Err("search index rebuild was superseded".into());
    }
    *guard = None; // drop = checkpoint; keep the mutex through unlinking so a vault switch cannot start mid-delete
    *g(&st.root) = None;
    let dir = root.join(db::DB_DIR);
    // Reverse order, same reasoning as destroy_index.
    for suffix in ["-journal", "-shm", "-wal", ""] {
        // A vault operation may be copying these files, or `root` is no longer the vault.
        if st.switch.is_switching() || st.switch.current() != gen || st.operation_generation.load(SeqCst) != operation_gen || *g(&st.enabled) != Some(true) {
            return Err("search index rebuild was superseded".into());
        }
        let path = dir.join(format!("{}{suffix}", db::DB_FILE));
        if let Err(e) = std::fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                warn!("search index rebuild: cannot remove {}: {e}", path.display());
                drop(guard);
                set_error(st, format!("could not remove {}: {e}", path.display()));
                return Err(format!("could not remove {}: {e}", path.display()));
            }
        }
    }
    drop(guard);
    *g(&st.phase) = "recovering";
    clear_error(st);
    Ok(())
}

/// Task 1.10 review I1: a count-only listing of every NOT-YET-SCANNED listed
/// folder's `cur`, run once at the start of a full sweep before any folder is
/// reconciled, so `total` (`mailvault_core::search_index::db::counts`, summed
/// over `mailbox_scan.file_count`) counts every folder from the very first
/// progress emit after this prescan — not just the folders `reconcile_mailbox`
/// has already visited this pass.
///
/// Task 1.11 review I1: reads the known `mailbox_scan` keys ONCE and skips any
/// folder already in it (this pass or an earlier one) — after the first full
/// pass every folder has a row, so `INSERT OR IGNORE` was already a no-op on
/// every later full sweep (every `SWEEP_EVERY`, every configure, reconnect and
/// `sweep_soon`), but the `read_dir` of every folder was not: this used to
/// re-walk the WHOLE vault a second time on top of `reconcile_mailbox`'s own
/// listing, every 15 minutes. `reconcile_mailbox` still overwrites a known
/// folder's row with `INSERT OR REPLACE` once it actually visits it. Also
/// checks `keep_going` before each folder, so a queued destroy, configure or
/// vault move never waits out the whole walk.
///
/// Same filename filter as reconcile's listing (`message_store::scan_dir`),
/// but that listing dedupes by uid and drops stat failures from its count
/// while this counts directory entries (`message_store::count_files`), so
/// this count is never FEWER than what that later, authoritative listing
/// finds (it can be more, corrected on the real visit).
/// An unreadable folder is skipped: `reconcile_mailbox` will report or skip it
/// too, so there is nothing here worth prefilling.
fn prescan_folder_counts(
    st: &SearchIndexState,
    maildir: &Path,
    dirs: &[(String, String)],
    keep_going: &dyn Fn() -> bool,
) -> Result<(), String> {
    let known: std::collections::HashSet<(String, String)> = {
        let guard = lock(&st.db);
        let conn = guard.as_ref().ok_or_else(|| "search index closed".to_string())?;
        let mut stmt = conn.prepare("SELECT account_id, vault_dir FROM mailbox_scan").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };
    for (account, dir) in dirs {
        if !keep_going() {
            return Ok(());
        }
        if known.contains(&(account.clone(), dir.clone())) {
            continue; // already has a real, authoritative count from a previous pass
        }
        let Ok(n) = message_store::count_files(&message_store::mailbox_dir_at(maildir, account, dir)) else { continue };
        #[cfg(test)]
        st.prescan_reads.fetch_add(1, SeqCst);
        let guard = lock(&st.db);
        let conn = guard.as_ref().ok_or_else(|| "search index closed".to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO mailbox_scan (account_id, vault_dir, scanned_at, file_count) VALUES (?1, ?2, unixepoch(), ?3)",
            rusqlite::params![account, dir, n as i64],
        )
        .map_err(|e| format!("prescan {account}/{dir}: {e}"))?;
    }
    Ok(())
}

/// What the header cache (the server listing as last synced) holds for
/// `uids` of one vault folder, for reconcile's eviction check. A store that is
/// attached but not open (it opens after the socket is up, so the first sweep
/// can beat it; a vault switch closes it) or will not answer is an error:
/// reconcile then removes nothing this pass rather than read "no answer" as
/// "the server has none of them"; so is a folder with no header row at all
/// (`FOLDER_NOT_LISTED`). No store attached at all (unit tests that build this
/// state alone) lists nothing, which is reconcile as it was. The custody lock
/// is taken per chunk of uids, never across the whole lookup.
fn server_listing(
    st: &SearchIndexState,
    account_id: &str,
    vault_dir: &str,
    uids: &[u32],
) -> Result<std::collections::HashMap<u32, Option<String>>, String> {
    let Some(custody) = g(&st.custody_db).clone() else { return Ok(Default::default()) };
    let here = std::panic::Location::caller();
    mailvault_core::custody::cache::listed_message_ids_timed(&custody, account_id, vault_dir, uids,
        |asked, acquired| crate::custody::note_lock_timing(here, asked, acquired))
}

/// The header-only rows one folder lacks (`reconcile::add_listed_rows`), from
/// what the header cache lists for it and the index does not hold: mail that
/// is only on the server has no file for a pass to read. A custody store
/// attached but not open is an error, and a later pass adds them; none
/// attached (unit tests) has nothing to add. The index lock and the custody
/// lock are never held together.
fn add_listed_rows(st: &SearchIndexState, maildir: &Path, account_id: &str, vault_dir: &str, keep_going: &dyn Fn() -> bool) -> Result<usize, String> {
    let Some(custody) = g(&st.custody_db).clone() else { return Ok(0) };
    let indexed: std::collections::HashSet<u32> = {
        let guard = lock(&st.db);
        let conn = guard.as_ref().ok_or("search index closed")?;
        let mut stmt = conn
            .prepare_cached("SELECT uid FROM messages WHERE account_id = ?1 AND vault_dir = ?2")
            .map_err(|e| e.to_string())?;
        let uids = stmt
            .query_map([account_id, vault_dir], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        uids
    };
    // A page per hold: a first index of a big folder read it all in one.
    let here = std::panic::Location::caller();
    let headers = mailvault_core::custody::cache::folder_headers_timed(
        &custody, account_id, vault_dir, &indexed,
        (crate::custody::UID_PAGE, crate::custody::HEADER_PAGE),
        |held| {
            crate::custody::pause(held);
            keep_going()
        },
        |asked, acquired| crate::custody::note_lock_timing(here, asked, acquired),
    )?;
    if headers.is_empty() {
        return Ok(0);
    }
    reconcile::add_listed_rows(&st.db, maildir, account_id, vault_dir, &headers, keep_going)
}

pub(crate) fn sweep(
    st: &SearchIndexState,
    maildir: &Path,
    config: IndexConfig,
    only: Option<Vec<(String, String)>>,
    operation_gen: u64,
) -> SweepOutcome {
    *g(&st.phase) = "indexing";
    emit(st);
    // This callback can also be checked at a DB commit boundary. It must not
    // take the DB mutex itself.
    let keep_going = || {
        !st.interrupt.load(SeqCst)
            && st.operation_generation.load(SeqCst) == operation_gen
            && !st.switch.is_switching()
    };
    let full = only.is_none();
    let (dirs, listed) = match only {
        Some(folders) => (folders, true),
        None => match reconcile::list_vault_dirs(maildir) {
            Ok(dirs) => (dirs, true),
            Err(e) => {
                warn!("search index: listing the vault failed: {e}");
                return SweepOutcome { parsed: 0, completed: false, success: false, error: Some(e) };
            }
        },
    };
    // A listing that failed is not "these folders are gone": no prune.
    // An unplugged or unreadable vault lists nothing; pruning then would drop the whole index.
    if full && listed && maildir.is_dir() && keep_going() {
        // Task 1.10 review I1: count every not-yet-scanned folder before
        // reconciling any of them, so `total` (and so `complete`) is right
        // before any folder's own batches start landing, not just after every
        // folder has had its own turn.
        if let Err(e) = prescan_folder_counts(st, maildir, &dirs, &keep_going) {
            return SweepOutcome { parsed: 0, completed: false, success: false, error: Some(e) };
        }
        if !keep_going() {
            return SweepOutcome { parsed: 0, completed: false, success: false, error: None };
        }
        // Task 1.11 review M3: the phase-change emit above this block is
        // still `0 of 0` on a first pass (no rows, no mailbox_scan yet) — emit
        // again now the prescan has filled `total` in, so the pass's first
        // meaningful progress event already carries the real total.
        emit(st);
        match reconcile::prune_missing_dirs_guarded(&st.db, &dirs, &keep_going) {
            Ok(Some(_)) => {}
            Ok(None) => return SweepOutcome { parsed: 0, completed: false, success: false, error: None },
            Err(e) => return SweepOutcome { parsed: 0, completed: false, success: false, error: Some(format!("pruning missing folders failed: {e}")) },
        }
    }
    let mut completed = full && listed;
    let mut parsed = 0usize;
    let mut changed = 0usize;
    for (account, dir) in dirs {
        if !keep_going() {
            completed = false;
            break;
        }
        let mut on_batch = |done: usize| { emit(st); e2e_pause_after(done); yield_to_foreground(st); };
        // A vault-only folder (an MBOX import kept on this computer, told by
        // its marker) is listed by no server, now or later: its files are the
        // whole truth, so a gone file's row goes, and no header cache, not
        // even one left under its name, speaks for it.
        let local = matches!(
            mailvault_core::local_folder::read_marker(&mailvault_core::vault_files::account_dir(maildir, &account), &dir),
            Ok(Some(_))
        );
        let listing = |uids: &[u32]| {
            if local {
                return Ok(Default::default());
            }
            server_listing(st, &account, &dir, uids).inspect_err(|e| {
                // A folder the header cache has no row for stays so until it is
                // synced: every pass would say so.
                if e.starts_with(mailvault_core::custody::cache::FOLDER_NOT_LISTED) {
                    debug!("search index {account}/{dir}: keeping {} rows with no file: {e}", uids.len());
                } else {
                    warn!("search index {account}/{dir}: server listing unreadable, keeping {} rows this pass: {e}", uids.len());
                }
            })
        };
        match reconcile::reconcile_mailbox_guarded(&st.db, maildir, &account, &dir, config, &index_doc_from_light, &listing, &keep_going, &keep_going, &mut on_batch) {
            // configure/rebuild/close asked us to stop
            Ok(s) => {
                parsed += s.parsed;
                changed += s.parsed + s.removed + s.renamed;
                if s.interrupted {
                    completed = false;
                    break;
                }
                if !local {
                    match add_listed_rows(st, maildir, &account, &dir, &keep_going) {
                        Ok(0) => {}
                        Ok(added) => {
                            changed += added;
                            info!("search index {account}/{dir}: {added} header-only rows for mail with no file");
                        }
                        Err(e) => debug!("search index {account}/{dir}: header-only rows wait for a later pass: {e}"),
                    }
                }
                if !s.removed_keys.is_empty() {
                    match prune_metadata(st, &account, &s.removed_keys) {
                        Ok(0) => {}
                        Ok(dropped) => info!("search index {account}: forgot {dropped} metadata rows for deleted mail"),
                        // Metadata that outlives its message is untidy, not
                        // broken: never fail a sweep over it.
                        Err(e) => warn!("search index {account}: could not prune metadata: {e}"),
                    }
                }
                if s.parsed + s.removed + s.renamed > 0 {
                    info!("search index {account}/{dir}: {s:?}");
                } else if s.failed > 0 {
                    debug!("search index {account}/{dir}: {s:?}");
                }
            }
            Err(e) if e.contains("closed") => {
                completed = false;
                return SweepOutcome { parsed, completed, success: false, error: None };
            }
            Err(e) => {
                warn!("search index {account}/{dir}: {e}");
                return SweepOutcome {
                    parsed,
                    completed: false,
                    success: false,
                    error: Some(format!("reconciling {account}/{dir} failed: {e}")),
                };
            }
        }
    }
    // The app asks what its views hold right after a sync, before this pass
    // has the new mail: it asks again now. Once per pass, only when rows moved.
    if changed > 0 {
        st.bus.emit("search-index-rows-changed", serde_json::json!({}));
    }
    if !keep_going() {
        return SweepOutcome { parsed, completed: false, success: false, error: None };
    }
    // First-pass completion is a promise that every folder was visited and all
    // corresponding SQL succeeded. Never publish it after a partial/error pass.
    if completed {
        let guard = lock(&st.db);
        let Some(conn) = guard.as_ref() else {
            return SweepOutcome { parsed, completed: false, success: false, error: None };
        };
        match db::first_pass_done_checked(conn) {
            Ok(false) => {
                if let Err(e) = db::meta_set(conn, db::FIRST_PASS_DONE, "1") {
                    return SweepOutcome { parsed, completed: false, success: false, error: Some(format!("recording first pass completion failed: {e}")) };
                }
            }
            Ok(true) => {}
            Err(e) => {
                return SweepOutcome { parsed, completed: false, success: false, error: Some(format!("checking first pass completion failed: {e}")) };
            }
        }
    }
    SweepOutcome { parsed, completed, success: true, error: None }
}

/// Test seam for e2e only: how long to pause after `done` files. Pure, so the
/// unit test never touches the process environment. Its only non-test caller
/// is `e2e_pause_after`'s `cfg(debug_assertions)` arm, so a release build
/// (`cargo test` off, `debug_assertions` off) never calls it — gate it the
/// same way, or a release build warns "function is never used".
#[cfg(any(debug_assertions, test))]
pub(crate) fn batch_pause(done: usize, setting: Option<&str>) -> Option<Duration> {
    if done == 0 || done % reconcile::BATCH != 0 {
        return None;
    }
    let ms: u64 = setting?.trim().parse().ok()?;
    Some(Duration::from_millis(ms.min(30_000)))
}

#[cfg(debug_assertions)]
fn e2e_pause_after(done: usize) {
    let setting = std::env::var("MAILVAULT_E2E_INDEX_BATCH_PAUSE_MS").ok();
    if let Some(d) = batch_pause(done, setting.as_deref()) {
        std::thread::sleep(d);
    }
}

#[cfg(not(debug_assertions))]
fn e2e_pause_after(_done: usize) {}

#[cfg(test)]
mod tests {
    use mailvault_core::maildir::INFO_PREFIX;

    #[test]
    fn the_e2e_batch_pause_applies_only_to_full_batches_and_a_valid_setting() {
        use crate::search_index::batch_pause;
        use std::time::Duration;
        assert_eq!(batch_pause(500, Some("4000")), Some(Duration::from_millis(4000)));
        assert_eq!(batch_pause(1000, Some("4000")), Some(Duration::from_millis(4000)));
        assert_eq!(batch_pause(40, Some("4000")), None, "a small vault never pauses");
        assert_eq!(batch_pause(0, Some("4000")), None);
        assert_eq!(batch_pause(500, None), None);
        assert_eq!(batch_pause(500, Some("soon")), None);
        assert_eq!(batch_pause(500, Some("999999")), Some(Duration::from_secs(30)), "capped");
    }

    #[test]
    fn only_what_a_person_waits_on_counts_as_foreground() {
        use crate::search_index::is_foreground_method as fg;
        for m in ["maildir_read_light", "maildir_set_flags", "maildir_delete_many", "imap_delete_email", "load_email_cache_by_uids", "vault_rows", "search.suggest", "views.keywords", "views.keyword_detail"] {
            assert!(fg(m), "{m}");
        }
        for m in ["search_index_status", "search_index_configure", "ping", "save_email_cache", "sync.watch", "prefetch_attachments", "views.hidden_members"] {
            assert!(!fg(m), "{m} must not hold the index back");
        }
    }

    #[test]
    fn people_senders_and_owners_are_foreground() {
        assert!(crate::search_index::is_foreground_method("people.senders"));
        assert!(crate::search_index::is_foreground_method("people.owners"));
    }

    #[test]
    fn the_worker_pauses_while_the_ui_is_busy_and_never_past_the_cap() {
        use crate::search_index::{foreground_pause, FOREGROUND_MAX_WAIT, FOREGROUND_QUIET};
        use std::time::Duration;
        let ms = Duration::from_millis;
        assert!(foreground_pause(None, ms(0)).is_none(), "no user activity yet: full speed");
        assert!(foreground_pause(Some(ms(10)), ms(0)).is_some(), "a click just landed: hold off");
        assert!(foreground_pause(Some(FOREGROUND_QUIET), ms(0)).is_none(), "quiet long enough: go");
        assert!(foreground_pause(Some(ms(10)), FOREGROUND_MAX_WAIT).is_none(), "steady activity slows the build, never stalls it");
    }

    #[test]
    fn yield_to_foreground_waits_for_a_quiet_ui_and_returns_at_once_when_idle_or_interrupted() {
        use std::sync::atomic::Ordering::SeqCst;
        use std::time::{Duration, Instant};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        let t = Instant::now();
        crate::search_index::yield_to_foreground(&st);
        assert!(t.elapsed() < Duration::from_millis(100), "idle UI: no wait");
        crate::search_index::note_foreground(&st);
        let t = Instant::now();
        crate::search_index::yield_to_foreground(&st);
        assert!(t.elapsed() >= Duration::from_millis(350), "a click just landed: the worker holds off for the quiet window");
        assert!(t.elapsed() < Duration::from_millis(1500));
        crate::search_index::note_foreground(&st);
        st.interrupt.store(true, SeqCst);
        let t = Instant::now();
        crate::search_index::yield_to_foreground(&st);
        assert!(t.elapsed() < Duration::from_millis(100), "a configure/rebuild ends the wait");
    }

    fn eml_html() -> Vec<u8> {
        b"From: Ann Lee <ann@x.test>\r\nTo: Bob <bob@x.test>\r\nCc: carol@x.test\r\nSubject: Quarterly numbers\r\nMessage-ID: <q@x.test>\r\nDate: Sat, 12 Sep 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Revenue&nbsp;grew <b>12%</b></p><style>x{}</style>\r\n".to_vec()
    }

    #[test]
    fn adapter_builds_doc_from_the_app_parser() {
        let doc = crate::search_index::index_doc_from_light(&eml_html(), 7, &format!("7{INFO_PREFIX}S.eml")).expect("parses");
        assert_eq!(doc.subject, "Quarterly numbers");
        assert_eq!(doc.from_addr, "ann@x.test");
        assert_eq!(doc.from_name, "Ann Lee");
        assert!(doc.addrs.iter().any(|a| a.contains("bob@x.test")));
        assert!(doc.addrs.iter().any(|a| a.contains("carol@x.test")));
        assert_eq!(doc.body_text, "Revenue grew 12%");
        assert_eq!(doc.message_id.as_deref(), Some("<q@x.test>"));
        assert_eq!(doc.date_utc, Some(1789207200));
        let row: serde_json::Value = serde_json::from_str(&doc.row_json).unwrap();
        assert!(row.get("text").map_or(true, |v| v.is_null()), "row_json has no body");
        assert!(row.get("html").map_or(true, |v| v.is_null()));
        assert!(row.get("flags").is_none(), "flags come from the filename at read time");
        assert_eq!(row["subject"], "Quarterly numbers");
    }

    fn eml_alternative(plain: &str, html: &str) -> Vec<u8> {
        format!(
            "From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: Both parts\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{plain}\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n--b--\r\n"
        )
        .into_bytes()
    }

    #[test]
    fn adapter_indexes_the_html_when_the_text_part_is_a_stub() {
        let html = "<p>Your <b>September statement</b> is ready.</p><p>Balance due: 1,240.00 by October 5.</p>";
        let doc = crate::search_index::index_doc_from_light(&eml_alternative("View this email in your browser", html), 1, &format!("1{INFO_PREFIX}.eml")).expect("parses");
        assert!(doc.body_text.contains("September statement"), "{:?}", doc.body_text);
        assert!(doc.body_text.contains("Balance due"), "{:?}", doc.body_text);
    }

    #[test]
    fn adapter_keeps_the_text_part_when_it_says_more_than_the_html() {
        let plain = "Hi Bob, the full minutes of Tuesday's meeting are below, with every action item and owner.";
        let doc = crate::search_index::index_doc_from_light(&eml_alternative(plain, "<p>See minutes</p>"), 1, &format!("1{INFO_PREFIX}.eml")).expect("parses");
        assert_eq!(doc.body_text.trim(), plain);
    }

    #[test]
    fn adapter_falls_back_to_html_when_the_text_part_is_whitespace() {
        let doc = crate::search_index::index_doc_from_light(&eml_alternative("  \r\n\t", "<p>From <b>html</b></p>"), 1, &format!("1{INFO_PREFIX}.eml")).expect("parses");
        assert_eq!(doc.body_text, "From html");
    }

    #[test]
    fn adapter_strips_markup_from_a_text_part_that_holds_html_source() {
        let src = "<html>\r\n<head>\r\n<style type=\"text/css\">html, body { background-color: #fbfbfb; } .bg-white {color:#fff}</style>\r\n</head>\r\n<body><p>Nauja saskaita nuo <b>UAB EMSI</b></p></body></html>";
        let raw = format!("From: EMSI <e@x.test>\r\nTo: bob@x.test\r\nSubject: Sf\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{src}\r\n");
        let doc = crate::search_index::index_doc_from_light(raw.as_bytes(), 1, &format!("1{INFO_PREFIX}.eml")).expect("parses");
        assert_eq!(doc.body_text.trim(), "Nauja saskaita nuo UAB EMSI");
    }

    fn eml_with_one_attachment() -> Vec<u8> {
        b"From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: Report attached\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSee attached.\r\n--b\r\nContent-Type: text/plain; name=\"notes.txt\"\r\nContent-Disposition: attachment; filename=\"notes.txt\"\r\n\r\nhello world\r\n--b--\r\n".to_vec()
    }

    /// C1: the real `ParseFn` must populate `attachment_candidates` from the
    /// message's actual MIME parts, not hardcode an empty Vec — that hardcode is
    /// what made the whole attachment-search feature inert in production (no
    /// pending row was ever written, so extraction never ran).
    #[test]
    fn adapter_lists_a_real_attachment_as_a_candidate() {
        let raw = eml_with_one_attachment();
        let doc = crate::search_index::index_doc_from_light(&raw, 1, &format!("1{INFO_PREFIX}.eml")).expect("parses");
        assert_eq!(doc.attachment_candidates.len(), 1, "{:?}", doc.attachment_candidates);
        let candidate = &doc.attachment_candidates[0];
        assert_eq!(candidate.filename, "notes.txt");
        assert_eq!(candidate.mime, "text/plain");
        // Size is the ENCODED part size (raw bytes, headers included) as an
        // upper bound on the decoded body, not the exact decoded length (I2):
        // this part is 7-bit so encoding adds no bloat, but the value comes from
        // `encoded_part_size`, never from decoding the body.
        let part_raw = b"Content-Type: text/plain; name=\"notes.txt\"\r\nContent-Disposition: attachment; filename=\"notes.txt\"\r\n\r\nhello world\r\n";
        assert_eq!(candidate.size, part_raw.len() as u64);
    }

    #[test]
    fn adapter_lists_no_candidates_for_a_message_with_no_attachments() {
        let doc = crate::search_index::index_doc_from_light(&eml_html(), 7, &format!("7{INFO_PREFIX}S.eml")).expect("parses");
        assert!(doc.attachment_candidates.is_empty(), "{:?}", doc.attachment_candidates);
    }

    #[test]
    fn assemble_rows_uses_row_json_without_reading_the_eml() {
        use mailvault_core::search_index::query::{SearchHit, SearchPage};
        let page = SearchPage {
            hits: vec![SearchHit {
                account_id: "a".into(),
                vault_dir: "INBOX".into(),
                uid: 7,
                filename: format!("7{INFO_PREFIX}AS.eml"),
                message_id: Some("<seven@example>".into()),
                row_json: r#"{"uid":7,"messageId":"<seven@example>","subject":"Indexed only"}"#.into(),
                body_matched: true,
                attach_matched: true,
                date_utc: 1,
                row_id: 7,
                snippet: None,
                seen: None,
            }],
            total: 1,
            needles: vec!["indexed".into()],
        };
        let rows = crate::search_index::assemble_rows(&page);
        assert_eq!(rows[0]["subject"], "Indexed only");
        assert_eq!(rows[0]["flags"], serde_json::json!(["archived", "seen", "\\Seen"]));
        assert_eq!(rows[0]["vaultDir"], "INBOX");
        assert_eq!(rows[0]["matchedIn"], serde_json::json!(["subject", "body", "attachment"]));
    }

    #[test]
    fn assemble_rows_leaves_message_id_verification_for_open_time() {
        use mailvault_core::search_index::query::{SearchHit, SearchPage};
        let page = SearchPage {
            hits: vec![SearchHit {
                account_id: "a".into(),
                vault_dir: "INBOX".into(),
                uid: 5,
                filename: format!("5{INFO_PREFIX}.eml"),
                message_id: Some("<indexed@x.test>".into()),
                row_json: r#"{"uid":5,"messageId":"<indexed@x.test>","subject":"Indexed budget"}"#.into(),
                body_matched: false,
                attach_matched: false,
                date_utc: 1,
                row_id: 5,
                snippet: None,
                seen: None,
            }],
            total: 1,
            needles: vec!["budget".into()],
        };
        // Opening still uses the reader's existing location/Message-ID guard;
        // search assembly returns the indexed row without rereading the file.
        let rows = crate::search_index::assemble_rows(&page);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["messageId"], "<indexed@x.test>");
    }

    /// A row_json stored without the Message-ID the index column holds (older
    /// rows, header-only rows) still hands the app the Message-ID: a hit
    /// without it is a refused Delete everywhere ("no Message-ID").
    #[test]
    fn assemble_rows_takes_the_message_id_column_when_the_row_has_none() {
        use mailvault_core::search_index::query::{SearchHit, SearchPage};
        let hit = |uid: u32, row_json: &str| SearchHit {
            account_id: "a".into(), vault_dir: "INBOX".into(), uid,
            filename: format!("{uid}{INFO_PREFIX}.eml"), message_id: Some(format!("<col{uid}@x>")),
            row_json: row_json.into(), body_matched: false, attach_matched: false,
            date_utc: 1, row_id: i64::from(uid), snippet: None, seen: None,
        };
        let page = SearchPage { hits: vec![hit(1, r#"{"subject":"s"}"#), hit(2, r#"{"messageId":null}"#), hit(3, r#"{"message_id":"<own@x>"}"#)], total: 3, needles: vec![] };
        let rows = crate::search_index::assemble_rows(&page);
        assert_eq!(rows[0]["messageId"], "<col1@x>");
        assert_eq!(rows[1]["messageId"], "<col2@x>");
        assert_eq!(rows[2]["message_id"], "<own@x>", "a row's own Message-ID stands");
        assert!(rows[2].get("messageId").is_none());
    }

    #[test]
    fn search_index_status_is_available_during_the_first_build_but_search_is_not() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        let status = || crate::search_index::status_json(&st);
        let search = || {
            let req = SearchRequest { account_id: "acct".into(), query: "budget".into(), ..Default::default() };
            crate::search_index::search_reply(&st, &req).unwrap()
        };
        assert_eq!((status()["available"].as_bool(), search()["available"].as_bool()), (Some(false), Some(false)), "closed");
        assert_eq!(search()["reason"], "unavailable");

        *lock(&st.db) = Some(db::open(tmp.path()).unwrap());
        *st.root.lock().unwrap() = Some(tmp.path().to_path_buf());
        let s = status();
        assert_eq!(s["available"], true, "open: Settings shows the first build's progress and can Rebuild");
        assert_eq!(s["indexed"], 0);
        assert_eq!(search()["available"], false, "a first build misses mail the scan finds: search keeps scanning");
        assert_eq!(search()["reason"], "building");

        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();
        let reply = search();
        assert_eq!(reply["available"], true);
        assert_eq!(reply["rows"], serde_json::json!([]));
        assert_eq!(reply["mode"], "index");
        assert_eq!(reply["coverage"]["complete"], true);
        assert_eq!(status()["available"], true);
    }

    #[test]
    fn vault_rows_reads_flags_off_the_current_filename_and_skips_unindexed_uids() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        assert!(crate::search_index::rows_reply(&st, "acct", "INBOX", &[3]).is_empty(), "closed: nothing, the caller reads the files");

        *lock(&st.db) = Some(db::open(tmp.path()).unwrap());
        {
            let guard = lock(&st.db);
            let conn = guard.as_ref().unwrap();
            // The row was parsed while the file was unread and unarchived; it has been renamed since.
            conn.execute(
                &"INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, body_state, row_json) \
                 VALUES ('acct', 'INBOX', 3, '3:2,AS.eml', 1, 1, 1, 1, '{\"uid\":3,\"subject\":\"Budget\",\"isArchived\":false,\"hasAttachments\":true}')".replace(":2,", INFO_PREFIX),
                [],
            ).unwrap();
            conn.execute(
                &"INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, body_state, row_json) \
                 VALUES ('acct', 'Projects_2026', 5, '5:2,.eml', 1, 1, 1, 1, '{\"uid\":5,\"subject\":\"Nested\"}')".replace(":2,", INFO_PREFIX),
                [],
            ).unwrap();
        }
        let rows = crate::search_index::rows_reply(&st, "acct", "INBOX", &[4, 3]);
        assert_eq!(rows.len(), 1, "uid 4 is not indexed: left to the file path");
        assert_eq!(rows[0]["uid"], 3);
        assert_eq!(rows[0]["subject"], "Budget");
        assert_eq!(rows[0]["hasAttachments"], true);
        assert_eq!(rows[0]["isArchived"], true, "from the current name, not the parse-time value");
        assert!(mailvault_core::row_identity::is_complete(&rows[0]), "a vault row names its message: {}", rows[0]);
        let flags: Vec<String> = rows[0]["flags"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect();
        assert!(flags.iter().any(|f| f == "\\Seen") && flags.iter().any(|f| f == "archived"), "{flags:?}");
        // The mailbox argument is the server path; the index keys by the sanitized dir.
        let nested = crate::search_index::rows_reply(&st, "acct", "Projects/2026", &[5]);
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0]["isArchived"], false);
        assert_eq!(nested[0]["flags"], serde_json::json!([]));
    }

    /// Compaction takes the connection out of its slot for VACUUM. A delete's
    /// `forget_uids` or an account removal's `forget_account` meanwhile must
    /// wait for it, not read the empty slot as "closed": a dropped forget
    /// leaves a deleted message searchable, a failed one fails the removal.
    #[test]
    fn a_forget_during_compaction_waits_for_the_connection_and_lands() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        *lock(&st.db) = Some(db::open(tmp.path()).unwrap());
        {
            let guard = lock(&st.db);
            let conn = guard.as_ref().unwrap();
            for (account, uid) in [("acct", 3), ("gone", 4)] {
                conn.execute(
                    "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, body_state, row_json) \
                     VALUES (?1, 'INBOX', ?2, 'x.eml', 1, 1, 1, 1, '{}')",
                    rusqlite::params![account, uid],
                ).unwrap();
            }
        }
        let count = |account: &str| -> i64 {
            lock(&st.db).as_ref().unwrap()
                .query_row("SELECT COUNT(*) FROM messages WHERE account_id = ?1", [account], |r| r.get(0)).unwrap()
        };
        // What `compact_if_pending` does around VACUUM.
        let rewriting = st.switch.hold_rewrite();
        let conn = lock(&st.db).take().unwrap();
        let removed = std::thread::scope(|s| {
            let forgets = s.spawn(|| {
                crate::search_index::forget_uids(&st, "acct", "INBOX", &[3]);
                crate::search_index::forget_account(&st, "gone")
            });
            std::thread::sleep(std::time::Duration::from_millis(100));
            *lock(&st.db) = Some(conn);
            drop(rewriting);
            forgets.join().unwrap()
        });
        assert_eq!(count("acct"), 0, "the deleted message is no longer searchable");
        assert_eq!(removed, Ok(()), "the removal waited for the index instead of failing");
        assert_eq!(count("gone"), 0);
    }

    /// Eviction (Track H2): the sweep asks the custody header cache, found by
    /// the SERVER path behind the vault folder, before removing a row whose
    /// file is gone; a custody store not open yet (startup) removes nothing.
    #[test]
    fn a_sweep_keeps_an_evicted_row_the_header_cache_lists_and_removes_nothing_while_custody_is_closed() {
        use mailvault_core::search_index::{db, lock};
        use std::sync::atomic::Ordering::SeqCst;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 3);
        let st = crate::search_index::SearchIndexState::new(root.to_path_buf(), root.to_path_buf(), true, crate::events::EventBus::new(64));
        *lock(&st.db) = Some(db::open(root).unwrap());
        let custody = std::sync::Arc::new(std::sync::Mutex::new(None));
        st.attach_custody_db(std::sync::Arc::clone(&custody));
        let maildir = root.join("Maildir");
        let config = mailvault_core::search_index::reconcile::IndexConfig { bodies: true, attachments: false, image_text: false };
        let sweep = || {
            let only = Some(vec![("acct".to_string(), "Projects_2026".to_string())]);
            assert!(crate::search_index::sweep(&st, &maildir, config, only, st.operation_generation.load(SeqCst)).success);
        };
        let uids = || -> Vec<u32> {
            let g = lock(&st.db);
            let mut stmt = g.as_ref().unwrap().prepare("SELECT uid FROM messages ORDER BY uid").unwrap();
            stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        sweep();
        assert_eq!(uids(), vec![1, 2, 3]);
        let cur = maildir.join("acct/Projects_2026/cur");
        std::fs::remove_file(cur.join(format!("1{INFO_PREFIX}S.eml"))).unwrap();
        std::fs::remove_file(cur.join(format!("2{INFO_PREFIX}S.eml"))).unwrap();

        sweep();
        assert_eq!(uids(), vec![1, 2, 3], "custody attached but not open: no answer is not 'the server has none'");

        let conn = mailvault_core::custody::db::open(root).unwrap();
        let listed = serde_json::json!({ "emails": [{ "uid": 1, "messageId": "<1@x.test>" }, { "uid": 3, "messageId": "<3@x.test>" }] });
        mailvault_core::custody::cache::save_headers(&conn, "acct", "Projects/2026", &listed.to_string()).unwrap();
        *mailvault_core::custody::lock(&custody) = Some(conn);
        sweep();
        assert_eq!(uids(), vec![1, 3], "uid 1 is still on the server and stays searchable; uid 2 is gone");
    }

    /// A daemon index over `root` with an open custody store attached.
    fn with_custody(root: &std::path::Path) -> (std::sync::Arc<crate::search_index::SearchIndexState>, std::sync::Arc<mailvault_core::custody::SharedConn>) {
        let st = state(root);
        *mailvault_core::search_index::lock(&st.db) = Some(mailvault_core::search_index::db::open(root).unwrap());
        let custody = std::sync::Arc::new(std::sync::Mutex::new(Some(mailvault_core::custody::db::open(root).unwrap())));
        st.attach_custody_db(std::sync::Arc::clone(&custody));
        (st, custody)
    }

    fn sweep_now(st: &crate::search_index::SearchIndexState, root: &std::path::Path, only: Option<Vec<(String, String)>>) -> crate::search_index::SweepOutcome {
        let config = mailvault_core::search_index::reconcile::IndexConfig { bodies: true, attachments: false, image_text: false };
        let outcome = crate::search_index::sweep(st, &root.join("Maildir"), config, only, st.operation_generation.load(std::sync::atomic::Ordering::SeqCst));
        assert!(outcome.success, "{:?}", outcome.error);
        outcome
    }

    fn indexed_uids(st: &crate::search_index::SearchIndexState, account: &str) -> Vec<u32> {
        let g = mailvault_core::search_index::lock(&st.db);
        let mut stmt = g.as_ref().unwrap().prepare("SELECT uid FROM messages WHERE account_id = ?1 ORDER BY uid").unwrap();
        stmt.query_map([account], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn save_listing(custody: &mailvault_core::custody::SharedConn, account: &str, mailbox: &str, data: serde_json::Value) {
        let g = mailvault_core::custody::lock(custody);
        mailvault_core::custody::cache::save_headers(g.as_ref().unwrap(), account, mailbox, &data.to_string()).unwrap();
    }

    /// The server's read state lives in the header cache (sync patches it); the
    /// vault file name keeps whatever the file was stored with. Search read the
    /// name, so mail read on another device listed as unread and the reverse.
    /// Where a header row exists it decides, for the filter and for the row's
    /// flags; a message with no row (gone from the server, kept in the vault)
    /// keeps the name's.
    #[test]
    fn search_takes_read_state_from_the_header_cache_where_a_row_exists() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        // `seed` names every file `:2,S`: all three read, by the file.
        seed(root, "acct", "Projects_2026", 3);
        let (st, custody) = with_custody(root);
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({ "emails": [
            {"uid": 1, "messageId": "<1@x.test>", "subject": "Seed 1", "flags": []},
            {"uid": 2, "messageId": "<2@x.test>", "subject": "Seed 2", "flags": ["\\Seen"]},
        ]}));
        sweep_now(&st, root, Some(vec![("acct".to_string(), "Projects_2026".to_string())]));
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();

        let rows = |unread: Option<bool>| -> Vec<serde_json::Value> {
            let req = SearchRequest { account_id: "acct".into(), unread, ..Default::default() };
            let reply = crate::search_index::search_reply(&st, &req).unwrap();
            assert_eq!(reply["available"], true, "{reply}");
            reply["rows"].as_array().unwrap().clone()
        };
        let uids = |rows: &[serde_json::Value]| -> Vec<u64> {
            let mut uids: Vec<u64> = rows.iter().map(|r| r["uid"].as_u64().unwrap()).collect();
            uids.sort_unstable();
            uids
        };
        let has_seen = |row: &serde_json::Value| row["flags"].as_array().unwrap().iter().any(|f| f == "seen" || f == "\\Seen");

        assert_eq!(uids(&rows(Some(true))), vec![1], "uid 1 is unread on the server, whatever its file says");
        assert_eq!(uids(&rows(Some(false))), vec![2, 3], "uid 2 is read on the server; uid 3 has no row, so its file's `S` stands");
        let all = rows(None);
        let seen: Vec<(u64, bool)> = { let mut s: Vec<_> = all.iter().map(|r| (r["uid"].as_u64().unwrap(), has_seen(r))).collect(); s.sort_unstable(); s };
        assert_eq!(seen, vec![(1, false), (2, true), (3, true)], "the row's own flags say the same as the filter");
    }

    /// The direction that was reported: mail read elsewhere, its vault file still
    /// unread by name. Plus what the overlay must not break: a request over
    /// several accounts, a folder-scoped one, a header that is another message
    /// (a reissued uid: its Message-ID differs from the file's), a server that
    /// spells the flag in capitals, and the overlay not outliving its request.
    #[test]
    fn the_header_cache_read_state_holds_across_accounts_scopes_and_spellings() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 3);
        seed(root, "other", "Projects_2026", 2);
        // A folder the index holds and the header cache has no rows for: its files' names stand.
        seed(root, "acct", "Notes", 2);
        // A vault file with no Message-ID, read by name; the header (which has one) says unread.
        let no_id = root.join("Maildir/acct/NoId/cur");
        std::fs::create_dir_all(&no_id).unwrap();
        std::fs::write(no_id.join(format!("1{INFO_PREFIX}S.eml")), "From: a@x.test\r\nSubject: No id\r\nDate: Sat, 12 Sep 2026 10:00:00 +0000\r\n\r\nbody\r\n").unwrap();
        // acct uid 1: read on the server, but its file name says unread.
        let cur = root.join("Maildir/acct/Projects_2026/cur");
        std::fs::rename(cur.join(format!("1{INFO_PREFIX}S.eml")), cur.join(format!("1{INFO_PREFIX}.eml"))).unwrap();
        let (st, custody) = with_custody(root);
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({ "emails": [
            {"uid": 1, "messageId": "<1@x.test>", "flags": ["\\SEEN"]},
            // Another message's header now holds uid 2: its "unread" is not this file's.
            {"uid": 2, "messageId": "<reissued@x.test>", "flags": []},
            {"uid": 3, "messageId": "<3@x.test>", "flags": []},
        ]}));
        save_listing(&custody, "other", "Projects/2026", serde_json::json!({ "emails": [
            {"uid": 1, "messageId": "<1@x.test>", "flags": []},
        ]}));
        save_listing(&custody, "acct", "NoId", serde_json::json!({ "emails": [
            {"uid": 1, "messageId": "<z@x.test>", "flags": []},
        ]}));
        let both = Some(vec![
            ("acct".to_string(), "Projects_2026".to_string()), ("other".to_string(), "Projects_2026".to_string()),
            ("acct".to_string(), "Notes".to_string()), ("acct".to_string(), "NoId".to_string()),
        ]);
        sweep_now(&st, root, both);
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();

        let hits = |req: SearchRequest| -> Vec<(String, u32)> {
            let page = crate::search_index::search_page(&st, &req).unwrap().expect("the index answers");
            let mut hits: Vec<_> = page.hits.iter().map(|h| (h.account_id.clone(), h.uid)).collect();
            hits.sort();
            hits
        };
        let acct = |unread: Option<bool>| SearchRequest { account_id: "acct".into(), unread, ..Default::default() };
        let key = |a: &str, u: u32| (a.to_string(), u);

        // Account-wide: Projects (uid 3 unread), Notes (files read, no header rows), NoId (header says unread).
        assert_eq!(hits(acct(Some(true))), vec![key("acct", 1), key("acct", 3)], "uid 1 of Projects is read (header, any spelling), uid 2 keeps its file's `S`; NoId's uid 1 is unread by its header");
        assert_eq!(hits(acct(Some(false))), vec![key("acct", 1), key("acct", 1), key("acct", 2), key("acct", 2)], "Projects 1 and 2, Notes 1 and 2");
        let several = |unread| SearchRequest { account_ids: vec!["acct".into(), "other".into()], unread, ..Default::default() };
        assert_eq!(hits(several(Some(true))), vec![key("acct", 1), key("acct", 3), key("other", 1)], "one statement, two accounts, each its own header cache");
        let scoped = |mailbox: &str, unread: bool| SearchRequest { mailboxes: Some(vec![mailbox.into()]), ..acct(Some(unread)) };
        assert_eq!(hits(scoped("Projects/2026", true)), vec![key("acct", 3)]);
        assert!(hits(scoped("Notes", true)).is_empty(), "no header rows for the folder: its files' `S` stands");
        assert_eq!(hits(scoped("Notes", false)), vec![key("acct", 1), key("acct", 2)]);
        assert_eq!(hits(scoped("NoId", true)), vec![key("acct", 1)], "a file with no Message-ID cannot contradict the header's");

        // The rows say what the filter judged, and the capitals read as read.
        let reply = crate::search_index::search_reply(&st, &SearchRequest { mailboxes: Some(vec!["Projects/2026".into()]), ..acct(None) }).unwrap();
        let mut seen: Vec<(u64, bool)> = reply["rows"].as_array().unwrap().iter()
            .map(|r| (r["uid"].as_u64().unwrap(), r["flags"].as_array().unwrap().iter().any(|f| f == "seen" || f == "\\Seen")))
            .collect();
        seen.sort_unstable();
        assert_eq!(seen, vec![(1, true), (2, true), (3, false)]);

        let left: i64 = lock(&st.db).as_ref().unwrap().query_row("SELECT count(*) FROM temp.header_seen", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0, "the overlay does not outlive the request that installed it");
    }

    /// The inbox list reads the header cache; search reads the index. They
    /// answer one question ("which of these are unread") and must not disagree
    /// about a message both hold, in the starting state and after every change
    /// the sync makes: read elsewhere, unread elsewhere, expunged on the server.
    /// Only a message the inbox does not list (vault-only) or lists as ANOTHER
    /// message (a reissued uid) may differ, and then it is the vault file's
    /// name that speaks for the message search found.
    #[test]
    fn search_and_the_inbox_agree_on_what_is_unread_and_follow_every_change() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        use std::collections::BTreeSet;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "INBOX", 8);
        // Files kept unread by name: uids 3, 4, 5 (also listed) and 7 (vault-only).
        let cur = root.join("Maildir/acct/INBOX/cur");
        for uid in [3, 4, 5, 7] {
            std::fs::rename(cur.join(format!("{uid}{INFO_PREFIX}S.eml")), cur.join(format!("{uid}{INFO_PREFIX}.eml"))).unwrap();
        }
        let (st, custody) = with_custody(root);
        let header = |uid: u32, id: &str, flags: &[&str]| serde_json::json!({"uid": uid, "messageId": id, "flags": flags});
        save_listing(&custody, "acct", "INBOX", serde_json::json!({ "emails": [
            header(1, "<1@x.test>", &["\\Seen"]),
            header(2, "<2@x.test>", &[]),
            header(3, "<3@x.test>", &["\\Seen"]),
            header(4, "<4@x.test>", &[]),
            header(5, "<5@x.test>", &["\\SEEN"]),
            // uid 8 now belongs to another message: its state is not this file's.
            header(8, "<reissued@x.test>", &[]),
        ]}));
        sweep_now(&st, root, Some(vec![("acct".to_string(), "INBOX".to_string())]));
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();

        let search_unread = |unread: bool| -> BTreeSet<u32> {
            let req = SearchRequest { account_id: "acct".into(), mailboxes: Some(vec!["INBOX".into()]), unread: Some(unread), ..Default::default() };
            crate::search_index::search_page(&st, &req).unwrap().expect("the index answers").hits.iter().map(|h| h.uid).collect()
        };
        // The inbox: every cached row, unread when it carries no \Seen (any spelling).
        let inbox = || -> (BTreeSet<u32>, BTreeSet<u32>) {
            let g = mailvault_core::custody::lock(&custody);
            let rows = mailvault_core::custody::cache::all_headers(g.as_ref().unwrap(), "acct", "INBOX").unwrap();
            let listed = rows.iter().map(|r| r["uid"].as_u64().unwrap() as u32).collect();
            let unread = rows.iter()
                .filter(|r| !r["flags"].as_array().is_some_and(|f| f.iter().any(|f| f.as_str().is_some_and(|f| f.eq_ignore_ascii_case("\\seen")))))
                .map(|r| r["uid"].as_u64().unwrap() as u32)
                .collect();
            (listed, unread)
        };
        let set = |uids: &[u32]| uids.iter().copied().collect::<BTreeSet<u32>>();
        // What search must say: the inbox's answer for the messages both hold,
        // the file's for the rest (uid 6 read, uid 7 unread, uid 8's file read).
        let agree = |label: &str, search_only_unread: &[u32]| {
            let (listed, unread) = inbox();
            let mut want: BTreeSet<u32> = unread.iter().copied().filter(|uid| *uid != 8).collect();
            want.extend(search_only_unread);
            assert_eq!(search_unread(true), want, "{label}: unread");
            let all = set(&[1, 2, 3, 4, 5, 6, 7, 8]);
            assert_eq!(search_unread(false), all.difference(&want).copied().collect::<BTreeSet<u32>>(), "{label}: read is the rest");
            assert!(listed.is_superset(&set(&[1, 2, 3, 4, 5, 8])), "{label}: the inbox still lists its rows");
        };

        // Start: the file names say 3, 4, 5 and 7 are unread, the inbox says 2 and 4.
        assert_eq!(inbox().1, set(&[2, 4, 8]));
        agree("start", &[7]);
        assert_eq!(search_unread(true), set(&[2, 4, 7]));

        let patch = |uid: u32, flags: &[&str]| {
            let g = mailvault_core::custody::lock(&custody);
            let flags = flags.iter().map(|f| f.to_string()).collect();
            assert_eq!(mailvault_core::custody::cache::patch_flags(g.as_ref().unwrap(), "acct", "INBOX", &[(uid, flags)]).unwrap(), 1);
        };
        // Read on another device: the sync patches the header, no re-sweep, no file touched.
        patch(2, &["\\Seen"]);
        agree("2 read elsewhere", &[7]);
        assert_eq!(search_unread(true), set(&[4, 7]));
        // Unread again elsewhere, and a message the file thinks unread read.
        patch(1, &[]);
        patch(4, &["\\Seen"]);
        agree("1 unread and 4 read elsewhere", &[7]);
        assert_eq!(search_unread(true), set(&[1, 7]));
        // Starred on the server keeps the read state the flag list carries.
        patch(1, &["\\Seen", "\\Flagged"]);
        agree("1 read and starred", &[7]);
        assert_eq!(search_unread(true), set(&[7]));

        // Expunged on the server: no header row, so the vault copy's file speaks again.
        let g = mailvault_core::custody::lock(&custody);
        mailvault_core::custody::cache::remove_headers(g.as_ref().unwrap(), "acct", "INBOX", &[3, 5]).unwrap();
        drop(g);
        assert_eq!(search_unread(true), set(&[3, 5, 7]), "3 and 5 are unread by their files, now that the inbox holds no word on them");
        assert_eq!(search_unread(true).len() + search_unread(false).len(), 8, "every message is on exactly one side");
    }

    /// All Inboxes: one request over three accounts' INBOXes, each shaped like an
    /// account that misbehaved. The unread filter and the per-account counts the
    /// list shows must follow each account's own header cache, change by change.
    /// - "gmail": every saved file is named unread (the phantom 89), the server
    ///   says most are read; one message has no header row at all (vault-only).
    /// - "ltg": the server's unread mail is read by name, and a message deleted
    ///   here left its header row behind as a ghost (the repeated banner and
    ///   "needs resync" report): the inbox counts it and so does search, until
    ///   the row is dropped.
    /// - "me": capitals and extra flags on the server's `\Seen`, a reissued uid
    ///   whose header is another message, and a folder outside the INBOX scope.
    #[test]
    fn all_inboxes_over_three_accounts_follow_each_accounts_own_read_state() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        use std::collections::{BTreeMap, BTreeSet};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let unread_by_name = |account: &str, dir: &str, uids: &[u32]| {
            let cur = root.join("Maildir").join(account).join(dir).join("cur");
            for uid in uids {
                std::fs::rename(cur.join(format!("{uid}{INFO_PREFIX}S.eml")), cur.join(format!("{uid}{INFO_PREFIX}.eml"))).unwrap();
            }
        };
        seed(root, "gmail", "INBOX", 6);
        unread_by_name("gmail", "INBOX", &[1, 2, 3, 4, 5, 6]);
        seed(root, "ltg", "INBOX", 4);
        std::fs::remove_file(root.join(format!("Maildir/ltg/INBOX/cur/4{INFO_PREFIX}S.eml"))).unwrap();
        seed(root, "ltg", "Archive", 2);
        unread_by_name("ltg", "Archive", &[1, 2]);
        seed(root, "me", "INBOX", 3);
        unread_by_name("me", "INBOX", &[1, 2, 3]);

        let (st, custody) = with_custody(root);
        let header = |uid: u32, id: &str, flags: &[&str]| serde_json::json!({"uid": uid, "messageId": id, "flags": flags});
        save_listing(&custody, "gmail", "INBOX", serde_json::json!({ "emails": [
            header(1, "<1@x.test>", &["\\Seen"]), header(2, "<2@x.test>", &["\\Seen"]),
            header(3, "<3@x.test>", &["\\Seen"]), header(4, "<4@x.test>", &["\\Seen"]),
            header(5, "<5@x.test>", &[]),
        ]}));
        save_listing(&custody, "ltg", "INBOX", serde_json::json!({ "emails": [
            header(1, "<1@x.test>", &[]), header(2, "<2@x.test>", &[]), header(3, "<3@x.test>", &["\\Seen"]),
            header(4, "<4@x.test>", &[]),
        ]}));
        save_listing(&custody, "me", "INBOX", serde_json::json!({ "emails": [
            header(1, "<1@x.test>", &["\\SEEN"]), header(2, "<2@x.test>", &["\\Seen", "\\Flagged"]),
            header(3, "<reissued@x.test>", &[]),
        ]}));
        let folders = ["gmail", "ltg", "me"].map(|a| (a.to_string(), "INBOX".to_string()));
        let mut swept = folders.to_vec();
        swept.push(("ltg".to_string(), "Archive".to_string()));
        sweep_now(&st, root, Some(swept));
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();

        // All Inboxes, or the same accounts with every folder.
        let unread = |inbox_only: bool| -> BTreeMap<String, BTreeSet<u32>> {
            let req = SearchRequest {
                account_ids: ["gmail", "ltg", "me"].map(String::from).to_vec(),
                mailboxes: inbox_only.then(|| vec!["INBOX".to_string()]),
                unread: Some(true),
                ..Default::default()
            };
            let mut by_account: BTreeMap<String, BTreeSet<u32>> = BTreeMap::new();
            for hit in crate::search_index::search_page(&st, &req).unwrap().expect("the index answers").hits {
                by_account.entry(hit.account_id).or_default().insert(hit.uid);
            }
            by_account
        };
        // The badge the inbox shows: its cached rows without a \Seen of any spelling.
        let inbox_unread = |account: &str| -> BTreeSet<u32> {
            let g = mailvault_core::custody::lock(&custody);
            mailvault_core::custody::cache::all_headers(g.as_ref().unwrap(), account, "INBOX").unwrap().iter()
                .filter(|r| !r["flags"].as_array().is_some_and(|f| f.iter().any(|f| f.as_str().is_some_and(|f| f.eq_ignore_ascii_case("\\seen")))))
                .map(|r| r["uid"].as_u64().unwrap() as u32)
                .collect()
        };
        let set = |uids: &[u32]| uids.iter().copied().collect::<BTreeSet<u32>>();
        let expect = |label: &str, gmail: &[u32], ltg: &[u32], me: &[u32]| {
            let want: BTreeMap<String, BTreeSet<u32>> = [("gmail", gmail), ("ltg", ltg), ("me", me)].into_iter()
                .filter(|(_, uids)| !uids.is_empty()).map(|(a, uids)| (a.to_string(), set(uids))).collect();
            assert_eq!(unread(true), want, "{label}");
        };
        let patch = |account: &str, uid: u32, flags: &[&str]| {
            let g = mailvault_core::custody::lock(&custody);
            let flags = flags.iter().map(|f| f.to_string()).collect();
            assert_eq!(mailvault_core::custody::cache::patch_flags(g.as_ref().unwrap(), account, "INBOX", &[(uid, flags)]).unwrap(), 1);
        };

        // Start. gmail: 1-4 read on the server despite their names, 5 unread, 6 (no row) by its name.
        // ltg: 1 and 2 unread on the server though read by name; the ghost 4 has no file.
        // me: 1 and 2 read (capitals, starred); 3's header is another message, so its own file's name stands.
        expect("start", &[5, 6], &[1, 2, 4], &[3]);
        assert_eq!(inbox_unread("gmail"), set(&[5]), "the inbox never lists the vault-only 6");
        // The index also holds a placeholder for a server message with no saved
        // file, so the ghost shows in search exactly as it shows in the inbox.
        assert_eq!(inbox_unread("ltg"), set(&[1, 2, 4]));
        let everywhere = |unread: bool| -> usize {
            let req = SearchRequest { account_ids: ["gmail", "ltg", "me"].map(String::from).to_vec(), unread: Some(unread), ..Default::default() };
            crate::search_index::search_page(&st, &req).unwrap().expect("the index answers").hits.len()
        };
        assert_eq!(everywhere(true), 6 + 2, "every folder: the INBOXes' six, and the Archive's two files unread by name");

        // The delete fix drops the ghost's header row. Search forgets its
        // placeholder at the next sweep; both then say the same about ltg.
        {
            let g = mailvault_core::custody::lock(&custody);
            mailvault_core::custody::cache::remove_headers(g.as_ref().unwrap(), "ltg", "INBOX", &[4]).unwrap();
        }
        assert_eq!(inbox_unread("ltg"), set(&[1, 2]));
        sweep_now(&st, root, Some(folders.to_vec()));
        expect("ghost dropped", &[5, 6], &[1, 2], &[3]);

        // Every account changes at once, with no sweep and no file touched.
        patch("gmail", 5, &["\\Seen"]);
        patch("ltg", 1, &["\\Seen"]);
        patch("me", 1, &[]);
        patch("me", 3, &["\\Seen"]);
        expect("read and unread elsewhere", &[6], &[2], &[1, 3]);
        assert_eq!(inbox_unread("me"), set(&[1]), "the reissued 3 is another message in the inbox, but still this file's in search");

        // The same request again after nothing changed: the overlay left nothing behind.
        expect("repeated", &[6], &[2], &[1, 3]);
        let left: i64 = lock(&st.db).as_ref().unwrap().query_row("SELECT count(*) FROM temp.header_seen", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn with_read_state_swaps_both_spellings_of_seen_and_keeps_the_rest() {
        let mut flags: Vec<String> = ["archived", "seen", "\\SEEN", "flagged"].map(String::from).to_vec();
        crate::search_index::with_read_state(&mut flags, false);
        assert_eq!(flags, vec!["archived", "flagged"]);
        crate::search_index::with_read_state(&mut flags, true);
        assert_eq!(flags, vec!["archived", "flagged", "seen", "\\Seen"]);
    }

    /// H3b (a): the header cache of an evicted folder is emptied (cleared by a
    /// UIDVALIDITY resync or a reset and refilling, or never filled). No
    /// header row is not "the server has none of them": the evicted rows stay
    /// searchable and the tags on them survive, since nothing is reported
    /// removed. Once headers are back, the listing decides again.
    #[test]
    fn evicted_rows_and_their_tags_survive_a_folder_with_no_header_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 3);
        let (st, custody) = with_custody(root);
        let folder = || Some(vec![("acct".to_string(), "Projects_2026".to_string())]);
        let listing = |uids: &[u32]| serde_json::json!({ "emails": uids.iter().map(|u| serde_json::json!({"uid": u, "messageId": format!("<{u}@x.test>")})).collect::<Vec<_>>() });
        save_listing(&custody, "acct", "Projects/2026", listing(&[1, 2, 3]));
        sweep_now(&st, root, folder());
        let tag = mailvault_core::app_db::with(root, |c| {
            let tag = mailvault_core::app_db::tags::ensure(c, "Clients", "")?;
            let targets: Vec<_> = ["1@x.test", "2@x.test"]
                .iter()
                .map(|k| mailvault_core::app_db::tags::Target { account_id: "acct".into(), msg_key: k.to_string() })
                .collect();
            mailvault_core::app_db::tags::assign(c, &tag.id, &targets)?;
            Ok(tag.id)
        })
        .unwrap();
        let tagged = |key: &str| {
            mailvault_core::app_db::with(root, |c| mailvault_core::app_db::tags::for_messages(c, "acct", &[key.to_string()]))
                .unwrap()
                .get(key)
                .is_some_and(|tags| tags.contains(&tag))
        };

        let cur = root.join("Maildir/acct/Projects_2026/cur");
        std::fs::remove_file(cur.join(format!("1{INFO_PREFIX}S.eml"))).unwrap();
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3], "evicted while listed: kept");

        {
            let g = mailvault_core::custody::lock(&custody);
            mailvault_core::custody::cache::clear_headers(g.as_ref().unwrap(), Some("acct"), Some("Projects/2026")).unwrap();
        }
        std::fs::remove_file(cur.join(format!("2{INFO_PREFIX}S.eml"))).unwrap();
        sweep_now(&st, root, folder());
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3], "no header row for the folder: nothing removed");
        assert!(tagged("1@x.test") && tagged("2@x.test"), "no removal reported, so no tag pruned");

        save_listing(&custody, "acct", "Projects/2026", listing(&[1, 3]));
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 3], "refilled: uid 2 is gone from the server");
        assert!(tagged("1@x.test"), "the kept message keeps its tag");
        assert!(!tagged("2@x.test"), "the removed one's tag goes, as before");
    }

    fn tag_messages(root: &std::path::Path, keys: &[&str]) -> String {
        mailvault_core::app_db::with(root, |c| {
            let tag = mailvault_core::app_db::tags::ensure(c, "Clients", "")?;
            let targets: Vec<_> =
                keys.iter().map(|k| mailvault_core::app_db::tags::Target { account_id: "acct".into(), msg_key: k.to_string() }).collect();
            mailvault_core::app_db::tags::assign(c, &tag.id, &targets)?;
            Ok(tag.id)
        })
        .unwrap()
    }

    fn is_tagged(root: &std::path::Path, tag: &str, key: &str) -> bool {
        mailvault_core::app_db::with(root, |c| mailvault_core::app_db::tags::for_messages(c, "acct", &[key.to_string()]))
            .unwrap()
            .get(key)
            .is_some_and(|tags| tags.iter().any(|t| t == tag))
    }

    fn header_rows(uids: &[u32]) -> Vec<serde_json::Value> {
        uids.iter().map(|u| serde_json::json!({"uid": u, "messageId": format!("<{u}@x.test>"), "subject": format!("Seed {u}")})).collect()
    }

    /// H3b fix 1: a refill after a clear lands newest first; evicted mail is
    /// old and comes last. Until the cache holds the server's count again,
    /// "not listed" proves nothing: the evicted rows and their tags stay.
    #[test]
    fn evicted_rows_and_tags_survive_a_partial_refill_until_the_cache_is_complete() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 3);
        let (st, custody) = with_custody(root);
        let folder = || Some(vec![("acct".to_string(), "Projects_2026".to_string())]);
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({"syncTotalEmails": 3, "emails": header_rows(&[1, 2, 3])}));
        sweep_now(&st, root, folder());
        let tag = tag_messages(root, &["1@x.test", "2@x.test"]);
        let cur = root.join("Maildir/acct/Projects_2026/cur");
        std::fs::remove_file(cur.join(format!("1{INFO_PREFIX}S.eml"))).unwrap();
        std::fs::remove_file(cur.join(format!("2{INFO_PREFIX}S.eml"))).unwrap();
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3]);

        {
            let g = mailvault_core::custody::lock(&custody);
            mailvault_core::custody::cache::clear_headers(g.as_ref().unwrap(), Some("acct"), Some("Projects/2026")).unwrap();
        }
        // The server now holds 1 and 3; the refill has only reached uid 3.
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({"syncTotalEmails": 2, "emails": header_rows(&[3])}));
        sweep_now(&st, root, folder());
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3], "a partial listing removes nothing");
        assert!(is_tagged(root, &tag, "1@x.test") && is_tagged(root, &tag, "2@x.test"));

        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({"emails": header_rows(&[1])}));
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 3], "complete again: uid 2 is gone from the server");
        assert!(is_tagged(root, &tag, "1@x.test"));
        assert!(!is_tagged(root, &tag, "2@x.test"));
    }

    /// A move takes mail off the source folder before the destination's header
    /// cache lists it, so for a moment no row holds its identity. A message
    /// that never had a file keeps its tags through that; only its row goes.
    #[test]
    fn a_never_downloaded_message_keeps_its_tags_when_it_leaves_a_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "INBOX", 1);
        let (st, custody) = with_custody(root);
        let folder = || Some(vec![("acct".to_string(), "INBOX".to_string())]);
        save_listing(&custody, "acct", "INBOX", serde_json::json!({"syncTotalEmails": 2, "emails": header_rows(&[1, 2])}));
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2]);
        let tag = tag_messages(root, &["2@x.test"]);
        save_listing(&custody, "acct", "INBOX", serde_json::json!({"removedUids": [2]}));
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1]);
        assert!(is_tagged(root, &tag, "2@x.test"), "moved, not deleted: its tag waits for the other folder");
    }

    /// H3b fix 2 + round 2 (N1): the app's delete and Empty Trash send only
    /// `removedUids` (no daemon sync follows). The daemon's recorded server
    /// count stays as it is, and the app's removals are tallied apart
    /// (`appRemovedSinceSync`, round 3), so the list stays complete: one
    /// deleted message leaves search at once, and an emptied Trash is a
    /// verified empty listing.
    #[test]
    fn a_folder_the_server_counts_empty_drops_its_fileless_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Trash", 3);
        let (st, custody) = with_custody(root);
        let folder = || Some(vec![("acct".to_string(), "Trash".to_string())]);
        save_listing(&custody, "acct", "Trash", serde_json::json!({"syncTotalEmails": 3, "emails": header_rows(&[1, 2, 3])}));
        sweep_now(&st, root, folder());
        let cur = root.join("Maildir/acct/Trash/cur");
        std::fs::remove_file(cur.join(format!("2{INFO_PREFIX}S.eml"))).unwrap();
        save_listing(&custody, "acct", "Trash", serde_json::json!({"removedUids": [2]}));
        sweep_now(&st, root, folder());
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 3], "an in-app delete leaves search on its own nudge");

        std::fs::remove_file(cur.join(format!("1{INFO_PREFIX}S.eml"))).unwrap();
        std::fs::remove_file(cur.join(format!("3{INFO_PREFIX}S.eml"))).unwrap();
        save_listing(&custody, "acct", "Trash", serde_json::json!({"removedUids": [1, 3]}));
        sweep_now(&st, root, folder());
        assert!(indexed_uids(&st, "acct").is_empty(), "Empty Trash: verified empty, nothing left to find");
    }

    /// H3b fix 1 for the header-only rows: none while a folder's cache is
    /// partial, all once it is complete, and a folder the header cache has
    /// never seen gets none.
    #[test]
    fn header_only_rows_wait_for_a_complete_header_cache() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 2);
        seed(root, "acct", "Never_synced", 1);
        let (st, custody) = with_custody(root);
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({"syncTotalEmails": 3, "emails": header_rows(&[3])}));
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 1, 2], "files only");

        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({"emails": header_rows(&[1, 2])}));
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 1, 2, 3]);
    }

    /// Mail that arrives after the index was built and is never downloaded
    /// (server only) has no file for a pass to read. Its header row makes the
    /// index entry, so views, search and "hide mail from views" know it; the
    /// entry goes when the server no longer lists the message. One event says
    /// the rows changed, and a pass that changed none says nothing.
    #[test]
    fn server_only_mail_that_arrives_after_the_first_pass_is_indexed() {
        use mailvault_core::search_index::{db, lock, query::{member_keys, SearchRequest}};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "INBOX", 2);
        let (st, custody) = with_custody(root);
        save_listing(&custody, "acct", "INBOX", serde_json::json!({"syncTotalEmails": 2, "emails": header_rows(&[1, 2])}));
        sweep_now(&st, root, None);
        assert!(db::first_pass_done(lock(&st.db).as_ref().unwrap()));

        let found = || -> Vec<u32> {
            let req = SearchRequest { account_id: "acct".into(), from_any: vec!["aruodas.test".into()], ..Default::default() };
            member_keys(lock(&st.db).as_ref().unwrap(), &req).unwrap().into_iter().map(|(_, _, uid)| uid).collect()
        };
        let mut events = st.bus.subscribe();
        let mut rows_changed = || {
            let mut seen = 0;
            while let Ok(line) = events.try_recv() {
                seen += usize::from(line.contains("\"search-index-rows-changed\""));
            }
            seen
        };
        let folder = || Some(vec![("acct".to_string(), "INBOX".to_string())]);
        save_listing(&custody, "acct", "INBOX", serde_json::json!({"syncTotalEmails": 3, "emails": [
            {"uid": 3, "messageId": "<3@x.test>", "subject": "Nauji skelbimai", "from": {"address": "info@aruodas.test"},
             "date": "Wed, 02 Dec 2026 07:03:56 +0000", "flags": []},
        ]}));
        sweep_now(&st, root, folder());
        assert_eq!(found(), vec![3], "found by its sender, with no file");
        assert_eq!(rows_changed(), 1, "said once");

        sweep_now(&st, root, folder());
        assert_eq!(found(), vec![3], "kept while the server lists it");
        assert_eq!(rows_changed(), 0, "nothing changed, nothing said");

        save_listing(&custody, "acct", "INBOX", serde_json::json!({"removedUids": [3]}));
        sweep_now(&st, root, folder());
        assert!(found().is_empty(), "gone with the server's copy");
        assert_eq!(rows_changed(), 1);
    }

    /// A folder as an MBOX import "as a separate folder" leaves it: its
    /// marker names it, and no server lists it.
    fn mark_local(root: &std::path::Path, account: &str, name: &str) {
        let folder = root.join("Maildir").join(account).join(mailvault_core::search_index::text::vault_dir_name(name));
        let marker = mailvault_core::local_folder::Marker { kind: "import".into(), name: name.into(), created: 1, source: "t.mbox".into(), parent: None };
        mailvault_core::local_folder::write_marker(&folder, &marker).unwrap();
    }

    fn uids_in(st: &crate::search_index::SearchIndexState, dir: &str) -> Vec<u32> {
        let g = mailvault_core::search_index::lock(&st.db);
        let mut stmt = g.as_ref().unwrap().prepare("SELECT uid FROM messages WHERE vault_dir = ?1 ORDER BY uid").unwrap();
        stmt.query_map([dir], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    /// A vault-only folder has no server listing and never will: its files
    /// are the whole truth. A message deleted inside it leaves search on the
    /// next pass, the nudge's scoped one or a full one, and the rest stay. An
    /// unmarked folder with no header rows is the control: without a listing
    /// its gone row is kept, as before.
    #[test]
    fn a_message_deleted_inside_a_local_folder_leaves_search() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "MBOX_import_2026-09-29", 3);
        mark_local(root, "acct", "MBOX import 2026-09-29");
        seed(root, "acct", "Never_synced", 2);
        let (st, _custody) = with_custody(root);
        let folder = || Some(vec![("acct".to_string(), "MBOX_import_2026-09-29".to_string())]);
        sweep_now(&st, root, None);
        assert_eq!(uids_in(&st, "MBOX_import_2026-09-29"), vec![1, 2, 3]);

        let cur = root.join("Maildir/acct/MBOX_import_2026-09-29/cur");
        std::fs::remove_file(cur.join(format!("2{INFO_PREFIX}S.eml"))).unwrap();
        sweep_now(&st, root, folder());
        assert_eq!(uids_in(&st, "MBOX_import_2026-09-29"), vec![1, 3], "the scoped pass drops it");

        std::fs::remove_file(cur.join(format!("1{INFO_PREFIX}S.eml"))).unwrap();
        std::fs::remove_file(root.join(format!("Maildir/acct/Never_synced/cur/1{INFO_PREFIX}S.eml"))).unwrap();
        sweep_now(&st, root, None);
        assert_eq!(uids_in(&st, "MBOX_import_2026-09-29"), vec![3], "and a full pass");
        assert_eq!(uids_in(&st, "Never_synced"), vec![1, 2], "the control: no marker, no listing, kept");
    }

    /// Header-only rows come from the header cache, which never speaks for a
    /// local folder. Twice: a plain local folder, and one with a header cache
    /// left under its name.
    #[test]
    fn a_local_folder_gets_no_header_only_rows() {
        use mailvault_core::search_index::{db, lock};
        for leftover in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            seed(root, "acct", "MBOX_import_2026-09-29", 2);
            mark_local(root, "acct", "MBOX import 2026-09-29");
            let (st, custody) = with_custody(root);
            if leftover {
                save_listing(&custody, "acct", "MBOX import 2026-09-29", serde_json::json!({"syncTotalEmails": 1, "emails": header_rows(&[9])}));
            }
            sweep_now(&st, root, None);
            assert_eq!(uids_in(&st, "MBOX_import_2026-09-29"), vec![1, 2], "its files, no header-only rows");
        }
    }

    /// Removing an account deletes `Maildir/<account>/`: its rows go through
    /// the folder prune, not reconcile, so the no-header-rows keep rule (its
    /// header cache is wiped too) never holds them.
    #[test]
    fn a_removed_accounts_rows_go_although_it_has_no_header_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "gone", "INBOX", 2);
        seed(root, "kept", "INBOX", 1);
        let (st, _custody) = with_custody(root);
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "gone"), vec![1, 2]);
        std::fs::remove_dir_all(root.join("Maildir/gone")).unwrap();
        sweep_now(&st, root, None);
        assert!(indexed_uids(&st, "gone").is_empty());
        assert_eq!(indexed_uids(&st, "kept"), vec![1]);
    }

    /// H3b (b): a rebuilt index is re-derived from `cur/`, which no longer
    /// holds evicted mail. The first passes add a header-only row for every
    /// uid the header cache lists for the folder with no file; while the
    /// custody store cannot answer (startup recovery runs before it opens)
    /// a later pass does it.
    #[test]
    fn a_rebuilt_index_finds_evicted_mail_by_its_headers_once_custody_answers() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        seed(root, "acct", "Projects_2026", 2);
        let (st, custody) = with_custody(root);
        let conn = mailvault_core::custody::lock(&custody).take();

        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2]);

        *mailvault_core::custody::lock(&custody) = conn;
        save_listing(&custody, "acct", "Projects/2026", serde_json::json!({ "emails": [
            {"uid": 1, "messageId": "<1@x.test>", "subject": "Seed 1"},
            {"uid": 3, "messageId": "<3@x.test>", "subject": "Evicted budget", "from": {"name": "Carol", "address": "carol@x.test"},
             "to": [{"address": "bob@x.test"}], "date": "Sat, 12 Sep 2026 10:00:00 +0000", "flags": ["\\Seen", "archived"]},
        ]}));
        sweep_now(&st, root, None);
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3]);
        let hits = |q: &str| -> Vec<u32> {
            let g = lock(&st.db);
            let mut stmt = g.as_ref().unwrap().prepare("SELECT uid FROM messages WHERE id IN (SELECT rowid FROM msg_fts WHERE msg_fts MATCH ?1) ORDER BY uid").unwrap();
            stmt.query_map([q], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(hits("\"budget\""), vec![3], "by subject");
        assert_eq!(hits("\"carol@x.test\""), vec![3], "by sender");
        let (flags, snippet): (String, Option<String>) = lock(&st.db)
            .as_ref()
            .unwrap()
            .query_row("SELECT flags, snippet FROM messages WHERE uid = 3", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((flags.as_str(), snippet), ("S", None));

        let again = sweep_now(&st, root, None);
        assert_eq!(again.parsed, 0, "nothing re-read");
        assert_eq!(indexed_uids(&st, "acct"), vec![1, 2, 3], "still listed: kept");
    }

    #[test]
    fn status_carries_first_pass_done() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        assert_eq!(crate::search_index::status_json(&st)["firstPassDone"], false, "closed");
        *lock(&st.db) = Some(db::open(tmp.path()).unwrap());
        *st.root.lock().unwrap() = Some(tmp.path().to_path_buf());
        assert_eq!(crate::search_index::status_json(&st)["firstPassDone"], false);
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();
        assert_eq!(crate::search_index::status_json(&st)["firstPassDone"], true);
    }

    #[test]
    fn a_disabled_index_reports_off_and_search_unavailable() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        // Open, root set and first pass done: the state search actually sees right
        // after configure-off or destroy, not a closed index that already answers
        // {available:false} on its own. Discriminates the `enabled` gate in
        // `search_reply` from the "no connection" branch it would fall through to.
        *lock(&st.db) = Some(db::open(tmp.path()).unwrap());
        *st.root.lock().unwrap() = Some(tmp.path().to_path_buf());
        db::meta_set(lock(&st.db).as_ref().unwrap(), db::FIRST_PASS_DONE, "1").unwrap();
        *st.enabled.lock().unwrap() = Some(false);
        let s = crate::search_index::status_json(&st);
        assert_eq!((s["available"].as_bool(), s["state"].as_str()), (Some(false), Some("off")));
        let req = mailvault_core::search_index::query::SearchRequest { account_id: "acct".into(), query: "x".into(), ..Default::default() };
        let reply = crate::search_index::search_reply(&st, &req).unwrap();
        assert_eq!(reply["available"], false);
        assert_eq!(reply["reason"], "off");
    }

    /// Not a gate. The app parser over 50k ~3 KB multipart files, then what
    /// `vault_search` does per query (`search`, then `assemble_rows`), on a warm
    /// page cache (the files were just written). On the mini:
    /// cargo test -p mailvault-daemon --release search_index_bench -- --ignored --nocapture
    #[test]
    #[ignore]
    fn search_index_bench_50k_real_parser() {
        use mailvault_core::search_index::{db, lock, query::{search, SearchRequest}, reconcile::{self, IndexConfig}};
        use std::time::{Duration, Instant};

        // splitmix64: which messages carry a word is set by its rate alone.
        fn mix(mut x: u64) -> u64 {
            x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
            x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            x ^ (x >> 31)
        }
        // No filler word contains a dictionary word, "update" or a digit.
        const FILLER: [&str; 32] = [
            "please", "review", "attached", "notes", "thanks", "regards", "schedule", "team", "project", "status",
            "follow", "question", "morning", "office", "travel", "weekend", "details", "summary", "action", "items",
            "customer", "product", "launch", "design", "draft", "final", "approve", "agenda", "call", "friday",
            "monday", "report",
        ];
        // (word, percent of messages whose body carries it)
        const DICT: [(&str, u64); 10] = [
            ("invoice", 5), ("meeting", 6), ("budget", 8), ("shipment", 3), ("contract", 4),
            ("会議", 3), ("資料", 2), ("Réunion", 1), ("delivery", 10), ("quarterly", 7),
        ];
        const N: u32 = 50_000;
        const NEWEST: i64 = 1_789_207_200; // Sat, 12 Sep 2026 10:00:00 +0000; message i is i*10 minutes older

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let t = Instant::now();
        let mut bytes = 0usize;
        for i in 1..=N {
            let seed = u64::from(i) << 20;
            let mut words: Vec<&str> = (0..200).map(|k| FILLER[(mix(seed | k) % FILLER.len() as u64) as usize]).collect();
            for (k, (w, pct)) in DICT.iter().enumerate() {
                let k = k as u64;
                if mix(seed | (1000 + k)) % 100 < *pct {
                    let at = (mix(seed | (2000 + k)) % words.len() as u64) as usize;
                    words.insert(at, *w);
                }
            }
            let text = words.chunks(20).map(|c| c.join(" ")).collect::<Vec<_>>().join("\r\n");
            let html = words.chunks(20).map(|c| format!("<p>{}</p>", c.join(" "))).collect::<String>();
            let subject = FILLER[(mix(seed | 3000) % FILLER.len() as u64) as usize];
            let date = chrono::DateTime::from_timestamp(NEWEST - i64::from(i) * 600, 0).unwrap().to_rfc2822();
            let eml = format!(
                "From: Sender {s} <sender{s}@x.test>\r\nTo: Me <me@x.test>\r\nSubject: {subject} update {i}\r\nMessage-ID: <{i}@x.test>\r\nDate: {date}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body>{html}</body></html>\r\n--b--\r\n",
                s = i % 50
            );
            bytes += eml.len();
            let cur = root.join("Maildir/bench").join(["INBOX", "Archive", "Sent"][(i % 3) as usize]).join("cur");
            std::fs::create_dir_all(&cur).unwrap();
            std::fs::write(cur.join(format!("{i}{INFO_PREFIX}S.eml")), eml).unwrap();
        }
        println!("corpus n={N} avg_bytes={} write={:?}", bytes / N as usize, t.elapsed());

        let db: mailvault_core::search_index::SharedConn = std::sync::Mutex::new(Some(db::open(root).unwrap()));
        let maildir = root.join("Maildir");
        let parser_calls = std::sync::atomic::AtomicUsize::new(0);
        let parse = |raw: &[u8], uid, filename: &str| {
            parser_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            crate::search_index::index_doc_from_light(raw, uid, filename)
        };
        let t = Instant::now();
        for (a, d) in reconcile::list_vault_dirs(&maildir).unwrap() {
            reconcile::reconcile_mailbox(&db, &maildir, &a, &d, IndexConfig { bodies: true, attachments: true, image_text: true }, &parse, &|| true, &mut |_| {}).unwrap();
        }
        assert_eq!(parser_calls.load(std::sync::atomic::Ordering::SeqCst), N as usize);
        println!("index_build n={N} elapsed={:?}", t.elapsed());
        {
            let g = lock(&db);
            let conn = g.as_ref().unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
            let t = Instant::now();
            let c = db::counts(conn);
            println!("db_bytes={} counts indexed={} total={} elapsed={:?}", db::db_size_bytes(root), c.indexed, c.total, t.elapsed());
        }

        let req = |q: &str| SearchRequest { account_id: "bench".into(), query: q.into(), ..Default::default() };
        let invoice = req("invoice");
        let warm_page = search(lock(&db).as_ref().unwrap(), &invoice).unwrap();
        let _warm_rows = crate::search_index::assemble_rows(&warm_page);
        parser_calls.store(0, std::sync::atomic::Ordering::SeqCst);
        let t = Instant::now();
        let page = search(lock(&db).as_ref().unwrap(), &invoice).unwrap();
        let rows = crate::search_index::assemble_rows(&page);
        let elapsed = t.elapsed();
        let result_parse_calls = parser_calls.load(std::sync::atomic::Ordering::SeqCst);
        println!("warm_query \"invoice\" hits={} rows={} search_plus_assembly={elapsed:?} parser_calls={result_parse_calls}", page.hits.len(), rows.len());
        assert!(elapsed < Duration::from_millis(200), "warm indexed search and row assembly took {elapsed:?}, expected < 200 ms");
        assert_eq!(result_parse_calls, 0, "indexed result assembly invoked the MIME parser");
        let week = SearchRequest { date_from: Some(NEWEST - 7 * 86_400), date_to: Some(NEWEST), ..req("") };
        for (label, r) in [("budget meeting", req("budget meeting")), ("会議", req("会議")), ("update 4999", req("update 4999")), ("<empty>, last 7 days", week)] {
            let t = Instant::now();
            let page = search(lock(&db).as_ref().unwrap(), &r).unwrap();
            let searched = t.elapsed();
            let t = Instant::now();
            let rows = crate::search_index::assemble_rows(&page);
            println!("query {label:?} total={} hits={} rows={} search={searched:?} assemble={:?}", page.total, page.hits.len(), rows.len(), t.elapsed());
        }
    }

    fn seed(root: &std::path::Path, account: &str, dir: &str, n: u32) {
        let cur = root.join("Maildir").join(account).join(dir).join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        for uid in 1..=n {
            std::fs::write(cur.join(format!("{uid}{INFO_PREFIX}S.eml")), format!("From: a@x.test\r\nSubject: Seed {uid}\r\nMessage-ID: <{uid}@x.test>\r\nDate: Sat, 12 Sep 2026 10:00:00 +0000\r\n\r\nbody {uid}\r\n")).unwrap();
        }
    }

    fn state(root: &std::path::Path) -> std::sync::Arc<crate::search_index::SearchIndexState> {
        crate::search_index::SearchIndexState::new(root.to_path_buf(), root.to_path_buf(), true, crate::events::EventBus::new(64))
    }

    fn cfg() -> crate::search_index::ConfigArgs {
        serde_json::from_value(serde_json::json!({"enabled": true, "bodies": true})).unwrap()
    }

    fn wait_for(st: &crate::search_index::SearchIndexState, what: &str, ok: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            let s = crate::search_index::status_json(st);
            if ok(&s) { return s; }
            assert!(std::time::Instant::now() < deadline, "timed out waiting for {what}; last status {s}");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    /// Polls a progress-bus subscriber until a `search-index-progress` payload
    /// matches `pred`, or `timeout` elapses. Task 1.11 review M5: only
    /// `TryRecvError::Empty` means "nothing yet" — `Lagged` (a skipped emit,
    /// including the one under test) or `Closed` must fail loudly, never be
    /// treated the same as empty and silently waited past.
    fn recv_progress(
        rx: &mut tokio::sync::broadcast::Receiver<std::sync::Arc<str>>,
        pred: impl Fn(&serde_json::Value) -> bool,
        timeout: std::time::Duration,
    ) -> Option<serde_json::Value> {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            match rx.try_recv() {
                Ok(line) => {
                    if let Some((name, payload)) = mailvault_core::daemon_ipc::parse_event(&line) {
                        if name == "search-index-progress" && pred(&payload) {
                            return Some(payload);
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => std::thread::sleep(std::time::Duration::from_millis(20)),
                Err(e) => panic!("progress bus error while waiting for an event: {e:?}"),
            }
        }
        None
    }

    fn index_file(root: &std::path::Path) -> std::path::PathBuf {
        root.join(mailvault_core::search_index::db::DB_DIR).join(mailvault_core::search_index::db::DB_FILE)
    }

    #[test]
    fn a_worker_that_is_never_enabled_never_creates_the_index() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 3);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(crate::search_index::status_json(&st)["state"], "starting", "unconfigured");
        let mut off = cfg();
        off.enabled = false;
        crate::search_index::configure(&st, off);
        wait_for(&st, "off", |s| s["state"] == "off");
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!index_file(tmp.path()).exists(), "configure {{enabled:false}} must never open or create index.db");
    }

    #[test]
    fn enabling_builds_the_index_and_records_the_first_pass() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 3);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        let s = wait_for(&st, "first pass", |s| s["firstPassDone"] == true && s["state"] == "idle");
        assert_eq!((s["indexed"].as_u64(), s["total"].as_u64(), s["complete"].as_bool()), (Some(3), Some(3), Some(true)));
    }

    #[test]
    fn runtime_query_sql_failure_returns_an_error_then_worker_rebuilds_derived_index() {
        use mailvault_core::search_index::{db, lock, query::SearchRequest};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        let mail = tmp.path().join(format!("Maildir/acct/INBOX/cur/1{INFO_PREFIX}S.eml"));
        let mail_before = std::fs::read(&mail).unwrap();
        let sentinel = tmp.path().join("custody/search-recovery-sentinel.bin");
        std::fs::create_dir_all(sentinel.parent().unwrap()).unwrap();
        std::fs::write(&sentinel, b"custody data survives derived-index recovery").unwrap();
        let custody_before = std::fs::read(&sentinel).unwrap();
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "initial index", |s| s["firstPassDone"] == true && s["state"] == "idle");

        lock(&st.db).as_ref().unwrap().execute_batch("DROP TABLE messages").unwrap();
        let request = SearchRequest { account_id: "acct".into(), query: "body 1".into(), ..Default::default() };
        assert!(crate::search_index::search_reply(&st, &request).is_err(), "the RPC that detects a live-connection failure returns its SQL error");

        let recovered = wait_for(&st, "automatic structural recovery", |s| s["firstPassDone"] == true && s["state"] == "idle" && s["errorKey"].is_null());
        assert_eq!(recovered["available"], true);
        let reply = crate::search_index::search_reply(&st, &request).unwrap();
        assert_eq!(reply["available"], true);
        assert_eq!(reply["rows"][0]["subject"], "Seed 1");
        assert_eq!(std::fs::read(mail).unwrap(), mail_before, "recovery reads, never rewrites, mail");
        assert_eq!(std::fs::read(sentinel).unwrap(), custody_before, "recovery never opens or changes custody");
        let guard = lock(&st.db);
        assert_eq!(db::meta_get(guard.as_ref().unwrap(), db::FIRST_PASS_DONE).as_deref(), Some("1"));
    }

    #[test]
    fn enabled_startup_automatically_rebuilds_a_newer_search_schema() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        {
            let conn = db::open(tmp.path()).unwrap();
            db::meta_set(&conn, "schema_version", "99").unwrap();
        }
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        let status = wait_for(&st, "newer schema recovery", |s| s["state"] == "idle" && s["firstPassDone"] == true && s["errorKey"].is_null());
        assert_eq!(status["available"], true);
        assert_eq!(status["indexed"], 1);
        let guard = lock(&st.db);
        assert_eq!(
            db::meta_get(guard.as_ref().unwrap(), "schema_version"),
            Some(db::SCHEMA_VERSION.to_string()),
            "the rebuild writes the schema this build knows, whatever number that is"
        );
    }

    #[test]
    fn a_scoped_nudge_after_startup_lock_retries_with_a_full_first_pass() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        seed(tmp.path(), "acct", "Archive", 1);
        let holder = db::open(tmp.path()).unwrap();
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "transient startup-lock error", |s| s["state"] == "error");
        drop(holder);

        crate::search_index::nudge(&st, "acct", "INBOX");
        let recovered = wait_for(&st, "full first pass after scoped nudge", |s| s["state"] == "idle" && s["firstPassDone"] == true);
        assert_eq!(recovered["indexed"], 2, "reopening after the failed startup must reconcile every folder");
        assert_eq!(lock(&st.db).as_ref().unwrap().query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
    }

    #[test]
    fn non_text_first_pass_metadata_rebuilds_automatically_without_touching_mail_or_custody() {
        use mailvault_core::search_index::{db, query::SearchRequest};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        let mail = tmp.path().join(format!("Maildir/acct/INBOX/cur/1{INFO_PREFIX}S.eml"));
        let mail_before = std::fs::read(&mail).unwrap();
        let sentinel = tmp.path().join("custody/search-recovery-sentinel.bin");
        std::fs::create_dir_all(sentinel.parent().unwrap()).unwrap();
        std::fs::write(&sentinel, b"custody survives malformed derived metadata").unwrap();
        let custody_before = std::fs::read(&sentinel).unwrap();
        let conn = db::open(tmp.path()).unwrap();
        conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('first_pass_done', X'00')", []).unwrap();
        drop(conn);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        let status = wait_for(&st, "automatic malformed-metadata rebuild", |s| s["state"] == "idle" && s["firstPassDone"] == true && s["errorKey"].is_null());
        assert_eq!(status["available"], true);
        assert_eq!(status["indexed"], 1);

        let reply = crate::search_index::search_reply(
            &st,
            &SearchRequest { account_id: "acct".into(), query: "body 1".into(), ..Default::default() },
        ).unwrap();
        assert_eq!(reply["available"], true);
        assert_eq!(reply["rows"][0]["subject"], "Seed 1");
        assert_eq!(std::fs::read(mail).unwrap(), mail_before, "recovery reads, never rewrites, source mail");
        assert_eq!(std::fs::read(sentinel).unwrap(), custody_before, "recovery never opens or changes custody data");
    }

    #[test]
    fn first_pass_meta_write_failure_stays_in_error_and_retries_after_the_obstacle_is_removed() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        {
            let conn = db::open(tmp.path()).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER reject_first_pass BEFORE INSERT ON meta
                 WHEN NEW.key = 'first_pass_done'
                 BEGIN SELECT RAISE(FAIL, 'injected first-pass write failure'); END;",
            )
            .unwrap();
        }

        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        let failed = wait_for(&st, "first-pass meta write error", |status| status["state"] == "error");
        assert_eq!(failed["available"], true, "the SQL connection remains usable while recording first-pass completion fails");
        assert_eq!(failed["firstPassDone"], false);
        assert_eq!(failed["errorKey"], "searchIndex.recoveryFailed");

        lock(&st.db)
            .as_ref()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_first_pass")
            .unwrap();

        let recovered = wait_for(&st, "automatic first-pass retry", |status| status["state"] == "idle" && status["firstPassDone"] == true);
        assert_eq!(recovered["available"], true);
        assert_eq!(recovered["errorKey"], serde_json::Value::Null);
        assert_eq!(recovered["indexed"], 1);
    }

    #[test]
    fn transient_lock_nudges_respect_retry_deadline_then_recover_automatically() {
        use mailvault_core::search_index::{db, lock};
        let tmp = tempfile::tempdir().unwrap();
        let holder = db::open(tmp.path()).unwrap();
        db::meta_set(&holder, "transient_sentinel", "keep").unwrap();
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        let failed = wait_for(&st, "lock error state", |s| s["state"] == "error");
        assert_eq!(failed["errorKey"], "searchIndex.recoveryFailed");
        let attempts = st.worker_passes.load(std::sync::atomic::Ordering::SeqCst);
        for _ in 0..3 {
            crate::search_index::nudge(&st, "acct", "INBOX");
            std::thread::sleep(std::time::Duration::from_millis(50));
            assert_eq!(st.worker_passes.load(std::sync::atomic::Ordering::SeqCst), attempts, "automatic folder nudges must not bypass the bounded recovery delay");
        }
        drop(holder);
        let recovered = wait_for(&st, "retry after removing lock", |s| s["state"] == "idle" && s["firstPassDone"] == true);
        assert_eq!(recovered["available"], true);
        let guard = lock(&st.db);
        assert_eq!(db::meta_get(guard.as_ref().unwrap(), "transient_sentinel").as_deref(), Some("keep"));
    }

    #[test]
    fn an_unreachable_vault_reports_a_retryable_error_and_opens_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), false, crate::events::EventBus::new(8));
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        std::thread::sleep(std::time::Duration::from_millis(500));
        let status = crate::search_index::status_json(&st);
        assert_eq!(status["state"], "error");
        assert_eq!(status["errorKey"], "searchIndex.recoveryFailed");
        assert!(!index_file(tmp.path()).exists());
    }

    #[test]
    fn a_configured_closed_index_reopens_without_rebuilding() {
        use mailvault_core::search_index::{db, lock, reconcile::IndexConfig};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        {
            let conn = db::open(tmp.path()).unwrap();
            db::meta_set(&conn, "recovery_sentinel", "keep").unwrap();
        }
        let st = state(tmp.path());
        *st.enabled.lock().unwrap() = Some(true);
        *st.config.lock().unwrap() = Some(IndexConfig { bodies: true, attachments: false, image_text: false });

        assert!(super::run_pass(&st, false, false, false, Some(Vec::new())));

        assert_eq!(crate::search_index::status_json(&st)["available"], true);
        let guard = lock(&st.db);
        assert_eq!(db::meta_get(guard.as_ref().unwrap(), "recovery_sentinel").as_deref(), Some("keep"), "automatic recovery must reopen, not delete, the existing index");
    }

    #[test]
    fn disabling_after_open_before_install_discards_the_connection() {
        use mailvault_core::search_index::lock;
        use std::sync::{Arc, Barrier};
        let tmp = tempfile::tempdir().unwrap();
        let st = state(tmp.path());
        *st.enabled.lock().unwrap() = Some(true);
        *st.config.lock().unwrap() = Some(mailvault_core::search_index::reconcile::IndexConfig { bodies: true, attachments: false, image_text: false });
        let opened = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let opened_hook = Arc::clone(&opened);
        let release_hook = Arc::clone(&release);
        *st.open_before_install_hook.lock().unwrap() = Some(Arc::new(move || {
            opened_hook.wait();
            release_hook.wait();
        }));

        let opening = Arc::clone(&st);
        let join = std::thread::spawn(move || crate::search_index::open_into(&opening));
        opened.wait();
        crate::search_index::configure(&st, crate::search_index::ConfigArgs { enabled: false, bodies: true, attachments: false, image_text: false });
        release.wait();

        assert!(join.join().unwrap().is_ok());
        assert!(lock(&st.db).is_none(), "a connection opened by the superseded generation must not install");
        assert!(st.root.lock().unwrap().is_none());
    }

    #[test]
    fn extraction_result_from_an_old_generation_does_not_commit_to_a_reopened_index() {
        use mailvault_core::search_index::{attachments::{AttachmentInput, ExtractError, TextExtractor}, db, lock, query::SearchRequest, reconcile::{self, IndexDoc}};
        use std::sync::{mpsc, Arc, Mutex};

        struct BlockingPdf { entered: mpsc::Sender<()>, release: Mutex<mpsc::Receiver<()>> }
        impl TextExtractor for BlockingPdf {
            fn pdf_text_layer(&self, _bytes: &[u8]) -> Result<(String, usize), ExtractError> {
                self.entered.send(()).unwrap();
                self.release.lock().unwrap().recv().unwrap();
                Ok(("stale extracted text should never reach the replacement index".into(), 1))
            }
            fn pdf_ocr(&self, _bytes: &[u8], _max_pages: usize) -> Result<String, ExtractError> { unreachable!() }
            fn image_ocr(&self, _bytes: &[u8], _mime: &str) -> Result<String, ExtractError> { unreachable!() }
        }
        fn with_pending_part(conn: &rusqlite::Connection) {
            conn.execute(&"INSERT INTO messages(account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, has_attachments, body_state, row_json) VALUES ('acct', 'INBOX', 1, '1:2,.eml', 1, 1, 1, 1, 1, '{}')".replace(":2,", INFO_PREFIX), []).unwrap();
            conn.execute("INSERT INTO attachments(message_row, part_index, filename, mime, size, state) VALUES (1, 0, 'report.pdf', 'application/pdf', 100, 'pending')", []).unwrap();
            conn.execute(&"INSERT INTO messages(account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, subject_lc, body_state, row_json) VALUES ('acct', 'INBOX', 2, '2:2,.eml', 1, 1, 2, 'responsive indexed row', 1, '{\"subject\":\"Responsive indexed row\",\"from\":{\"name\":\"\",\"address\":\"sender@example.test\"},\"to\":[],\"cc\":[],\"bcc\":[]}')".replace(":2,", INFO_PREFIX), []).unwrap();
            let indexed_row = conn.last_insert_rowid();
            conn.execute("INSERT INTO msg_fts(rowid, subject, addrs, body, attach) VALUES (?1, 'Responsive indexed row', '', '', '')", [indexed_row]).unwrap();
            db::meta_set(conn, db::FIRST_PASS_DONE, "1").unwrap();
        }

        let old_root = tempfile::tempdir().unwrap();
        let new_root = tempfile::tempdir().unwrap();
        let st = state(old_root.path());
        let old = db::open(old_root.path()).unwrap();
        with_pending_part(&old);
        *lock(&st.db) = Some(old);
        *st.enabled.lock().unwrap() = Some(true);
        let generation = st.operation_generation.load(std::sync::atomic::Ordering::SeqCst);

        let new = db::open(new_root.path()).unwrap();
        with_pending_part(&new);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let extractor = Arc::new(BlockingPdf { entered: entered_tx, release: Mutex::new(release_rx) });
        let worker_state = Arc::clone(&st);
        let worker_extractor = Arc::clone(&extractor);
        let join = std::thread::spawn(move || reconcile::run_pending_extractions(
            &worker_state.db,
            true,
            false,
            true,
            worker_extractor.as_ref(),
            |_account, _dir, _uid, _filename, _part_index| Some((
                AttachmentInput { filename: "report.pdf".into(), mime: "application/pdf".into(), size: 100, bytes: vec![1] },
                IndexDoc::default(),
            )),
            &|| worker_state.operation_generation.load(std::sync::atomic::Ordering::SeqCst) == generation
                && *worker_state.enabled.lock().unwrap() == Some(true),
        ));

        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).expect("extractor did not reach the deterministic pause");

        // While extraction is paused outside the DB mutex, exercise the same
        // status, SQL search, disable, and rebuild entry points used by callers.
        // Bound the wait so a regressed lock scope fails cleanly after releasing
        // the extractor instead of hanging the test thread indefinitely.
        let (api_tx, api_rx) = mpsc::channel();
        let api_state = Arc::clone(&st);
        let api_join = std::thread::spawn(move || {
            let status = crate::search_index::status_json(&api_state);
            let reply = crate::search_index::search_reply(
                &api_state,
                &SearchRequest { account_id: "acct".into(), query: "responsive".into(), ..Default::default() },
            ).unwrap();
            crate::search_index::configure(&api_state, crate::search_index::ConfigArgs { enabled: false, bodies: true, attachments: true, image_text: true });
            crate::search_index::rebuild(&api_state);
            api_tx.send((status, reply)).unwrap();
        });
        let (status, reply) = match api_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            Ok(result) => result,
            Err(error) => {
                let _ = release_tx.send(());
                let extraction_result = join.join().unwrap();
                let _ = api_join.join();
                panic!("status/search/configure/rebuild did not respond while extraction was paused: {error}; extraction result {extraction_result:?}");
            }
        };
        api_join.join().unwrap();
        assert_eq!(status["available"], true);
        assert_eq!(reply["available"], true);
        assert_eq!(reply["rows"][0]["subject"], "Responsive indexed row");
        assert!(st.operation_generation.load(std::sync::atomic::Ordering::SeqCst) > generation);

        *lock(&st.db) = Some(new);
        release_tx.send(()).unwrap();
        assert_eq!(join.join().unwrap().unwrap(), 0);
        let guard = lock(&st.db);
        let conn = guard.as_ref().unwrap();
        let attachment_state: String = conn.query_row("SELECT state FROM attachments", [], |r| r.get(0)).unwrap();
        assert_eq!(attachment_state, "pending", "a slow result from the old generation must not update the replacement connection");
        let fts_rows: i64 = conn.query_row("SELECT count(*) FROM msg_fts", [], |r| r.get(0)).unwrap();
        assert_eq!(fts_rows, 1, "the replacement index retains its preexisting indexed row");
        let stale_hits = mailvault_core::search_index::query::search(
            conn,
            &SearchRequest { account_id: "acct".into(), query: "stale extracted text".into(), ..Default::default() },
        ).unwrap();
        assert!(stale_hits.hits.is_empty(), "the completed extractor result must never be searchable in the replacement index");
    }

    #[test]
    fn explicit_rebuild_replaces_an_unavailable_newer_schema_index() {
        use mailvault_core::search_index::{db, lock, reconcile::IndexConfig};
        let tmp = tempfile::tempdir().unwrap();
        {
            let conn = db::open(tmp.path()).unwrap();
            db::meta_set(&conn, "schema_version", "99").unwrap();
        }
        let st = state(tmp.path());
        *st.enabled.lock().unwrap() = Some(true);
        *st.config.lock().unwrap() = Some(IndexConfig { bodies: true, attachments: false, image_text: false });
        crate::search_index::open_into(&st);
        assert_eq!(crate::search_index::status_json(&st)["available"], false);
        assert!(st.root.lock().unwrap().is_none());
        {
            let conn = rusqlite::Connection::open(index_file(tmp.path())).unwrap();
            let version: String = conn.query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |row| row.get(0)).unwrap();
            assert_eq!(version, "99", "automatic open must preserve a newer-schema index");
        }

        crate::search_index::rebuild(&st);
        st.interrupt.store(false, std::sync::atomic::Ordering::SeqCst); // the worker clears this before processing the queued Rebuild signal
        assert!(super::run_pass(&st, false, false, false, None));

        let status = crate::search_index::status_json(&st);
        assert_eq!(status["available"], true);
        assert_eq!(status["state"], "idle");
        let guard = lock(&st.db);
        assert_eq!(db::meta_get(guard.as_ref().unwrap(), "schema_version"), Some(db::SCHEMA_VERSION.to_string()));
    }

    /// Task 1.10 review I1: `total` must count every listed folder from the
    /// very first progress emit of a first pass, not only the folders
    /// reconciled so far — otherwise an emit right after a folder's own
    /// batch commits reads `indexed == total` (falsely "complete") until
    /// later folders are visited, and the progress UI flickers/closes early.
    #[test]
    fn a_first_pass_counts_every_folder_before_the_first_emit() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 3);
        seed(tmp.path(), "acct", "Archive", 3);
        let st = state(tmp.path());
        let mut rx = st.bus.subscribe();
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());

        // The first progress emit where anything has actually been indexed:
        // whichever folder's batch commits first, before the other is visited.
        let s = recv_progress(&mut rx, |p| p["indexed"].as_u64().unwrap_or(0) > 0, std::time::Duration::from_secs(20))
            .expect("no progress emit with indexed > 0 within 20s");
        assert_eq!(s["total"].as_u64(), Some(6), "total must count BOTH folders from the first indexed emit, not just the one folder reconciled so far: {s}");
        assert_eq!(s["complete"].as_bool(), Some(false), "6 total, 3 indexed is not complete: {s}");
    }

    /// Task 1.11 review I1: after the first full pass every folder already has
    /// a `mailbox_scan` row, so a later full sweep must not `read_dir` it
    /// again — only `reconcile_mailbox`'s own listing should walk the vault a
    /// second time. `prescan_reads` (test-only, per-state) counts actual
    /// `read_dir` calls the prescan makes; it must not grow across the second
    /// full sweep since both folders are already known.
    #[test]
    fn a_later_full_sweep_does_not_reread_a_folder_the_prescan_already_knows() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true && s["state"] == "idle");
        let after_first = st.prescan_reads.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(after_first, 1, "the prescan must read_dir INBOX exactly once on the first full pass");

        let mut rx = st.bus.subscribe();
        crate::search_index::sweep_soon(&st);
        let idle = recv_progress(&mut rx, |p| p["state"] == "idle", std::time::Duration::from_secs(20));
        assert!(idle.is_some(), "the second full sweep never finished");
        assert_eq!(
            st.prescan_reads.load(std::sync::atomic::Ordering::SeqCst),
            after_first,
            "a folder the prescan already knows must not be read_dir'd again on a later full sweep"
        );
    }

    /// Task 1.11 review I1: the prescan checks `keep_going` before each
    /// folder, so an interrupt (destroy, configure, a vault move) stops it
    /// partway through instead of waiting out the whole walk. Drives
    /// `prescan_folder_counts` directly (no worker) so the interrupt can be
    /// deterministic: `keep_going` returns true once, then false.
    #[test]
    fn an_interrupt_during_prescan_stops_it() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1);
        seed(tmp.path(), "acct", "Archive", 1);
        seed(tmp.path(), "acct", "Sent", 1);
        let st = state(tmp.path());
        let conn = mailvault_core::search_index::db::open(tmp.path()).unwrap();
        *st.db.lock().unwrap() = Some(conn);

        let dirs = vec![
            ("acct".to_string(), "INBOX".to_string()),
            ("acct".to_string(), "Archive".to_string()),
            ("acct".to_string(), "Sent".to_string()),
        ];
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let keep_going = || calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 1; // true once, then false
        super::prescan_folder_counts(&st, &tmp.path().join("Maildir"), &dirs, &keep_going).unwrap();

        assert_eq!(
            st.prescan_reads.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "an interrupt after the first folder must stop the walk before the rest are read"
        );
    }

    /// Review I1 (task-1.6-review.md): while the vault is unreachable, `st.vault_root`
    /// is the app-data FALLBACK root (what `resolve_mail_dir` hands back when
    /// `mail_dir_ok` is false), never the real, unreachable vault. `destroy_index`
    /// must never unlink anything there and report success — a "Delete" the user
    /// asked for that quietly deletes nothing, while the real index.db (wherever
    /// it actually is) survives untouched, is worse than a `destroyFailed` error.
    #[test]
    fn destroy_on_an_unreachable_vault_never_touches_the_fallback_root_and_fails() {
        let tmp = tempfile::tempdir().unwrap();
        // Stands in for whatever already lives under the fallback root's
        // search_index dir — must survive a destroy attempt untouched.
        let dir = tmp.path().join(mailvault_core::search_index::db::DB_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        let planted = dir.join(mailvault_core::search_index::db::DB_FILE);
        std::fs::write(&planted, b"must survive: this is not the real vault's index").unwrap();

        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), false, crate::events::EventBus::new(8));
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        std::thread::sleep(std::time::Duration::from_millis(300));

        let reply = crate::search_index::destroy(&st, std::time::Duration::from_secs(20));
        assert_eq!(reply, serde_json::json!({"ok": false, "error": "searchIndex.destroyFailed"}));
        assert!(planted.exists(), "the fallback root's file must never be touched, let alone deleted, while the vault is unreachable");
        assert_eq!(*st.enabled.lock().unwrap(), Some(false), "a failed (non-busy) destroy still leaves the index off, matching every other destroyFailed path");
    }

    #[test]
    fn destroy_deletes_every_index_file_and_reports_off() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 5);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true);
        let reply = crate::search_index::destroy(&st, std::time::Duration::from_secs(20));
        assert_eq!(reply, serde_json::json!({"ok": true}));
        let dir = tmp.path().join(mailvault_core::search_index::db::DB_DIR);
        for suffix in ["", "-wal", "-shm", "-journal"] {
            assert!(!dir.join(format!("index.db{suffix}")).exists(), "index.db{suffix} survived");
        }
        assert_eq!(crate::search_index::status_json(&st)["state"], "off");
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!index_file(tmp.path()).exists(), "nothing reopened it after destroy");
    }

    #[test]
    fn building_again_after_destroy_starts_a_fresh_first_pass() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 4);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true);
        assert_eq!(crate::search_index::destroy(&st, std::time::Duration::from_secs(20))["ok"], true);
        crate::search_index::configure(&st, cfg());
        // The first pass is recorded before the pass that wrote it ends, so
        // "indexing" can still show for a moment; idle is waited for, not read once.
        wait_for(&st, "rebuilt", |s| s["firstPassDone"] == true && s["indexed"] == 4 && s["state"] == "idle");
    }

    #[test]
    fn destroy_during_a_vault_switch_is_busy_and_keeps_the_files() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true);
        crate::search_index::close(&st);
        assert_eq!(crate::search_index::destroy(&st, std::time::Duration::from_secs(5)), serde_json::json!({"ok": false, "error": "searchIndex.busy"}));
        assert!(index_file(tmp.path()).exists());
        crate::search_index::reopen(&st);
        wait_for(&st, "reopened", |s| s["available"] == true);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_will_not_delete_fails_destroy_and_reports_the_cause_while_remaining_off() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true);
        let dir = tmp.path().join(mailvault_core::search_index::db::DB_DIR);
        // A directory without write permission refuses unlink of its entries.
        // Set only after the worker opened the DB; the worker drops the connection before deleting.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let reply = crate::search_index::destroy(&st, std::time::Duration::from_secs(20));
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(reply, serde_json::json!({"ok": false, "error": "searchIndex.destroyFailed"}));
        assert_eq!(*st.phase.lock().unwrap(), "error");
        let detail = st.error_detail.lock().unwrap().clone().unwrap();
        assert!(detail.contains("could not remove") && detail.contains("search_index"), "the status must retain the filesystem failure cause: {detail}");
        assert_eq!(*st.enabled.lock().unwrap(), Some(false), "a failed explicit destroy still leaves indexing off");
        let status = crate::search_index::status_json(&st);
        assert_eq!(status["state"], "off", "disabled status remains off even while retaining the destroy error internally");
        assert_eq!(status["errorKey"], serde_json::Value::Null);
        assert!(index_file(tmp.path()).exists(), "failed removal leaves the index file in place");
    }

    /// Spec §5.7.1. A daemon killed after its first 500-file commit: the next daemon
    /// on the same root parses only the rest, and first_pass_done appears only then.
    #[test]
    fn resume_after_an_interrupted_first_pass_parses_only_the_rest() {
        use mailvault_core::search_index::{db, lock, reconcile::{self, IndexConfig}};
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 1200);
        let config = IndexConfig { bodies: true, attachments: false, image_text: false };
        let maildir = tmp.path().join("Maildir");
        {
            let st = state(tmp.path());
            *st.enabled.lock().unwrap() = Some(true);
            *st.config.lock().unwrap() = Some(config);
            crate::search_index::open_into(&st);
            let batches = std::cell::Cell::new(0);
            let stats = reconcile::reconcile_mailbox(&st.db, &maildir, "acct", "INBOX", config, &crate::search_index::index_doc_from_light, &|| batches.get() < 1, &mut |_| batches.set(batches.get() + 1)).unwrap();
            assert!(stats.interrupted);
            assert_eq!(stats.parsed, reconcile::BATCH);
            let guard = lock(&st.db);
            let conn = guard.as_ref().unwrap();
            assert!(!db::first_pass_done(conn));
            assert_eq!(db::counts(conn).indexed, 500);
        } // dropped without a clean pass, as a SIGKILL after the commit would leave it
        let st = state(tmp.path());
        *st.enabled.lock().unwrap() = Some(true);
        *st.config.lock().unwrap() = Some(config);
        crate::search_index::open_into(&st);
        let out = crate::search_index::sweep(&st, &maildir, config, None, st.operation_generation.load(std::sync::atomic::Ordering::SeqCst));
        assert!(out.completed);
        assert_eq!(out.parsed, 700, "only the files the first daemon never committed");
        let guard = lock(&st.db);
        let conn = guard.as_ref().unwrap();
        assert!(db::first_pass_done(conn));
        assert_eq!(db::counts(conn).indexed, 1200);
    }

    fn manual_channel(st: &std::sync::Arc<crate::search_index::SearchIndexState>) -> std::sync::mpsc::Receiver<mailvault_core::search_index::plan::Signal> {
        let (tx, rx) = std::sync::mpsc::channel();
        *st.signals.lock().unwrap() = Some(tx);
        rx
    }

    fn spawn_destroy(st: &std::sync::Arc<crate::search_index::SearchIndexState>) -> std::thread::JoinHandle<serde_json::Value> {
        let st = std::sync::Arc::clone(st);
        std::thread::spawn(move || crate::search_index::destroy(&st, std::time::Duration::from_secs(10)))
    }

    fn wait_reply_slot(st: &crate::search_index::SearchIndexState) {
        while st.destroy_reply.lock().unwrap().is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        std::thread::sleep(std::time::Duration::from_millis(100)); // its Destroy signal is sent right after the slot
    }

    fn spawn_worker(st: &std::sync::Arc<crate::search_index::SearchIndexState>, rx: std::sync::mpsc::Receiver<mailvault_core::search_index::plan::Signal>) {
        let st = std::sync::Arc::clone(st);
        std::thread::spawn(move || crate::search_index::worker(&st, rx));
    }

    #[test]
    fn two_concurrent_destroys_both_get_ok() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        let rx = manual_channel(&st);
        let a = spawn_destroy(&st);
        wait_reply_slot(&st);
        let b = spawn_destroy(&st);
        std::thread::sleep(std::time::Duration::from_millis(300));
        spawn_worker(&st, rx);
        let (ra, rb) = (a.join().unwrap(), b.join().unwrap());
        assert_eq!((ra, rb), (serde_json::json!({"ok": true}), serde_json::json!({"ok": true})), "both callers of a destroy that succeeded");
    }

    #[test]
    fn configure_on_while_a_destroy_is_queued_builds_again() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 3);
        let st = state(tmp.path());
        let rx = manual_channel(&st);
        let d = spawn_destroy(&st);
        wait_reply_slot(&st);
        crate::search_index::configure(&st, cfg()); // user turns it back on before the worker got to the destroy
        spawn_worker(&st, rx);
        assert_eq!(d.join().unwrap()["ok"], true);
        wait_for(&st, "built again after the queued destroy", |s| s["available"] == true && s["firstPassDone"] == true);
    }

    #[test]
    fn redundant_off_configure_does_not_cancel_a_queued_destroy() {
        use mailvault_core::search_index::db;
        let tmp = tempfile::tempdir().unwrap();
        drop(db::open(tmp.path()).unwrap());
        let st = state(tmp.path());
        *st.enabled.lock().unwrap() = Some(true);
        let rx = manual_channel(&st);
        let destroy = spawn_destroy(&st);
        wait_reply_slot(&st);
        let destroy_generation = st.destroy_generation.load(std::sync::atomic::Ordering::SeqCst);

        crate::search_index::configure(&st, crate::search_index::ConfigArgs { enabled: false, bodies: false, attachments: false, image_text: false });
        assert_eq!(
            st.operation_generation.load(std::sync::atomic::Ordering::SeqCst),
            destroy_generation,
            "a repeated off configuration must not supersede the already queued destroy",
        );
        spawn_worker(&st, rx);

        assert_eq!(destroy.join().unwrap(), serde_json::json!({"ok": true}));
        assert!(!index_file(tmp.path()).exists(), "the queued destroy must remove the index files");
        assert_eq!(*st.enabled.lock().unwrap(), Some(false));
    }

    #[test]
    fn a_switch_that_begins_after_destroy_was_accepted_keeps_enabled() {
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        crate::search_index::configure(&st, cfg()); // no channel yet: only sets config + enabled
        let rx = manual_channel(&st);
        let d = spawn_destroy(&st);
        wait_reply_slot(&st);
        crate::search_index::close(&st); // 1.7 vault move starts after destroy passed its switch check
        spawn_worker(&st, rx);
        assert_eq!(d.join().unwrap(), serde_json::json!({"ok": false, "error": "searchIndex.busy"}));
        assert_eq!(*st.enabled.lock().unwrap(), Some(true), "a busy destroy must not leave the index switched off");
    }

    /// Review Minor 5: every other "off" assertion is satisfied by `status_json`'s
    /// own `enabled` short-circuit before the worker does anything; this test
    /// drives the worker far enough to exercise `run_pass`'s off-branch itself
    /// (the code that releases a connection a live index left open).
    #[test]
    fn switching_off_releases_the_open_connection_but_keeps_the_file() {
        use mailvault_core::search_index::lock;
        let tmp = tempfile::tempdir().unwrap();
        seed(tmp.path(), "acct", "INBOX", 2);
        let st = state(tmp.path());
        crate::search_index::start(std::sync::Arc::clone(&st));
        crate::search_index::configure(&st, cfg());
        wait_for(&st, "first pass", |s| s["firstPassDone"] == true);
        let mut off = cfg();
        off.enabled = false;
        crate::search_index::configure(&st, off);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while lock(&st.db).is_some() {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for the connection to release");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(index_file(tmp.path()).exists(), "off keeps the file; only destroy deletes it");
    }

    /// Flag twins look up a whole selection's Message-IDs. The lookups take
    /// the index lock a chunk at a time, so a foreground read waits at most
    /// one chunk, and every uid past a chunk boundary is still answered.
    #[test]
    fn message_id_lookups_answer_a_thousand_uids_a_chunk_per_lock_hold() {
        use crate::search_index::{known_message_ids, message_id_twins, LOOKUP_UNIT};
        use std::sync::atomic::Ordering::SeqCst;
        let tmp = tempfile::tempdir().unwrap();
        let st = crate::search_index::SearchIndexState::new(tmp.path().to_path_buf(), tmp.path().to_path_buf(), true, crate::events::EventBus::new(16));
        let conn = mailvault_core::search_index::db::open(tmp.path()).unwrap();
        for uid in 1..=1000u32 {
            for dir in ["INBOX", "_Google_Mail__All_Mail"] {
                conn.execute(
                    "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc) VALUES ('acc',?1,?2,?3,0,0,?4,0)",
                    rusqlite::params![dir, uid, format!("{uid}{INFO_PREFIX}A.eml"), format!("<m{uid}@x>")],
                )
                .unwrap();
            }
        }
        *mailvault_core::search_index::lock(&st.db) = Some(conn);
        let uids: Vec<u32> = (1..=1000).collect();
        let chunks = 1000usize.div_ceil(LOOKUP_UNIT);
        assert!(chunks > 1, "the test crosses a chunk boundary");

        st.lookup_holds.store(0, SeqCst);
        let ids = known_message_ids(&st, "acc", "INBOX", &uids).unwrap();
        assert_eq!(ids.len(), 1000);
        assert_eq!(ids[&1000], Some("<m1000@x>".to_owned()));
        assert_eq!(st.lookup_holds.load(SeqCst), chunks, "one lock hold per chunk");

        st.lookup_holds.store(0, SeqCst);
        let wanted: Vec<String> = (1..=1000).map(|uid| format!("<m{uid}@x>")).collect();
        let twins = message_id_twins(&st, "acc", "INBOX", &wanted).unwrap();
        assert_eq!(twins.len(), 1000);
        assert!(twins.iter().all(|(dir, _, _)| dir == "_Google_Mail__All_Mail"));
        assert_eq!(st.lookup_holds.load(SeqCst), chunks, "one lock hold per chunk");
    }
}
