//! `mobile.message.body {accountId, folder, uid}`: a message's text, fetched part by part.
//!
//! The BODYSTRUCTURE names the parts; only the first `text/html` and the first `text/plain` that
//! are not attachments are downloaded (`BODY.PEEK[section]`, so opening never sets `\Seen` and an
//! attachment's bytes never cross the network). Tracking pixels are found with core's `body_scan`
//! and stripped only under core's `tracker_policy` (Premium, owner decision 3: `premium::active`;
//! a free user's are kept and counted). The policy is applied when a body is answered, not
//! when it is cached, so the cache holds the html as it came and a change of plan shows on the
//! next open. Remote images are counted, not loaded, and the html keeps their URLs (the viewer's
//! CSP blocks every one, tracking pixels included, until the user asks). The result is cached in `bodies`, with the
//! attachment list in `attachments`, and the list row's `snippet` is filled from the text.
//!
//! A body of a message inside the account's offline window (its list row is there with no
//! `out_of_window_ms`) is pinned: it stays as long as the row does (sync removes the row, and the
//! body with it, when the message leaves the window the account keeps). The other bodies (a
//! message a server search found outside the window, opened) form an LRU of at most
//! [`CACHE_CAP`] bytes: each insert stamps the row as newest and then deletes the oldest unpinned
//! rows, at most 200 per write transaction, until their total fits. A download (`prefetch`) stores
//! only pinned bodies and never evicts. A cache hit is answered from the reader pool and bumps its
//! row only when the writer is free, so opening a message never waits on a sync write.

use crate::db::{Engine, EngineError, Shared};
use crate::rpc::{parse, RpcError};
use crate::backend::{self, FolderRow, RawBody};
use crate::sync::Fail;
use mailvault_core::body_scan::{tracker_policy, TrackerPolicy};
use mailvault_core::imap::PartInfo;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

/// Most bytes of unpinned cached bodies (html + text + parts_json of every `bodies` row whose
/// message is outside the offline window).
pub(crate) const CACHE_CAP: u64 = 50 * 1024 * 1024;
/// A body row that is not pinned (its message has no list row inside the window), as SQL over `bodies b`.
const UNPINNED: &str = "NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id = b.account_id AND m.folder = b.folder AND m.uid = b.uid AND m.out_of_window_ms IS NULL)";
/// Most rows one write transaction touches.
const BATCH: usize = 200;
const SNIPPET_CHARS: usize = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BodyParams {
    account_id: String,
    folder: String,
    uid: u32,
}

/// One part as `parts_json` keeps it (core's `PartInfo`, serializable).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Part {
    section: String,
    mime: String,
    filename: Option<String>,
    size: u32,
    encoding: String,
    charset: Option<String>,
    content_id: Option<String>,
    disposition: Option<String>,
}

impl From<PartInfo> for Part {
    fn from(p: PartInfo) -> Part {
        Part {
            section: p.section,
            mime: p.mime,
            filename: p.filename,
            size: p.size,
            encoding: p.encoding,
            charset: p.charset,
            content_id: p.content_id,
            disposition: p.disposition,
        }
    }
}

/// A tracking pixel as the reply names it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct TrackerRef {
    vendor: String,
    domain: String,
}

/// What `parts_json` holds: every part, and what the scan of the html found. A row written before
/// the tracker rule (its html stripped, no `remoteWithoutTrackers`) or before the tracker list
/// no longer reads, so it is fetched again and replaced.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    parts: Vec<Part>,
    /// Everything remote the html as it came would load, tracking pixels included.
    remote_images: u32,
    /// The same, with the tracking pixels stripped.
    remote_without_trackers: u32,
    trackers: u32,
    /// The pixels the scan found, named (vendor and host, never the URL: it can carry the
    /// recipient's address). A required field.
    tracker_list: Vec<TrackerRef>,
    /// OpenPGP (`pgp.rs`): `decrypted` (the html and text are the plaintext) or `locked` (no key
    /// opened it: a cache hit asks again). Absent for a message that is not encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pgp: Option<String>,
    /// S/MIME (`smime.rs`): `{encrypted, signature}`. Absent for a message that is neither.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    smime: Option<Value>,
    /// The subject an encrypted message held inside, when another one stood outside.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subject: Option<String>,
}

/// A body as the reply carries it.
struct Body {
    html: Option<String>,
    text: Option<String>,
    stored: Stored,
    /// The attachments could not be listed this time: shown, never cached.
    attachments_unknown: bool,
    /// Only the start of the text came: shown with a note, never cached.
    truncated: bool,
    /// S/MIME mail that could not be read whole this time: shown, never cached.
    retry: bool,
}

/// Whether the phone's user has Premium now (`premium::active`, the server's cached answer, read
/// from memory). Asked on every answer, so a lapse is back to free behaviour on the next open.
fn premium(shared: &Shared) -> bool {
    crate::premium::active(shared)
}

/// Pixels are stripped with Premium while Block tracking pixels is on (a failed read: on).
fn strips(shared: &Shared) -> bool {
    premium(shared) && shared.read(|c| crate::settings::tracker_blocking_on(c)).unwrap_or(true)
}

/// The marker that replaces a beacon carries no catalog key or English text: empty templates; the
/// viewer labels `[data-mv-tracker-blocked]` in the UI language.
fn blank_texts() -> mailvault_core::body_scan::Texts {
    let blank: serde_json::Map<String, Value> =
        mailvault_core::body_scan::TEXT_KEYS.iter().map(|k| (k.to_string(), Value::String(String::new()))).collect();
    mailvault_core::body_scan::Texts::from_value(Some(&Value::Object(blank)))
}

impl Body {
    /// The answer under `policy`: the html as it came (pixels kept), or with its pixels replaced by
    /// markers. `remoteImages` is what the shown html would load once the user allows it.
    /// `trackersStripped` says which.
    fn reply(&self, policy: TrackerPolicy) -> Value {
        let strip = policy.strips() && self.stored.trackers > 0;
        let (html, remote_images) = match (&self.html, strip) {
            (Some(h), true) => {
                let cleaned = mailvault_core::body_scan::scan_trackers(h, &blank_texts()).cleaned.unwrap_or_else(|| h.clone());
                (Some(cleaned), self.stored.remote_without_trackers)
            }
            _ => (self.html.clone(), self.stored.remote_images),
        };
        let attachments: Vec<Value> = attachments_of(&self.stored.parts)
            .iter()
            .map(|p| {
                // A Graph cloud link: listed, never downloaded (no bytes, no size).
                if p.encoding == crate::backend::graph::LINK {
                    json!({ "section": p.section, "filename": p.filename, "mime": p.mime, "size": null, "contentId": p.content_id, "kind": "link" })
                } else {
                    json!({ "section": p.section, "filename": p.filename, "mime": p.mime, "size": p.size, "contentId": p.content_id, "kind": "file" })
                }
            })
            .collect();
        let mut reply = json!({
            "html": html, "text": self.text, "attachments": attachments,
            "remoteImages": remote_images, "trackers": self.stored.trackers, "trackerList": self.stored.tracker_list, "trackersStripped": policy.strips(), "gone": false,
            "attachmentsUnknown": self.attachments_unknown, "truncated": self.truncated, "pgp": self.stored.pgp, "smime": self.stored.smime,
        });
        if let Some(subject) = &self.stored.subject {
            reply["subject"] = json!(subject);
        }
        reply
    }
}

