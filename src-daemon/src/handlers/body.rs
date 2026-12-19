//! `body.*`: what a mail body carries that the reader warns about, decided
//! here for every UI shell (`mailvault_core::body_scan`).
//!
//! - `body.scan {html, blocking, links, texts}`: the reader's scan of one body
//!   (inner body HTML, CID-resolved, Google Font imports already stripped):
//!   `{trackers, count, https, summary, html, alerts, maxAlertLevel}`. `html`
//!   is the body to frame (beacons replaced by markers when `blocking`, links
//!   titled and marked when `links`), `null` when it is the input unchanged.
//!   `texts` are the UI language's templates for the reasons and the marker,
//!   by catalog key (`body_scan::TEXT_KEYS`).
//! - `body.classify_links {links: [{href, text}], texts}`: one verdict per
//!   link, `{level, reason, actualDomain, textDomain}` (the social card's list).
//! - `body.verdicts {rows: [{id, key?, from, replyTo}], backfill?: [{key,
//!   accountId, mailbox, uid, messageId}], limit?}`: the alerts list rows wear.
//!   `rows` answers `{id: {_linkAlert?, _trackerInfo?, _senderAlert?,
//!   _replyToMismatch?}}` for the rows that wear any, reading the persisted
//!   verdicts and the link-safety toggle from the settings document (a
//!   `linkSafetyEnabled` in the params wins: the document can lag the
//!   window's write by half a second).
//!   `backfill` scans the vault's copy of rows nobody opened (local reads
//!   only, at most `limit`, default 40, each body proven by its Message-ID)
//!   and answers `trackers: {key: {count, vendors}}` for the ones that track.
//!   The app records those: it is the writer of its settings store.
//! - `body.info`: `{trackerPatterns}`, the size of the bundled table.
//! - `body.previews {items: [{accountId, mailbox, uid, messageId?}], limit?}`:
//!   the list's preview line for visible rows that came without one, at most
//!   `limit` (default 60) items. Answers `{previews: [{accountId, mailbox, uid,
//!   text}]}` for the items it found text for, from, in order: the search
//!   index, the header cache's `snippet`, the vault's copy (proven by
//!   `messageId` when given), and for an IMAP account the server (the first
//!   text part, peeked, never `\Seen`), whose answer is kept in the header
//!   cache so the next list read carries it. Graph and JMAP rows carry the
//!   provider's preview already and never go to the network here.
//!
//! Only `body.previews` reaches the network, and nothing is logged but counts.
use crate::handlers::common::{blocking, done, vault_root};
use crate::ipc::RpcResponse;
use crate::state::DaemonState;
use mailvault_core::body_scan::{self, RowSettings, Texts};
use mailvault_core::search_index::reconcile::snippet_of;
use mailvault_core::settings_doc::SettingsDoc;
use mailvault_core::vault_files;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use tracing::warn;