fn gone() -> Value {
    json!({ "html": null, "text": null, "attachments": [], "remoteImages": 0, "trackers": 0, "gone": true })
}

fn is_attachment(p: &Part) -> bool {
    p.disposition.as_deref() == Some("attachment")
}

/// The parts read as the body: the first `text/html` and the first `text/plain` that are not
/// attachments, as `(html, text)`.
fn body_parts(parts: &[Part]) -> (Option<&Part>, Option<&Part>) {
    let first = |mime: &str| parts.iter().find(|p| p.mime == mime && !is_attachment(p));
    (first("text/html"), first("text/plain"))
}

/// [`body_parts`] over core's parts, for a backend that reads the body itself.
pub(crate) fn body_part_infos(parts: &[PartInfo]) -> (Option<&PartInfo>, Option<&PartInfo>) {
    let own: Vec<Part> = parts.iter().cloned().map(Part::from).collect();
    let (html, text) = body_parts(&own);
    let find = |p: Option<&Part>| p.and_then(|p| parts.iter().find(|q| q.section == p.section));
    (find(html), find(text))
}

/// Everything that is not the body: attachments, inline images (by `contentId`), a forwarded
/// message. A further text alternative with no name and no attachment disposition is neither,
/// and is left out, as the desktop reader leaves it out.
fn attachments_of(parts: &[Part]) -> Vec<&Part> {
    let (html, text) = body_parts(parts);
    let chosen = |p: &Part| [html, text].iter().flatten().any(|c| c.section == p.section);
    parts
        .iter()
        .filter(|p| !chosen(p))
        .filter(|p| is_attachment(p) || p.filename.is_some() || !matches!(p.mime.as_str(), "text/plain" | "text/html"))
        .collect()
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// An access stamp later than every other row's, so rows touched within one millisecond still
/// order (the table is WITHOUT ROWID: there is no hidden tie-breaker).
const STAMP: &str = "max(?4, COALESCE((SELECT max(last_access_ms) FROM bodies), 0) + 1)";
const KEY: &str = "account_id = ?1 AND folder = ?2 AND uid = ?3";

pub(crate) fn cap(shared: &Shared) -> u64 {
    #[cfg(test)]
    {
        shared.body_cap.load(std::sync::atomic::Ordering::SeqCst)
    }
    #[cfg(not(test))]
    {
        let _ = shared;
        CACHE_CAP
    }
}

/// `mobile.message.body {accountId, folder, uid}` -> `{html, text, attachments: [{section,
/// filename, mime, size, contentId, kind}], remoteImages, trackers, trackerList: [{vendor, domain}], trackersStripped, gone, attachmentsUnknown,
/// truncated}`. `truncated`: the server sent only the start of the text (shown, not cached).
/// `kind` is `file`, or `link` for a Graph cloud link (`size` null; it cannot be fetched).
/// `attachmentsUnknown`: the server could not list the attachments this time, so the list is
/// empty for that reason and the body was not cached (the next open asks again). A network failure is an
/// `INTERNAL` error whose message is the accounts error code (`TIMEOUT`, `HOST_UNREACHABLE`, ...);
/// the detail goes to the log only.
///
/// Link safety (`linkSafetyEnabled`, on unless turned off): `{..., alerts: [{level, textContent,
/// textDomain, actualUrl, actualDomain, reason}], maxAlertLevel: "red"|"yellow"|null}`, core's
/// `scan_links` over the html the viewer frames (after the tracker rule, as core's `scan_body`
/// orders it). `texts` (optional) are the UI language's `linkSafety.reason.*` templates, which the
/// reasons are written from. Only when a link is flagged is `html` the scan's rewrite (each flagged
/// link marked `data-link-alert`); otherwise it stays the html as it came. The cache never holds the
/// rewrite, and compose's quote (`body_for`) never sees it. Off, `alerts` is empty.
pub(crate) fn message_body(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let texts = params.get("texts").filter(|v| v.is_object()).cloned();
    let key = params.clone();
    let mut reply = body_for(engine.shared(), params)?;
    let on = engine.shared().read(|c| crate::settings::link_safety_on(c)).unwrap_or(true);
    scan_reply_links(&mut reply, on, texts.as_ref());
    add_sender_alerts(engine.shared(), &mut reply, on, &key);
    add_header_extras(engine.shared(), &mut reply, &key);
    Ok(reply)
}

/// `mobile.message.raw {accountId, folder, uid}` -> `{b64}`: the whole message as the server holds
/// it (RFC 822, base64), for Read source; desktop's `maildir_read_raw_source`. Null when the server
/// no longer has the uid. An archived message's is the kept file (`archive.rs`); any other is asked of
/// the server each time: the phone keeps the parts, not the file.
pub(crate) fn message_raw(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    use base64::Engine as _;
    let p: BodyParams = parse(params)?;
    let shared = engine.shared();
    let validity: Option<Option<i64>> = shared
        .read(|c| c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (&p.account_id, &p.folder), |r| r.get(0)).optional())
        .map_err(internal)?;
    let Some(validity) = validity else {
        return Err(RpcError::Invalid("unknown folder".into()));
    };
    let raw = match crate::archive::read(shared, &p.account_id, &p.folder, p.uid) {
        Err(f) => Err(f),
        Ok(Some(raw)) => Ok(Some(raw)),
        Ok(None) if p.uid >= crate::archive::BASE => Ok(None),
        Ok(None) => backend::open(shared, &p.account_id).and_then(|mut b| b.raw(&FolderRow::new(&p.folder, validity), p.uid)),
    };
    match raw {
        Ok(raw) => Ok(json!({ "b64": raw.map(|r| base64::engine::general_purpose::STANDARD.encode(r)) })),
        Err(Fail::Gone) => Err(RpcError::Invalid("unknown account".into())),
        Err(Fail::Closing) => Err(RpcError::Internal("the engine is closing".into())),
        Err(Fail::Code(code, why)) => {
            shared.log(&format!("[raw] {} {} {}: {} {}", p.account_id, p.folder, p.uid, code.as_str(), why));
            Err(RpcError::Internal(code.as_str().into()))
        }
    }
}