/// The persisted store that holds `linkAlerts`, `trackerAlerts` and `linkSafetyEnabled`.
const BACKFILL_DEFAULT: usize = 40;
const BACKFILL_MAX: usize = 200;
const PREVIEWS_DEFAULT: usize = 60;
const PREVIEWS_MAX: usize = 200;
// ponytail: the index lock is waited on for ~1 s in all, shared by every folder asked; then the
// rows go to the next source.
const PREVIEW_INDEX_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
// ponytail: a preview reads the first 32 KiB of the part; an HTML part whose head (styles) runs
// longer previews as nothing.
const PREVIEW_BYTES: u32 = 32 * 1024;
// ponytail: the whole ask (index wait, vault reads, server) stops 20 s after it came in, under the
// 30 s reply budget; rows not reached stay without a preview until the next ask.
const PREVIEW_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);
// ponytail: a server that ignores the ranged read gets the whole part, only when it is this small.
const PREVIEW_WHOLE_PART_MAX: u32 = 256 * 1024;

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if !method.starts_with("body.") {
        return None;
    }
    let params = params.clone();
    Some(match method {
        // A body can be long: parsed off the runtime's threads.
        "body.scan" => done(
            id,
            blocking(move || {
                let html = params.get("html").and_then(Value::as_str).unwrap_or("");
                let flag = |k: &str| params.get(k).and_then(Value::as_bool).unwrap_or(false);
                // `blocking` is the app's `isTrackerBlockingActive`: Premium, with the user's
                // switch on. Core's tracker rule turns it into what the frame shows.
                let policy = body_scan::tracker_policy(flag("blocking"));
                body_scan::scan_body(html, policy, flag("links"), &Texts::from_value(params.get("texts")))
            })
            .await,
        ),
        "body.classify_links" => done(
            id,
            blocking(move || {
                let texts = Texts::from_value(params.get("texts"));
                let links = params.get("links").and_then(Value::as_array).cloned().unwrap_or_default();
                let text = |l: &Value, k: &str| l.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                Value::Array(
                    links
                        .iter()
                        .map(|l| serde_json::to_value(body_scan::classify_link(&text(l, "href"), &text(l, "text"), &texts)).unwrap_or(Value::Null))
                        .collect(),
                )
            })
            .await,
        ),
        "body.verdicts" => {
            let state = Arc::clone(state);
            let backfilling = params.get("backfill").and_then(Value::as_array).is_some_and(|l| !l.is_empty());
            if backfilling {
                done(id, on_background_thread(move || verdicts(&state, &params)).await)
            } else {
                done(id, blocking(move || verdicts(&state, &params)).await)
            }
        }
        "body.previews" => done(id, previews(Arc::clone(state), params).await),
        "body.info" => RpcResponse::success(id, json!({"trackerPatterns": body_scan::tracker_pattern_count()})),
        _ => return None,
    })
}

/// `f` on a background-QoS thread of its own (vault reads for rows nobody
/// opened): a blocking-pool thread would keep the lowered QoS for whatever it
/// runs next.
async fn on_background_thread<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("body-backfill".into())
        .spawn(move || {
            crate::mbox_upload_job::background_qos();
            let _ = tx.send(f());
        })
        .map_err(|e| format!("backfill thread did not start: {e}"))?;
    rx.await.map_err(|_| "backfill thread ended without an answer".to_string())
}

/// The settings store's state, or an empty one when the document holds none
/// (or cannot be read: a row then wears what it computes, not what was saved).
fn row_settings(state: &DaemonState) -> RowSettings {
    match SettingsDoc::shared(&state.app_dir).read() {
        Ok(doc) => mailvault_core::settings_doc::app_state(&doc).map(RowSettings::from_state).unwrap_or_default(),
        Err(_) => {
            warn!("[body] settings document unreadable; rows answered without persisted verdicts");
            RowSettings::default()
        }
    }
}

fn verdicts(state: &Arc<DaemonState>, params: &Value) -> Value {
    let mut rows = Map::new();
    if let Some(list) = params.get("rows").and_then(Value::as_array).filter(|l| !l.is_empty()) {
        let mut settings = row_settings(state);
        // The toggle as the asking window holds it: the document can lag its write.
        if let Some(on) = params.get("linkSafetyEnabled").and_then(Value::as_bool) {
            settings.link_safety_enabled = on;
        }
        for row in list {
            let Some(id) = row.get("id").and_then(Value::as_str) else { continue };
            let found = body_scan::row_alerts(row, row.get("key").and_then(Value::as_str), &settings);
            if !found.is_empty() {
                rows.insert(id.to_string(), Value::Object(found));
            }
        }
    }
    let limit = params.get("limit").and_then(Value::as_u64).map_or(BACKFILL_DEFAULT, |n| (n as usize).min(BACKFILL_MAX));
    let trackers = match params.get("backfill").and_then(Value::as_array) {
        Some(list) if !list.is_empty() => backfill(state, list, limit),
        _ => Map::new(),
    };
    json!({"rows": rows, "trackers": trackers})
}

struct Wanted {
    key: String,
    uid: u32,
    message_id: Option<String>,
}

/// Tracker verdicts for rows nobody opened, from the vault's copy: one folder
/// read at a time, at background priority, never the network.
fn backfill(state: &Arc<DaemonState>, list: &[Value], limit: usize) -> Map<String, Value> {
    let mut out = Map::new();
    let Ok(root) = vault_root(state) else { return out };
    let mut by_folder: BTreeMap<(String, String), Vec<Wanted>> = BTreeMap::new();
    for item in list.iter().take(limit) {
        let s = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
        let (Some(key), Some(account), Some(mailbox)) = (s("key"), s("accountId"), s("mailbox")) else { continue };
        let Some(uid) = item.get("uid").and_then(Value::as_u64).and_then(|u| u32::try_from(u).ok()) else { continue };
        by_folder.entry((account, mailbox)).or_default().push(Wanted { key, uid, message_id: s("messageId") });
    }
    let texts = Texts::default();
    for ((account, mailbox), wanted) in by_folder {
        let uids: Vec<u32> = wanted.iter().map(|w| w.uid).collect();
        let Ok(bodies) = vault_files::read_light_batch(&state.vault_registry, &root, &account, &mailbox, &uids) else { continue };
        for (w, body) in wanted.iter().zip(bodies) {
            let Some(body) = body else { continue };
            // The vault is keyed (account, mailbox, uid) with no generation
            // proof: a uid reissued under a newer UIDVALIDITY can be another message.
            if !mailvault_core::maildir::same_message_ids(w.message_id.as_deref(), body.message_id.as_deref()) {
                continue;
            }
            let Some(html) = body.html.as_deref().filter(|h| !h.is_empty()) else { continue };
            if let Some(summary) = body_scan::summarize(&body_scan::scan_trackers(html, &texts).trackers) {
                out.insert(w.key.clone(), serde_json::to_value(summary).unwrap_or(Value::Null));
            }
        }
    }
    out
}

/// One folder's asked rows: uid and the Message-ID the list holds for it.
type Asked = BTreeMap<(String, String), Vec<(u32, Option<String>)>>;
/// One folder's answers by uid.
type Found = BTreeMap<(String, String), BTreeMap<u32, String>>;

async fn previews(state: Arc<DaemonState>, params: Value) -> Result<Value, String> {
    let limit = params.get("limit").and_then(Value::as_u64).map_or(PREVIEWS_DEFAULT, |n| (n as usize).min(PREVIEWS_MAX));
    let mut asked = Asked::new();
    for item in params.get("items").and_then(Value::as_array).into_iter().flatten().take(limit) {
        let s = |k: &str| item.get(k).and_then(Value::as_str).map(str::to_string);
        let (Some(account), Some(mailbox)) = (s("accountId"), s("mailbox")) else { continue };
        let Some(uid) = item.get("uid").and_then(Value::as_u64).and_then(|u| u32::try_from(u).ok()) else { continue };
        asked.entry((account, mailbox)).or_default().push((uid, s("messageId")));
    }
    let deadline = std::time::Instant::now() + PREVIEW_BUDGET;
    let st = Arc::clone(&state);
    let wanted = asked.clone();
    let mut found = on_background_thread(move || local_previews(&st, &wanted, deadline)).await?;
    for ((account, mailbox), rows) in asked {
        let have = found.entry((account.clone(), mailbox.clone())).or_default();
        let missing: Vec<u32> = rows.iter().map(|(uid, _)| *uid).filter(|uid| !have.contains_key(uid)).collect();
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            break;
        }
        if missing.is_empty() {
            continue;
        }
        let Ok(config) = crate::raw_message::account_config(&state, &account).await else { continue };
        if config.uses_graph() || config.uses_jmap() {
            continue;
        }
        let Ok(Ok((validity, texts))) = tokio::time::timeout(left, server_previews(&state, &config, &mailbox, &missing)).await else { continue };
        let st = Arc::clone(&state);
        let (acct, mbox, keep) = (account.clone(), mailbox.clone(), texts.clone());
        // A uid read under another UIDVALIDITY than the cache's names another message.
        let kept = crate::handlers::common::blocking(move || {
            crate::custody::with_conn(&st, |c| {
                let (cached, _) = mailvault_core::custody::cache::sync_meta(c, &acct, &mbox)?;
                if cached.is_some() && validity.is_some() && cached != validity {
                    return Ok(false);
                }
                mailvault_core::custody::cache::patch_snippets(c, &acct, &mbox, &keep).map(|_| true)
            })
        })
        .await;
        if matches!(kept, Ok(Ok(true))) {
            have.extend(texts);
        }
    }
    let previews: Vec<Value> = found
        .into_iter()
        .flat_map(|((account, mailbox), texts)| {
            texts.into_iter().map(move |(uid, text)| json!({"accountId": account, "mailbox": mailbox, "uid": uid, "text": text}))
        })
        .collect();
    Ok(json!({"previews": previews}))
}