/// `senderAlert` and `replyToMismatch` (`alerts.rs`) from the stored headers, while link safety is
/// on (desktop shows them only then); null otherwise, or when the row cannot be read.
fn add_sender_alerts(shared: &Shared, reply: &mut Value, on: bool, params: &Value) {
    let (mut sender, mut reply_to) = (Value::Null, Value::Null);
    if on && reply.get("gone") != Some(&Value::Bool(true)) {
        let key = (params["accountId"].as_str().unwrap_or(""), params["folder"].as_str().unwrap_or(""), params["uid"].as_i64().unwrap_or(-1));
        let row = shared.read(|c| {
            c.query_row("SELECT from_name, from_address, thread_json FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", key, |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })
            .optional()
        });
        if let Ok(Some((name, address, thread))) = row {
            let thread = serde_json::from_str::<Value>(&thread).unwrap_or(Value::Null);
            (sender, reply_to) = crate::alerts::header_alerts(&name, &address, &thread);
        }
    }
    reply["senderAlert"] = sender;
    reply["replyToMismatch"] = reply_to;
}

/// `cc` (`[{name, address}]`) and `listId` (the List-Id, or null) from the stored headers, for the
/// sender details sheet (SenderDetails.jsx); `code`, a one-time code the mail carries (core's
/// `find_verification_code`, desktop's code bubble), or null.
fn add_header_extras(shared: &Shared, reply: &mut Value, params: &Value) {
    let key = (params["accountId"].as_str().unwrap_or(""), params["folder"].as_str().unwrap_or(""), params["uid"].as_i64().unwrap_or(-1));
    let row = shared
        .read(|c| {
            c.query_row("SELECT thread_json, subject FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", key, |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()
        })
        .ok()
        .flatten();
    let (thread, subject) = match row {
        Some((t, s)) => (serde_json::from_str::<Value>(&t).unwrap_or(Value::Null), s),
        None => (Value::Null, String::new()),
    };
    reply["cc"] = thread.get("cc").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([]));
    reply["listId"] = thread.get("listId").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null);
    reply["authenticationResults"] = thread.get("authResults").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null);
    let text = match reply.get("text").and_then(Value::as_str).filter(|t| !t.trim().is_empty()) {
        Some(t) => t.to_string(),
        None => reply.get("html").and_then(Value::as_str).map(mailvault_core::search_index::text::html_to_text).unwrap_or_default(),
    };
    let code = if reply.get("gone") == Some(&Value::Bool(true)) { None } else { mailvault_core::verification_code::find_verification_code(&subject, &text) };
    reply["code"] = code.map_or(Value::Null, Value::String);
}

/// Adds the link scan to a body reply (see [`message_body`]).
fn scan_reply_links(reply: &mut Value, on: bool, texts: Option<&Value>) {
    // A gone message has no body to scan: its reply stays as it was.
    if reply.get("gone") == Some(&Value::Bool(true)) {
        return;
    }
    let scan = match reply.get("html").and_then(Value::as_str) {
        Some(html) if on => Some(mailvault_core::body_scan::scan_links(html, &mailvault_core::body_scan::Texts::from_value(texts))),
        _ => None,
    };
    let (alerts, level) = match scan {
        Some(scan) => {
            if !scan.alerts.is_empty() {
                reply["html"] = json!(scan.html);
            }
            (json!(scan.alerts), json!(scan.max_level))
        }
        None => (json!([]), Value::Null),
    };
    reply["alerts"] = alerts;
    reply["maxAlertLevel"] = level;
}

/// [`message_body`] on the shared state, for a caller on another thread (compose's bounded wait).
pub(crate) fn body_for(shared: &Shared, params: Value) -> Result<Value, RpcError> {
    let p: BodyParams = parse(params)?;
    if let Some(hit) = cached(shared, &p).map_err(internal)? {
        // Skipped when a sync write holds the writer: a stale stamp only makes the row an
        // earlier eviction candidate.
        let _ = shared.try_write(|c| {
            c.execute(&format!("UPDATE bodies SET last_access_ms = {STAMP} WHERE {KEY}"), key(&p))?;
            // Opened now (a downloaded body is counted on its first open; skipped with the stamp,
            // it is counted on the next).
            let vendors = hit.stored.tracker_list.iter().map(|t| t.vendor.as_str());
            crate::tracking::record(c, &p.account_id, &p.folder, p.uid as i64, vendors, hit.stored.trackers)?;
            refresh_out_of_window(c, &p)
        });
        return Ok(hit.reply(tracker_policy(strips(shared))));
    }
    let validity: Option<Option<i64>> = shared
        .read(|c| {
            c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (&p.account_id, &p.folder), |r| r.get(0))
                .optional()
        })
        .map_err(internal)?;
    let Some(validity) = validity else {
        return Err(RpcError::Invalid("unknown folder".into()));
    };
    let (body, snippet) = match fetch(shared, &p, validity) {
        Ok(Some(b)) => b,
        Ok(None) => {
            crate::archive::lost(shared, &p.account_id, &p.folder, p.uid);
            return Ok(gone());
        }
        Err(Fail::Gone) => return Err(RpcError::Invalid("unknown account".into())),
        Err(Fail::Closing) => return Err(RpcError::Internal("the engine is closing".into())),
        Err(Fail::Code(code, why)) => {
            shared.log(&format!("[body] {} {} {}: {} {}", p.account_id, p.folder, p.uid, code.as_str(), why));
            return Err(RpcError::Internal(code.as_str().into()));
        }
    };
    // A body whose attachments could not be listed is shown but not cached: cached, it would
    // read as a message with none (its sections refused, a forward without them) until evicted.
    // Nor is a body the server cut short: cached, it would read as the whole message; its
    // attachments are listed all the same, so a tap or a forward can find them.
    if !body.attachments_unknown && !body.retry {
        if body.truncated {
            store_attachments(shared, &p, &body).map_err(internal)?;
        } else {
            store(shared, &p, &body, &snippet, true).map_err(internal)?;
            // One budget with the kept export assets (`remote_asset.rs`).
            let budget = cap(shared).saturating_sub(crate::remote_asset::bytes(&shared.cache_dir));
            evict(shared, budget, &p).map_err(internal)?;
        }
    }
    // Opened: a row outside the sync window that a server search stored is kept 30 days from now.
    let _ = shared.write(|c| refresh_out_of_window(c, &p));
    Ok(body.reply(tracker_policy(strips(shared))))
}