/// The previews this computer already holds: the search index, the header
/// cache's `snippet`, then the vault's copy. Blocking: local reads only.
fn local_previews(state: &Arc<DaemonState>, asked: &Asked, deadline: std::time::Instant) -> Found {
    let root = vault_root(state).ok();
    let mut found = Found::new();
    let index_until = std::time::Instant::now() + PREVIEW_INDEX_WAIT;
    for ((account, mailbox), rows) in asked {
        if std::time::Instant::now() >= deadline {
            break;
        }
        let have = found.entry((account.clone(), mailbox.clone())).or_default();
        let uids: Vec<u32> = rows.iter().map(|(uid, _)| *uid).collect();
        // One try at least, then 5 ms apart for what is left of the shared wait.
        let tries = 1 + index_until.saturating_duration_since(std::time::Instant::now()).as_millis() as usize / 5;
        have.extend(crate::search_index::snippets_within(&state.search_index, account, mailbox, &uids, tries).unwrap_or_default());
        let rest: Vec<u32> = uids.iter().copied().filter(|uid| !have.contains_key(uid)).collect();
        if !rest.is_empty() {
            let cached = crate::custody::with_conn(state, |c| mailvault_core::custody::cache::load_by_uids(c, account, mailbox, &rest)).unwrap_or_default();
            for row in cached {
                let uid = row.get("uid").and_then(Value::as_u64).and_then(|u| u32::try_from(u).ok());
                let snippet = row.get("snippet").and_then(Value::as_str).filter(|s| !s.trim().is_empty());
                if let (Some(uid), Some(snippet)) = (uid, snippet) {
                    have.insert(uid, snippet.to_string());
                }
            }
        }
        let rest: Vec<&(u32, Option<String>)> = rows.iter().filter(|(uid, _)| !have.contains_key(uid)).collect();
        let Some(root) = root.as_deref().filter(|_| !rest.is_empty()) else { continue };
        let uids: Vec<u32> = rest.iter().map(|(uid, _)| *uid).collect();
        let Ok(bodies) = vault_files::read_light_batch(&state.vault_registry, root, account, mailbox, &uids) else { continue };
        for ((uid, message_id), body) in rest.into_iter().zip(bodies) {
            let Some(body) = body else { continue };
            if message_id.is_some() && !mailvault_core::maildir::same_message_ids(message_id.as_deref(), body.message_id.as_deref()) {
                continue;
            }
            let text = snippet_of(&crate::search_index::body_text(body.text.as_deref(), body.html.as_deref()));
            if !text.is_empty() {
                have.insert(*uid, text);
            }
        }
    }
    found
}

/// The preview lines of `uids` in one IMAP mailbox over one pooled session,
/// with the mailbox's UIDVALIDITY: one SELECT and one BODYSTRUCTURE fetch for
/// the batch, then per uid the first text/plain part that is not an
/// attachment, else the first text/html one, peeked (never `\Seen`). A uid
/// whose read fails is skipped; the rest still answer.
async fn server_previews(state: &DaemonState, config: &mailvault_core::imap::ImapConfig, mailbox: &str, uids: &[u32]) -> Result<(Option<u32>, Vec<(u32, String)>), String> {
    use mailvault_core::imap::{self, parts};
    state
        .imap_pool
        .run_read(config, false, |mut session| {
            let (mailbox, uids) = (mailbox.to_string(), uids.to_vec());
            async move {
                let (structures, validity) = imap::fetch_parts_many(&mut session, &mailbox, &uids).await?;
                let mut out = Vec::new();
                for uid in uids {
                    let Some(found) = structures.get(&uid) else { continue };
                    let text = |mime: &str| found.iter().find(|p| p.mime == mime && p.filename.is_none() && p.disposition.as_deref() != Some("attachment"));
                    let Some(part) = text("text/plain").or_else(|| text("text/html")) else { continue };
                    let mut bytes = match imap::fetch_selected_section_range(&mut session, &mailbox, uid, &part.section, 0, PREVIEW_BYTES).await {
                        Ok(Some(bytes)) => bytes,
                        Ok(None) => continue,
                        // A server that ignores the range: the whole part, when it is small.
                        Err(_) if part.size <= PREVIEW_WHOLE_PART_MAX => match imap::fetch_section(&mut session, &mailbox, uid, &part.section).await {
                            Ok(Some(decoded)) => {
                                out.extend(preview_of(&parts::decode_text(&decoded, part.charset.as_deref()), &part.mime).map(|t| (uid, t)));
                                continue;
                            }
                            _ => continue,
                        },
                        Err(_) => continue,
                    };
                    if part.encoding == "base64" {
                        // A cut base64 run decodes only up to its last whole quantum.
                        bytes.retain(|b| !b.is_ascii_whitespace());
                        bytes.truncate(bytes.len() / 4 * 4);
                    }
                    let decoded = parts::decode_text(&parts::decode_transfer(&bytes, &part.encoding), part.charset.as_deref());
                    out.extend(preview_of(&decoded, &part.mime).map(|t| (uid, t)));
                }
                Ok(((validity, out), session, Some(mailbox)))
            }
        })
        .await
}