/// Moves the `out_of_window_ms` mark of the opened message to now (a row inside the window has none).
fn refresh_out_of_window(c: &Connection, p: &BodyParams) -> rusqlite::Result<usize> {
    c.execute(
        "UPDATE messages SET out_of_window_ms = ?4
         WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND out_of_window_ms IS NOT NULL",
        (&p.account_id, &p.folder, p.uid as i64, now_ms()),
    )
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn key(p: &BodyParams) -> (&str, &str, i64, i64) {
    (&p.account_id, &p.folder, p.uid as i64, now_ms())
}

fn cached(shared: &Shared, p: &BodyParams) -> Result<Option<Body>, EngineError> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = shared.read(|c| {
        c.query_row(&format!("SELECT html, text, parts_json FROM bodies WHERE {KEY}"), (&p.account_id, &p.folder, p.uid as i64), |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
    })?;
    // A row whose parts no longer read is refetched (and replaced) rather than trusted. So is an
    // encrypted body cached before the phone decrypted (no `pgp` mark). A `locked` row answers
    // (offline too) without a fetch, whatever keys are in: no key the phone held opened it, and
    // importing one (`pgp::import_key`) drops every `locked` row so the next open decrypts.
    Ok(row.and_then(|(html, text, parts)| {
        let stored: Stored = serde_json::from_str(parts.as_deref()?).ok()?;
        let encrypted = match stored.pgp.as_deref() {
            Some(_) => false,
            None => crate::pgp::looks_encrypted(stored.parts.iter().map(|p| p.mime.as_str()), text.as_deref())
                || (stored.smime.is_none() && crate::smime::looks_protected(stored.parts.iter().map(|p| p.mime.as_str()))),
        };
        if encrypted {
            return None;
        }
        Some(Body { html, text, stored, attachments_unknown: false, truncated: false, retry: false })
    }))
}

/// Signs in, lists the parts and fetches the body parts. `Ok(None)` when the uid is gone, or now
/// names a different message (the folder's UIDVALIDITY moved; the next sync wipes the folder).
fn fetch(shared: &Shared, p: &BodyParams, stored_validity: Option<i64>) -> Result<Option<(Body, String)>, Fail> {
    let mut backend = crate::archive::open_for(shared, &p.account_id, &p.folder, p.uid)?;
    let folder = FolderRow::new(&p.folder, stored_validity);
    let out = backend.body(&folder, p.uid).map(|raw| {
        raw.map(|mut raw| {
            let pgp = crate::pgp::open_body(shared, backend.as_mut(), &folder, p.uid, &mut raw);
            let smime = if pgp.is_none() { crate::smime::open_body(shared, backend.as_mut(), &folder, p.uid, &mut raw) } else { Default::default() };
            (raw, pgp, smime)
        })
    });
    // Signs out.
    drop(backend);
    Ok(out?.map(|(RawBody { parts, html, text, attachments_unknown, truncated, subject }, pgp, smime)| {
        let (mut body, snippet) = scanned(html, text, parts.into_iter().map(Part::from).collect());
        body.attachments_unknown = attachments_unknown;
        body.truncated = truncated;
        (body.stored.pgp, body.stored.subject) = (pgp.map(String::from), subject);
        (body.stored.smime, body.retry) = (smime.badge, smime.retry);
        (body, snippet)
    }))
}

/// Most candidates one read of [`prefetch`] lists.
const PREFETCH_BATCH: i64 = 50;
/// Most body bytes one download pass stores; the next pass goes on from there. Time is the
/// caller's budget (`stop`).
const PASS_BYTES: u64 = 64 * 1024 * 1024;

/// A download (`sync.rs` `download_pass`): caches the body of every message in `account`'s offline
/// window that has none yet, in every selectable folder, newest first, over the caller's signed-in
/// `backend`, exactly as an open would (`BODY.PEEK`, the same scan). A body whose attachments
/// could not be listed, that the server cut short, or whose uid is gone is not cached and waits
/// before it is asked for again (`body_retry`, doubling from 15 minutes to a day). `stop` is asked
/// before each body; a pass stores at most [`PASS_BYTES`]. Each body is written in its own short
/// transactions, so what was fetched stays when the pass is cut. Returns how many were cached.
///
/// Bodies inside the window are pinned: no cap applies to them and nothing is evicted. A
/// downloaded body is stamped as the oldest row (`store`).
pub(crate) fn prefetch(shared: &Shared, backend: &mut dyn backend::Backend, account: &str, stop: &dyn Fn() -> bool) -> Result<usize, Fail> {
    let (mut cached, mut bytes) = (0usize, 0u64);
    loop {
        let now = now_ms();
        let from = crate::offline::bounds(shared, account, now).fetch_from;
        let rows: Vec<(String, Option<i64>, u32)> = shared.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT m.folder, f.uid_validity, m.uid FROM messages m
                 JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder
                 WHERE m.account_id = ?1 AND m.date_ms >= ?2 AND m.uid < 3221225472 AND f.noselect = 0
                   AND m.out_of_window_ms IS NULL AND m.local_deleted IS NULL
                   AND NOT EXISTS (SELECT 1 FROM bodies b WHERE b.account_id = m.account_id AND b.folder = m.folder AND b.uid = m.uid AND b.last_access_ms >= 0)
                   AND NOT EXISTS (SELECT 1 FROM body_retry r WHERE r.account_id = m.account_id AND r.folder = m.folder AND r.uid = m.uid AND r.next_ms > ?3)
                 ORDER BY m.date_ms DESC, m.uid DESC LIMIT ?4",
            )?;
            let rows = st
                .query_map((account, from, now, PREFETCH_BATCH), |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u32)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;
        if rows.is_empty() {
            return Ok(cached);
        }
        for (folder, validity, uid) in rows {
            // A long WAL is caught up before the next body joins it (`db.rs` `Checkpointer`);
            // asked before `stop`, so a pass that waited behind it still stops at once.
            shared.bulk_gate();
            if stop() || !crate::offline::active(shared) || bytes >= PASS_BYTES {
                return Ok(cached);
            }
            crate::sync::not_closing(shared)?;
            let p = BodyParams { account_id: account.to_string(), folder: folder.clone(), uid };
            let failed = |shared: &Shared| -> Result<(), Fail> {
                crate::sync::write_for(shared, account, |c| crate::offline::body_failed(c, account, &folder, uid, now_ms()))
            };
            let row = FolderRow::new(&folder, validity);
            let got = match backend.body(&row, uid) {
                Ok(got) => got,
                // This message alone (the server refused its parts): the others go on.
                Err(Fail::Code(crate::accounts::Code::Invalid, why)) => {
                    shared.log(&format!("[body] {account} {folder} {uid}: download refused: {why}"));
                    failed(shared)?;
                    continue;
                }
                Err(f) => return Err(f),
            };
            let Some(mut raw) = got else {
                // Gone, or another generation: the next pass sorts the row out.
                failed(shared)?;
                continue;
            };
            // Stored `locked` when no key opens it: an import drops such rows for the next pass.
            let pgp = crate::pgp::open_body(shared, backend, &row, uid, &mut raw);
            let smime = if pgp.is_none() { crate::smime::open_body(shared, backend, &row, uid, &mut raw) } else { Default::default() };
            let RawBody { parts, html, text, attachments_unknown, truncated, subject } = raw;
            let (mut body, snippet) = scanned(html, text, parts.into_iter().map(Part::from).collect());
            body.attachments_unknown = attachments_unknown;
            body.truncated = truncated;
            (body.stored.pgp, body.stored.subject) = (pgp.map(String::from), subject);
            (body.stored.smime, body.retry) = (smime.badge, smime.retry);
            let (attachments_unknown, truncated) = (body.attachments_unknown, body.truncated);
            if attachments_unknown || truncated || body.retry {
                if truncated {
                    store_attachments(shared, &p, &body)?;
                }
                failed(shared)?;
                continue;
            }
            let text_bytes = (body.html.as_ref().map_or(0, String::len) + body.text.as_ref().map_or(0, String::len)) as u64;
            store(shared, &p, &body, &snippet, false)?;
            crate::sync::write_for(shared, account, |c| {
                c.execute("DELETE FROM body_retry WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, &folder, uid as i64))
            })?;
            cached += 1;
            bytes += text_bytes;
        }
    }
}

/// Finds the html's tracking pixels and counts the remote images it would load, with and without
/// them; the html itself is kept as it came (the tracker rule applies when it is answered). The
/// snippet comes with it.
fn scanned(html: Option<String>, text: Option<String>, parts: Vec<Part>) -> (Body, String) {
    let snippet = snippet_of(html.as_deref(), text.as_deref());
    let (mut remote_images, mut remote_without_trackers, mut trackers) = (0, 0, 0);
    let mut tracker_list = Vec::new();
    if let Some(h) = &html {
        let scan = mailvault_core::body_scan::scan_trackers(h, &blank_texts());
        remote_images = scan.remote as u32;
        remote_without_trackers = scan.remote_cleaned as u32;
        trackers = scan.trackers.len() as u32;
        tracker_list = scan.trackers.iter().map(|t| TrackerRef { vendor: t.vendor.clone(), domain: t.domain.clone() }).collect();
    }
    let stored = Stored { parts, remote_images, remote_without_trackers, trackers, tracker_list, pgp: None, smime: None, subject: None };
    (Body { html, text, stored, attachments_unknown: false, truncated: false, retry: false }, snippet)
}

/// Perf-gate screenshots: caches `html` / `text` as the body of a listed message, scanned the way
/// a fetched body is (trackers found, remote images counted), with `attachments` as
/// `(filename, mime, size)` parts. `INSERT OR IGNORE`: a body already there is left alone.
#[cfg(feature = "perf-gate")]
pub(crate) fn seed_body(
    c: &Connection,
    account: &str,
    folder: &str,
    uid: i64,
    html: Option<&str>,
    text: Option<&str>,
    attachments: &[(&str, &str, u32)],
) -> rusqlite::Result<()> {
    let part = |section: usize, mime: &str, filename: Option<&str>, size: usize, disposition: Option<&str>| Part {
        section: section.to_string(),
        mime: mime.to_string(),
        filename: filename.map(str::to_string),
        size: size as u32,
        encoding: "7bit".into(),
        charset: Some("utf-8".into()),
        content_id: None,
        disposition: disposition.map(str::to_string),
    };
    let mut parts = Vec::new();
    if let Some(h) = html {
        parts.push(part(parts.len() + 1, "text/html", None, h.len(), None));
    }
    if let Some(t) = text {
        parts.push(part(parts.len() + 1, "text/plain", None, t.len(), None));
    }
    for (name, mime, size) in attachments {
        parts.push(part(parts.len() + 1, mime, Some(name), *size as usize, Some("attachment")));
    }
    let (body, _) = scanned(html.map(str::to_string), text.map(str::to_string), parts);
    let parts_json = serde_json::to_string(&body.stored).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let bytes = body.html.as_ref().map_or(0, String::len) + body.text.as_ref().map_or(0, String::len) + parts_json.len();
    for a in attachments_of(&body.stored.parts) {
        c.execute(
            "INSERT OR IGNORE INTO attachments (account_id, folder, uid, section, filename, mime, size, content_id, encoding)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            (account, folder, uid, &a.section, a.filename.as_deref().unwrap_or(""), &a.mime, a.size as i64, &a.content_id, &a.encoding),
        )?;
    }
    c.execute(
        "INSERT OR IGNORE INTO bodies (account_id, folder, uid, html, text, parts_json, bytes, last_access_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
        (account, folder, uid, &body.html, &body.text, &parts_json, bytes as i64),
    )?;
    Ok(())
}

/// The `settings` key that records [`drop_stale_graph_bodies`] ran on this database.
pub(crate) const GRAPH_BODIES_CHECKED: &str = "engine.graphBodiesChecked.v1";

/// Once per database that holds any cached Graph body: deletes the cached bodies of Graph accounts
/// written by an earlier build
/// whose parts do not satisfy the current rules (a part's section is not a Graph attachment id,
/// or its encoding is neither `binary` nor [`crate::backend::graph::LINK`]: a body read from a
/// MIME file), with their attachment rows, 20 bodies per transaction. The next
/// open fetches them again. Returns how many went. The [`GRAPH_BODIES_CHECKED`] mark is written
/// only once there was a Graph body to look at, so a database without one is never written to
/// here (the check costs one empty query per open until then).
pub(crate) fn drop_stale_graph_bodies(shared: &Shared) -> Result<usize, EngineError> {
    // Read on the writer, as `Engine::open` reads: a pooled reader that has read keeps a shared
    // lock on the WAL index, which stops the last close from checkpointing.
    let done: Option<Option<String>> =
        shared.write(|c| c.query_row("SELECT value FROM settings WHERE key = ?1", [GRAPH_BODIES_CHECKED], |r| r.get(0)).optional())?;
    if done.is_some() {
        return Ok(0);
    }
    let rows: Vec<(String, String, i64, Option<String>)> = shared.write(|c| {
        let mut st = c.prepare(
            "SELECT b.account_id, b.folder, b.uid, b.parts_json FROM bodies b
             JOIN accounts a ON a.id = b.account_id WHERE a.kind = 'graph'",
        )?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })?;
    if rows.is_empty() {
        return Ok(0);
    }
    let fits = |p: &Part| crate::attachments::valid_section(&p.section, true)
        && !p.section.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && (p.encoding == "binary" || p.encoding == crate::backend::graph::LINK);
    let stale: Vec<(String, String, i64)> = rows
        .into_iter()
        .filter(|(_, _, _, parts)| match parts.as_deref().and_then(|j| serde_json::from_str::<Stored>(j).ok()) {
            Some(stored) => !stored.parts.iter().all(fits),
            None => true,
        })
        .map(|(a, f, u, _)| (a, f, u))
        .collect();
    // Few bodies per transaction: each takes its attachment rows with it.
    for chunk in stale.chunks(20) {
        shared.write(|c| {
            for (account, folder, uid) in chunk {
                c.execute("DELETE FROM attachments WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid))?;
                c.execute("DELETE FROM bodies WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (account, folder, uid))?;
            }
            Ok(())
        })?;
    }
    shared.write(|c| c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?1, '1')", [GRAPH_BODIES_CHECKED]))?;
    Ok(stale.len())
}

/// The list row's preview: the text (else the html's text), whitespace collapsed, 200 chars.
fn snippet_of(html: Option<&str>, text: Option<&str>) -> String {
    let from_html;
    let source = match text.filter(|t| !t.trim().is_empty()) {
        Some(t) => t,
        None => {
            from_html = html.map(mailvault_core::search_index::text::html_to_text).unwrap_or_default();
            &from_html
        }
    };
    source.split_whitespace().flat_map(|w| std::iter::once(' ').chain(w.chars())).skip(1).take(SNIPPET_CHARS).collect()
}

/// Whether the message row is still there; a body is cached only for a listed message, so the
/// sync worker's removal of the row takes the body with it.
fn message_exists(c: &Connection, p: &BodyParams) -> rusqlite::Result<bool> {
    c.query_row("SELECT 1 FROM messages WHERE account_id = ?1 AND folder = ?2 AND uid = ?3", (&p.account_id, &p.folder, p.uid as i64), |_| Ok(()))
        .optional()
        .map(|o| o.is_some())
}

/// Writes the attachment rows (at most [`BATCH`] per transaction), then the body row and the
/// snippet in one last transaction, so a body row means its attachment rows are in place.
fn store(shared: &Shared, p: &BodyParams, body: &Body, snippet: &str, opened: bool) -> Result<(), EngineError> {
    // A decrypted body replaces what the ciphertext listed (`encrypted.asc` and its kind).
    let decrypted = |s: &Value| s["encrypted"] == crate::pgp::DECRYPTED;
    if body.stored.pgp.as_deref() == Some(crate::pgp::DECRYPTED) || body.stored.smime.as_ref().is_some_and(decrypted) {
        shared.write(|c| c.execute(&format!("DELETE FROM attachments WHERE {KEY}"), (&p.account_id, &p.folder, p.uid as i64)))?;
    }
    if !store_attachments(shared, p, body)? {
        return Ok(());
    }
    let parts_json = serde_json::to_string(&body.stored).map_err(|e| EngineError::Db(e.to_string()))?;
    let bytes = body.html.as_ref().map_or(0, String::len) + body.text.as_ref().map_or(0, String::len) + parts_json.len();
    // A body nobody opened yet (a download's) is the oldest row: an open's eviction takes it
    // before any body the user read; opening it later stamps it as any hit does.
    let stamp = if opened { STAMP } else { "0" };
    let stored = shared.write(|c| {
        if !message_exists(c, p)? {
            return Ok(false);
        }
        let (account, folder, uid, now) = key(p);
        // Keep the tracking report accurate for opened messages, even when
        // the chosen download policy prevents saving the message itself.
        if opened {
            let vendors = body.stored.tracker_list.iter().map(|t| t.vendor.as_str());
            crate::tracking::record(c, account, folder, uid, vendors, body.stored.trackers)?;
        }
        // The list preview (and ai.rs's fallback) stays even when no copy is kept.
        c.execute(&format!("UPDATE messages SET snippet = ?4, subject = COALESCE(?5, subject) WHERE {KEY}"), (account, folder, uid, snippet, &body.stored.subject))?;
        // A pause after Clear stops downloads, not the copy of a message the user opened.
        // Nothing is kept while Clear's deletes are still to run: they would take it.
        let keep = if opened { crate::offline::mode(c)? != "onDemand" && !crate::offline::discard_due(c)? } else { crate::offline::keep_bodies(c)? };
        if !keep {
            return Ok(false);
        }
        c.execute(
            &format!(
                "INSERT OR REPLACE INTO bodies (account_id, folder, uid, html, text, parts_json, bytes, last_access_ms)
                 VALUES (?1, ?2, ?3, ?5, ?6, ?7, ?8, {stamp})"
            ),
            (account, folder, uid, now, &body.html, &body.text, &parts_json, bytes as i64),
        )?;
        Ok(true)
    })?;
    if !stored {
        return Ok(());
    }
    // The body's words join the index (a tap: the index worker does it next).
    crate::search::index_uids_for_tap(shared, &p.account_id, &p.folder, &[p.uid]);
    // A held body makes the message an auto-tag candidate (`auto_tags.rs`).
    crate::auto_tags::wake(shared);
    Ok(())
}

/// Writes the message's attachment rows (what a tap and a forward look up); `false` when the
/// message row is gone meanwhile.
fn store_attachments(shared: &Shared, p: &BodyParams, body: &Body) -> Result<bool, EngineError> {
    let attachments = attachments_of(&body.stored.parts);
    for chunk in attachments.chunks(BATCH) {
        let done = shared.write(|c| {
            if !message_exists(c, p)? {
                return Ok(false);
            }
            let mut st = c.prepare_cached(
                "INSERT OR REPLACE INTO attachments (account_id, folder, uid, section, filename, mime, size, content_id, encoding)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;
            for a in chunk {
                st.execute((
                    &p.account_id,
                    &p.folder,
                    p.uid as i64,
                    &a.section,
                    a.filename.as_deref().unwrap_or(""),
                    &a.mime,
                    a.size as i64,
                    &a.content_id,
                    &a.encoding,
                ))?;
            }
            Ok(true)
        })?;
        if !done {
            return Ok(false);
        }
    }
    Ok(true)
}

/// What the unpinned bodies (the ones [`evict`] may drop) hold, in bytes.
pub(crate) fn unpinned_bytes(shared: &Shared) -> Result<i64, EngineError> {
    shared.read(|c| c.query_row(&format!("SELECT COALESCE(sum(b.bytes), 0) FROM bodies b WHERE {UNPINNED}"), [], |r| r.get(0)))
}

/// Deletes the least recently opened unpinned bodies until their total is at most `cap`, never
/// the row of `keep` (the body just stored) and never a pinned one. Each round reads through the
/// pool and deletes at most [`BATCH`] rows in its own write transaction.
fn evict(shared: &Shared, cap: u64, keep: &BodyParams) -> Result<usize, EngineError> {
    let mut removed = 0;
    loop {
        let total = unpinned_bytes(shared)?;
        let mut over = total - cap as i64;
        if over <= 0 {
            return Ok(removed);
        }
        let oldest: Vec<(String, String, i64, i64)> = shared.read(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT b.account_id, b.folder, b.uid, b.bytes FROM bodies b
                 WHERE NOT (b.account_id = ?1 AND b.folder = ?2 AND b.uid = ?3) AND {UNPINNED}
                 ORDER BY b.last_access_ms ASC LIMIT {BATCH}"
            ))?;
            let rows = st
                .query_map((&keep.account_id, &keep.folder, keep.uid as i64), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;
        if oldest.is_empty() {
            return Ok(removed);
        }
        let mut victims = Vec::new();
        for row in oldest {
            if over <= 0 {
                break;
            }
            over -= row.3;
            victims.push(row);
        }
        removed += shared.write(|c| {
            let mut st = c.prepare_cached("DELETE FROM bodies WHERE account_id = ?1 AND folder = ?2 AND uid = ?3")?;
            let mut n = 0;
            for (a, f, u, _) in &victims {
                n += st.execute((a, f, u))?;
            }
            Ok(n)
        })?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mock_imap::state::{Mailbox, Message};
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    fn part(section: &str, mime: &str, filename: Option<&str>, disposition: Option<&str>) -> Part {
        Part {
            section: section.into(),
            mime: mime.into(),
            filename: filename.map(String::from),
            size: 1,
            encoding: "7bit".into(),
            charset: None,
            content_id: None,
            disposition: disposition.map(String::from),
        }
    }

    #[test]
    fn picks_body_parts_and_attachments() {
        let parts = vec![
            part("1.1", "text/plain", None, None),
            part("1.2", "text/html", None, None),
            part("2", "text/plain", Some("notes.txt"), Some("attachment")),
            part("3", "image/png", None, Some("inline")),
            part("4", "text/plain", None, None),
        ];
        let (html, text) = body_parts(&parts);
        assert_eq!(html.unwrap().section, "1.2");
        assert_eq!(text.unwrap().section, "1.1");
        let att: Vec<&str> = attachments_of(&parts).iter().map(|p| p.section.as_str()).collect();
        assert_eq!(att, ["2", "3"]);
    }

    /// Owner decision 3 on the phone: the same cached body answers free (pixel kept) and Premium
    /// (pixel replaced by its marker), so a change of plan shows on the next open.
    #[test]
    fn tracker_policy_free_keeps_pixels_premium_strips_them() {
        let html = "<p>Hi</p><img src=\"https://cdn.example.com/hero.jpg\" width=\"600\" height=\"300\">\
            <img src=\"https://track.example.net/open/abc123.gif\" width=\"1\" height=\"1\">";
        let (body, _) = scanned(Some(html.into()), None, vec![part("1", "text/html", None, None)]);
        assert_eq!(body.html.as_deref(), Some(html), "the cache holds the html as it came");

        let free = body.reply(tracker_policy(false));
        assert_eq!(free["trackers"], 1);
        assert_eq!(free["trackersStripped"], false);
        assert_eq!(free["remoteImages"], 2);
        assert_eq!(free["html"], html);
        assert_eq!(free["trackerList"], json!([{ "vendor": "track.example.net", "domain": "track.example.net" }]), "named for everyone");

        let premium = body.reply(tracker_policy(true));
        assert_eq!(premium["trackers"], 1);
        assert_eq!(premium["trackersStripped"], true);
        assert_eq!(premium["remoteImages"], 1);
        let shown = premium["html"].as_str().unwrap();
        assert!(!shown.contains("track.example.net"), "{shown}");
        assert!(shown.contains("data-mv-tracker-blocked"), "{shown}");
        assert!(shown.contains("https://cdn.example.com/hero.jpg"), "{shown}");
        assert!(!shown.contains("util.trackerDetect"), "a catalog key leaked into the html: {shown}");
    }

    /// Read source on the phone: the whole message as the server holds it, base64, as desktop's
    /// `maildir_read_raw_source` answers; a uid the server no longer has answers null.
    #[test]
    fn raw_source_is_the_whole_message() {
        use base64::Engine as _;
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut mb = Mailbox::new("INBOX");
        mb.add(html_message(1, 1));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);
        let v = e.rpc("mobile.message.raw", json!({ "accountId": account, "folder": "INBOX", "uid": 1 })).unwrap();
        let raw = base64::engine::general_purpose::STANDARD.decode(v["b64"].as_str().expect("b64")).unwrap();
        let raw = String::from_utf8(raw).unwrap();
        assert!(raw.starts_with("From: a <a@example.com>\r\nSubject: s1\r\n"), "{raw}");
        assert!(raw.contains("lorem ipsum"), "{raw}");
        let gone = e.rpc("mobile.message.raw", json!({ "accountId": account, "folder": "INBOX", "uid": 9 })).unwrap();
        assert_eq!(gone["b64"], Value::Null);
    }

    #[test]
    fn snippet_collapses_whitespace_and_falls_back_to_html() {
        assert_eq!(snippet_of(None, Some("  Hello\r\n\r\n  there\tyou  ")), "Hello there you");
        assert_eq!(snippet_of(Some("<p>Hi</p><p>all</p>"), None), "Hi all");
        assert_eq!(snippet_of(Some("<p>Hi</p>"), Some(" \r\n")), "Hi");
        assert_eq!(snippet_of(None, Some(&"x".repeat(500))).chars().count(), 200);
    }

    fn html_message(uid: u32, kb: usize) -> Message {
        let now = now_ms();
        let filler = "<p>lorem ipsum dolor sit amet</p>\r\n".repeat(kb * 1024 / 34 + 1);
        Message::new(
            uid,
            format!(
                "From: a <a@example.com>\r\nSubject: s{uid}\r\nMessage-ID: <lru{uid}@x>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body>{filler}</body></html>\r\n"
            ),
        )
        .with_internal_ms(now - 86_400_000 + uid as i64)
    }

    fn uids_cached(e: &Engine) -> Vec<i64> {
        e.read(|c| {
            let mut st = c.prepare("SELECT uid FROM bodies ORDER BY uid")?;
            let rows = st.query_map([], |r| r.get(0))?.collect::<Result<Vec<i64>, _>>()?;
            Ok(rows)
        })
        .unwrap()
    }

    fn total_bytes(e: &Engine) -> i64 {
        e.read(|c| c.query_row("SELECT COALESCE(sum(bytes), 0) FROM bodies", [], |r| r.get(0))).unwrap()
    }

    /// Past the cap, the least recently opened bodies go first (a cache hit counts as opening),
    /// the body just fetched always stays, and a large eviction deletes at most 200 rows per write.
    #[test]
    fn body_cache_evicts_lru_past_cap() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut mb = Mailbox::new("INBOX");
        for uid in 1..=4 {
            mb.add(html_message(uid, 10));
        }
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);
        // Outside the offline window (a server search's rows): not pinned, so the LRU applies.
        e.write(|c| c.execute("UPDATE messages SET out_of_window_ms = ?1", [now_ms()])).unwrap();
        let body = |uid: u32| {
            let v = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": uid })).unwrap();
            assert_eq!(v["gone"], false, "{v}");
            v
        };

        // Room for three ~10 KB bodies, not four.
        body(1);
        let one = total_bytes(&e);
        e.shared().body_cap.store((one * 3 + one / 2) as u64, Ordering::SeqCst);
        body(2);
        body(3);
        assert_eq!(uids_cached(&e), [1, 2, 3]);
        body(1); // a hit: 1 is now the newest, 2 the oldest
        body(4);
        assert_eq!(uids_cached(&e), [1, 3, 4]);
        assert!(total_bytes(&e) as u64 <= e.shared().body_cap.load(Ordering::SeqCst));

        // 450 small rows of other messages, then a cap only the next body fits under.
        e.write(|c| {
            for uid in 1000..1450i64 {
                c.execute(
                    "INSERT INTO bodies (account_id, folder, uid, text, parts_json, bytes, last_access_ms) VALUES (?1, 'Old', ?2, 'x', '{}', 100, ?2)",
                    (&account, uid),
                )?;
            }
            Ok(())
        })
        .unwrap();
        e.shared().body_cap.store(1, Ordering::SeqCst);
        e.write(|c| c.execute("DELETE FROM bodies WHERE folder = 'INBOX' AND uid = 2", [])).unwrap();
        e.shared().max_txn_rows(true);
        body(2);
        assert_eq!(uids_cached(&e), [2], "only the body just fetched stays");
        let max = e.shared().max_txn_rows(false);
        assert!(max > 0 && max <= 200, "an eviction transaction changed {max} rows");
    }

    /// A download stores every body of the window whatever the cap (they are pinned), evicts
    /// nothing the user opened, and the next one fetches nothing again.
    #[test]
    fn prefetch_downloads_the_whole_window_past_the_cap_and_evicts_nothing() {
        let (server, tmp, e, account) = setup_six(10);
        let _keep = tmp;
        for uid in [1u32, 2] {
            let v = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": uid })).unwrap();
            assert_eq!(v["gone"], false, "{v}");
        }
        // A cap far below one body: it holds for opened bodies outside the window only.
        e.shared().body_cap.store(1, Ordering::SeqCst);
        let fetches = || server.commands().iter().filter(|c| c.to_uppercase().contains("BODY.PEEK[1")).count();

        assert_eq!(prefetch_once(&e, &account), 4);
        assert_eq!(uids_cached(&e), [1, 2, 3, 4, 5, 6], "every body of the window is on the phone");

        let before = fetches();
        assert_eq!(prefetch_once(&e, &account), 0);
        assert_eq!(fetches(), before, "a cached body was fetched again");
        // Opening one evicts no pinned body.
        e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": 3 })).unwrap();
        assert_eq!(uids_cached(&e), [1, 2, 3, 4, 5, 6]);
    }

    /// The viewer's reply and the list row name an impersonating sender and a Reply-To that leads
    /// elsewhere (desktop's sender and Reply-To alerts); with link safety off the reply omits both.
    #[test]
    fn body_and_row_carry_the_sender_alerts() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        mb.add(
            Message::new(
                1,
                "From: \"support@paypal.com\" <scam@evil.example>\r\nReply-To: refunds@other.example\r\nCc: cy@example.test\r\nList-Id: <news.example.test>\r\nAuthentication-Results: mx.example.test; dmarc=pass header.from=evil.example\r\nSubject: s\r\nMessage-ID: <sa1@x>\r\nContent-Type: text/plain\r\n\r\nhi\r\n".to_string(),
            )
            .with_internal_ms(now - 1000),
        );
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);

        let page = e.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "cursor": null, "limit": 10 })).unwrap();
        assert_eq!(page["rows"][0]["senderAlert"], "red", "{page}");

        let v = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": 1 })).unwrap();
        assert_eq!(v["senderAlert"], "red", "{v}");
        assert_eq!(v["replyToMismatch"]["replyToDomain"], "other.example", "{v}");
        // The sender details sheet reads To from the row, CC and the list from here.
        assert_eq!(v["cc"][0]["address"], "cy@example.test", "{v}");
        assert_eq!(v["listId"], "<news.example.test>", "{v}");
        // The BIMI logo's lookup needs the receiving server's verdict (bimi.rs).
        assert_eq!(v["authenticationResults"], "mx.example.test; dmarc=pass header.from=evil.example", "{v}");

        e.write(|c| crate::settings::put_in(c, "linkSafetyEnabled", "false")).unwrap();
        let off = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": 1 })).unwrap();
        assert_eq!(off["senderAlert"], Value::Null, "{off}");
        assert_eq!(off["replyToMismatch"], Value::Null, "{off}");
    }

    /// A one-time code in the mail (core's `find_verification_code`, desktop's code bubble) comes
    /// with the body for the viewer's Copy chip; mail with no code has none.
    #[test]
    fn body_carries_a_one_time_code() {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let now = now_ms();
        let mut mb = Mailbox::new("INBOX");
        mb.add(
            Message::new(1, "From: Shop <no-reply@shop.test>\r\nSubject: Your sign-in code\r\nMessage-ID: <c1@x>\r\nContent-Type: text/plain\r\n\r\nYour verification code is 482913. It expires in 10 minutes.\r\n".to_string())
                .with_internal_ms(now - 2000),
        );
        mb.add(
            Message::new(2, "From: Ada <ada@example.test>\r\nSubject: Lunch\r\nMessage-ID: <c2@x>\r\nContent-Type: text/plain\r\n\r\nSee you at 12, table 482913.\r\n".to_string())
                .with_internal_ms(now - 1000),
        );
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);
        let code = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": 1 })).unwrap();
        assert_eq!(code["code"], "482913", "{code}");
        let plain = e.rpc("mobile.message.body", json!({ "accountId": account, "folder": "INBOX", "uid": 2 })).unwrap();
        assert_eq!(plain["code"], Value::Null, "{plain}");
    }

    fn setup_six(kb: usize) -> (mock_imap::MockImap, tempfile::TempDir, Engine, String) {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut mb = Mailbox::new("INBOX");
        for uid in 1..=6 {
            mb.add(html_message(uid, kb));
        }
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);
        (server, tmp, e, account)
    }

    fn prefetch_once(e: &Engine, account: &str) -> usize {
        let mut backend = crate::backend::open(e.shared(), account).unwrap_or_else(|_| panic!("sign-in"));
        let got = prefetch(e.shared(), backend.as_mut(), account, &|| false).unwrap_or_else(|_| panic!("prefetch"));
        drop(backend);
        got
    }

    /// A body the server no longer has waits before it is asked for again, and is asked for again
    /// once its wait is over (never skipped for the engine's whole life).
    #[test]
    fn a_body_that_could_not_be_kept_is_retried_after_a_wait() {
        let (server, tmp, e, account) = setup_six(1);
        let _keep = tmp;
        // Expunged on the server after the list took it: there is no body to fetch.
        server.mutate(|s| s.find_mut("INBOX").unwrap().expunge(&[2], false));
        let retry = || -> (i64, i64) {
            e.read(|c| c.query_row("SELECT attempts, next_ms FROM body_retry WHERE uid = 2", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap()
        };
        let sessions = || server.count_commands("LOGIN");
        assert_eq!(prefetch_once(&e, &account), 5);
        let (attempts, next) = retry();
        assert_eq!(attempts, 1);
        assert!(next > now_ms() + 10 * 60 * 1000, "the first wait is about 15 minutes: {next}");
        assert_eq!(crate::offline::left(e.shared(), &account, now_ms()).unwrap().bodies, 0, "a waiting body is not work left");
        let before = server.commands().len();
        assert_eq!(prefetch_once(&e, &account), 0);
        // Only the sign-in and sign-out of the empty pass.
        let extra: Vec<String> = server.commands()[before..].iter().filter(|c| c.to_uppercase().contains("FETCH")).cloned().collect();
        assert!(extra.is_empty(), "asked again before its wait was over: {extra:?}");

        // `Download now` forgives the wait: asked again, and the wait doubles.
        e.rpc("mobile.offline.downloadNow", json!({ "accountId": account })).unwrap();
        let before = server.commands().len();
        assert_eq!(prefetch_once(&e, &account), 0);
        let again = server.commands()[before..].iter().filter(|c| c.to_uppercase().contains("FETCH")).count();
        assert!(again > 0, "never asked again");
        let (attempts, next) = retry();
        assert_eq!(attempts, 2);
        assert!(next > now_ms() + 25 * 60 * 1000, "the second wait is about 30 minutes: {next}");
        assert!(sessions() > 0);
    }
}