/// A decoded text part's preview line, the index's rule; `None` when empty.
fn preview_of(decoded: &str, mime: &str) -> Option<String> {
    let body = if mime == "text/html" {
        crate::search_index::body_text(None, Some(decoded))
    } else {
        crate::search_index::body_text(Some(decoded), None)
    };
    Some(snippet_of(&body)).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mailvault_core::settings_doc::STORE;
    use crate::test_support::handle_request_for_test;
    use crate::state::DaemonState;

    fn rig() -> (tempfile::TempDir, Arc<DaemonState>) {
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::for_test(dir.path().to_path_buf(), dir.path().to_path_buf(), true);
        (dir, state)
    }

    async fn call(state: &Arc<DaemonState>, method: &str, params: Value) -> Value {
        let resp = handle_request_for_test(state, method, params).await;
        assert!(resp.error.is_none(), "{method}: {:?}", resp.error);
        resp.result.unwrap()
    }

    const CASES: &str = include_str!("../../../src-core/tests/fixtures/body-scan-cases.json");

    /// The reader's pipeline through the route chain: every corpus case the JS answered.
    #[tokio::test]
    async fn scan_answers_every_pipeline_case_the_js_did() {
        let (_d, s) = rig();
        let f: Value = serde_json::from_str(CASES).unwrap();
        let mut wrong = Vec::new();
        for case in f["pipeline"].as_array().unwrap() {
            let html = case["html"].as_str().unwrap();
            let ans = call(&s, "body.scan", json!({"html": html, "blocking": case["blocking"], "links": case["links"], "texts": f["texts"]["en"]})).await;
            let got = json!({
                "trackers": ans["trackers"], "count": ans["count"], "https": ans["https"],
                "html": ans["html"].as_str().unwrap_or(html), "alerts": ans["alerts"], "maxAlertLevel": ans["maxAlertLevel"],
            });
            if got != case["expected"] {
                wrong.push(case["name"].to_string());
            }
        }
        assert!(wrong.is_empty(), "{wrong:?}");
    }

    #[tokio::test]
    async fn scan_says_what_a_frame_would_fetch() {
        let (_d, s) = rig();
        let ans = call(&s, "body.scan", json!({"html": r#"<img src="https://a.test/x.png"><p style="background:url(https://a.test/y.png)">x</p>"#})).await;
        assert_eq!(ans["remote"], 2);
    }

    #[tokio::test]
    async fn classify_links_answers_one_verdict_per_link() {
        let (_d, s) = rig();
        let f: Value = serde_json::from_str(CASES).unwrap();
        let r = call(&s, "body.classify_links", json!({"links": [{"href": "javascript:x()", "text": "go"}, {"href": "https://fine.test", "text": "ok"}], "texts": f["texts"]["en"]})).await;
        assert_eq!(r[0]["level"], "red");
        assert_eq!(r[0]["reason"], "Link uses dangerous javascript: scheme");
        assert_eq!(r[1]["level"], Value::Null);
    }

    #[tokio::test]
    async fn verdicts_read_the_persisted_alerts_and_the_toggle_from_the_settings_document() {
        let (dir, s) = rig();
        let doc = json!({STORE: {"state": {
            "linkSafetyEnabled": true,
            "linkAlerts": {"a-INBOX-1": "red"},
            "trackerAlerts": {"a-INBOX-1": {"count": 1, "vendors": ["Mailchimp"]}},
        }, "version": 4}});
        std::fs::write(dir.path().join("frontend-settings.json"), doc.to_string()).unwrap();
        let rows = json!([
            {"id": "r1", "key": "a-INBOX-1", "from": {"address": "a@x.example"}},
            {"id": "r2", "key": "a-INBOX-2", "from": {"name": "support@paypal.com", "address": "scam@evil.example"}, "replyTo": {"address": "b@other.example"}},
            {"id": "r3", "from": {"address": "a@x.example"}},
        ]);
        let r = call(&s, "body.verdicts", json!({"rows": rows})).await;
        assert_eq!(r["rows"]["r1"], json!({"_linkAlert": "red", "_trackerInfo": {"count": 1, "vendors": ["Mailchimp"]}}));
        assert_eq!(r["rows"]["r2"]["_senderAlert"], "red");
        assert_eq!(r["rows"]["r2"]["_replyToMismatch"]["replyToDomain"], "other.example");
        assert!(r["rows"].get("r3").is_none());

        // Link safety off: the persisted verdicts stay, the header checks do not run.
        let mut off = doc.clone();
        off[STORE]["state"]["linkSafetyEnabled"] = json!(false);
        std::fs::write(dir.path().join("frontend-settings.json"), off.to_string()).unwrap();
        let r = call(&s, "body.verdicts", json!({"rows": rows})).await;
        assert!(r["rows"]["r1"]["_linkAlert"] == "red");
        assert!(r["rows"].get("r2").is_none());
        // The window's own toggle wins over a document that has not caught up.
        let r = call(&s, "body.verdicts", json!({"rows": rows, "linkSafetyEnabled": true})).await;
        assert_eq!(r["rows"]["r2"]["_senderAlert"], "red");
    }

    fn seed(root: &std::path::Path, uid: u32, message_id: &str, html: &str) {
        let cur = vault_files::cur_path(root, "acc", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        let raw = format!("From: a@b.com\r\nTo: c@d.com\r\nSubject: hi\r\nMessage-ID: {message_id}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n");
        std::fs::write(cur.join(vault_files::build_maildir_filename(uid, &[])), raw).unwrap();
    }

    #[tokio::test]
    async fn backfill_scans_the_vault_copy_proven_by_its_message_id() {
        let (dir, s) = rig();
        seed(dir.path(), 41, "<m41@x>", r#"<p>hi</p><img src="https://u1.ct.sendgrid.net/wf/open?upn=abc" width="1" height="1">"#);
        seed(dir.path(), 42, "<m42@x>", r#"<p>hi</p><img src="https://example.com/logo.png" width="200">"#);
        seed(dir.path(), 43, "<other@x>", r#"<img src="https://u1.ct.sendgrid.net/wf/open?upn=abc" width="1" height="1">"#);
        let item = |uid: u32, mid: &str| json!({"key": format!("acc-INBOX-{uid}"), "accountId": "acc", "mailbox": "INBOX", "uid": uid, "messageId": mid});
        let r = call(&s, "body.verdicts", json!({"backfill": [item(41, "<m41@x>"), item(42, "<m42@x>"), item(43, "<m43@x>"), item(44, "<m44@x>")]})).await;
        assert_eq!(r["trackers"], json!({"acc-INBOX-41": {"count": 1, "vendors": ["SendGrid"]}}));

        // The budget: a fling does not read the whole mailbox.
        let r = call(&s, "body.verdicts", json!({"backfill": [item(42, "<m42@x>"), item(41, "<m41@x>")], "limit": 1})).await;
        assert_eq!(r["trackers"], json!({}));
    }

    fn preview(uid: u32) -> Value {
        json!({"accountId": "acc", "mailbox": "INBOX", "uid": uid})
    }

    #[tokio::test]
    async fn previews_read_an_html_only_vault_copy() {
        let (dir, s) = rig();
        seed(dir.path(), 41, "<m41@x>", "<p>Hello</p>\r\n\r\n<p>  world</p>");
        let r = handle_request_for_test(&s, "body.previews", json!({"items": [preview(41), preview(42)]})).await;
        let want = json!({"previews": [{"accountId": "acc", "mailbox": "INBOX", "uid": 41, "text": "Hello world"}]});
        assert_eq!(r.result, Some(want), "{:?}", r.error);
    }

    #[tokio::test]
    async fn previews_peek_the_text_part_on_the_server_once_and_keep_it_in_the_header_cache() {
        use mock_imap::state::{Mailbox, Message};
        let raw = "From: a@b.com\r\nSubject: hi\r\nMessage-ID: <m1@x>\r\nMIME-Version: 1.0\r\n\
                   Content-Type: multipart/alternative; boundary=\"b\"\r\n\r\n\
                   --b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlain  hello\r\nthere\r\n\
                   --b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>html</p>\r\n--b--\r\n";
        let mut inbox = Mailbox::new("INBOX");
        inbox.add(Message::new(1, raw.to_string()));
        let html = "From: a@b.com\r\nSubject: two\r\nMessage-ID: <m2@x>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Only</p> <p>html</p>\r\n";
        inbox.add(Message::new(2, html.to_string()));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(inbox));
        let (_d, s) = rig();
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        let config = json!({"email": "user@example.com", "password": "x", "imapHost": server.host(), "imapPort": server.port()});
        s.raw_messages.accounts.lock().unwrap().insert("acc".into(), serde_json::from_value(config).unwrap());
        let headers = json!({"emails": [{"uid": 1, "messageId": "<m1@x>", "subject": "hi"}, {"uid": 2, "messageId": "<m2@x>"}]}).to_string();
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acc", "INBOX", &headers)).unwrap();

        let ask = json!({"items": [preview(1), preview(2)]});
        let want = json!({"previews": [
            {"accountId": "acc", "mailbox": "INBOX", "uid": 1, "text": "Plain hello there"},
            {"accountId": "acc", "mailbox": "INBOX", "uid": 2, "text": "Only html"},
        ]});
        let r = handle_request_for_test(&s, "body.previews", ask.clone()).await;
        assert_eq!(r.result, Some(want.clone()), "{:?}", r.error);
        assert_eq!(server.count_commands("BODY["), 0, "only BODY.PEEK: a preview never marks mail read");
        assert_eq!(server.count_commands("SELECT"), 1, "one SELECT for the batch");
        assert_eq!(server.count_commands("(UID BODYSTRUCTURE)"), 1, "one structure fetch for the batch");
        let fetches = server.count_commands("UID FETCH");
        assert!(fetches > 0);

        let r = handle_request_for_test(&s, "body.previews", ask).await;
        assert_eq!(r.result, Some(want), "{:?}", r.error);
        assert_eq!(server.count_commands("UID FETCH"), fetches, "the second ask is the header cache's");
        let rows = crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::load_by_uids(c, "acc", "INBOX", &[1])).unwrap();
        assert_eq!(rows[0]["snippet"], "Plain hello there");
    }

    #[tokio::test]
    async fn info_counts_the_bundled_rules() {
        let (_d, s) = rig();
        let r = call(&s, "body.info", json!({})).await;
        assert_eq!(r["trackerPatterns"].as_u64().unwrap() as usize, body_scan::tracker_pattern_count());
    }

    #[test]
    fn the_route_logs_no_body_or_settings_value() {
        let src = include_str!("body.rs");
        let code = &src[..src.find("#[cfg(test)]").unwrap()];
        for line in code.lines().filter(|l| l.contains("info!") || l.contains("warn!") || l.contains("error!")) {
            assert!(!line.contains("{"), "{line}");
        }
    }
}
