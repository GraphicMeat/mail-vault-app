//! Daemon RPC routes for SMTP (Task 5.5), plan
//! `docs/superpowers/plans/2026-09-17-daemon-shell-phase5-network.md`.
//!
//! Naming deviation from the plan text (same convention as Task 5.4a/5.4b,
//! ledgered in `docs/superpowers/ledgers/2026-09-17-daemon-shell-phase5/
//! progress.md`): flat `smtp_*` names, not `smtp.*` — their Tauri twins are
//! deleted in this same task, so these belong in `transport.js`'s
//! `DAEMON_OWNED` with no rename layer and no Tauri fallback.
//!
//! Ported verbatim from `src-tauri/src/commands.rs` against
//! `mailvault_core::smtp` (relocated there by Task 5.3), same request/
//! response JSON, same log lines, same timeouts. `smtp_send_email`'s
//! background best-effort Sent-folder APPEND still opens its own dedicated
//! no-compress IMAP session (never the pool — same reasoning `commands.rs`
//! documented), but the completion event it used to `app_handle.emit(...)`
//! now goes through `state.events.emit(...)` (the daemon's `EventBus`,
//! `src-daemon/src/events.rs`) — `src-tauri/src/daemon_channel.rs`'s
//! `channel.open` reader already re-emits ANY named daemon event to the
//! frontend via `app.emit(&name, payload)` (see `search-index-progress` for
//! precedent), so `ComposeModal.jsx`'s `listen('send-server-append-complete',
//! ...)` picks this up unchanged — same payload shape, same event name, no
//! JS change needed for the event itself.
use crate::imap::{self, ImapConfig};
use crate::account_lifecycle::OperationPermit;
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::send::classify::{classify_failure, SendVerdict};
use mailvault_core::send::sent_policy::{sent_copy_policy, SentCopy};
use mailvault_core::smtp;
use serde_json::{json, Value};
use std::sync::Arc;
use tracing::info;

pub(crate) fn account_arg(id: &Value, params: &Value) -> Result<ImapConfig, RpcResponse> {
    params
        .get("account")
        .and_then(|v| serde_json::from_value::<ImapConfig>(v.clone()).ok())
        .ok_or_else(|| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, "Missing or invalid account".to_string()))
}

/// serde's own reason rides along ("missing field `content`"): without it a
/// malformed payload read only as "Missing or invalid email".
pub(crate) fn email_arg(id: &Value, params: &Value) -> Result<smtp::OutgoingEmail, RpcResponse> {
    let invalid = |why: String| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, why);
    let email = params.get("email").ok_or_else(|| invalid("Missing email".to_string()))?;
    serde_json::from_value::<smtp::OutgoingEmail>(email.clone()).map_err(|e| invalid(format!("Invalid email: {e}")))
}

/// Ported verbatim from `commands.rs`'s `built_mime_json`: raw base64, the
/// Message-ID header extracted WITH its angle brackets (compare target for
/// the optimistic Sent row against `parse_header`'s rows, which also keep
/// `<...>` — stripping here would make the row unmatchable).
fn built_mime_json(built: smtp::BuiltMime, account: &ImapConfig, tag: &str) -> Value {
    use base64::Engine;
    let raw_base64 = base64::engine::general_purpose::STANDARD.encode(&built.raw_rfc2822);

    let message_id = bracketed_message_id(&built.raw_rfc2822);

    // `tag` tells the two callers apart: compose autosaves a draft build (own
    // Message-ID, never sent) on every pause, so one user send logs a
    // `build_draft_mime` line seconds before its `build_mime` + `smtp_start`.
    info!(
        "[send:{}] account={} bytes={} messageId={:?}",
        tag, account.email, built.raw_rfc2822.len(), message_id
    );

    json!({
        "rawBase64": raw_base64,
        "messageId": message_id,
        "rawSize": built.raw_rfc2822.len(),
    })
}

/// The Message-ID header of built bytes, angle brackets kept: what a staged
/// local copy is matched by (see `built_mime_json`).
pub(crate) fn bracketed_message_id(raw: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    text.lines()
        .take_while(|line| !line.is_empty())
        .find(|line| line.to_lowercase().starts_with("message-id:"))
        .map(|line| line.splitn(2, ':').nth(1).unwrap_or("").trim().to_string())
        .filter(|s| !s.is_empty())
}

/// UID of the message carrying `message_id` (brackets stripped) in the Sent
/// `mailbox`, asked on a fresh session: the one the APPEND ran on may be the
/// thing that hung. Bounded, because it runs after the APPEND's own 60 s.
///
/// It keeps looking for the whole budget rather than asking once. A server
/// slow to file an APPEND is slow for the reason the client gave up on it, and
/// the timed-out session's LOGOUT is no measure of when it is done: it gives
/// up after `CMD_STALL` of silence, which can be before the server has stored
/// the message. A single look taken then found nothing, so the staged local
/// copy stayed beside the server's for good.
/// The sent message's header block for the Verbose log: without its `Bcc:`
/// lines (a Graph send writes the Bcc into the MIME, and hidden recipients
/// have no place in a log), cut to 800 bytes on a character boundary.
fn header_preview(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    // The first blank line, whichever line ending it has.
    let end = match (text.find("\r\n\r\n"), text.find("\n\n")) {
        (Some(c), Some(l)) => c.min(l),
        (c, l) => c.or(l).unwrap_or(text.len()),
    };
    let mut preview = String::new();
    let mut in_bcc = false;
    for line in text[..end].split_inclusive('\n') {
        // A line that starts with white space continues the header above it.
        if !line.starts_with([' ', '\t']) {
            in_bcc = line
                .get(..3)
                .is_some_and(|name| name.eq_ignore_ascii_case("bcc"))
                && line[3..].trim_start_matches([' ', '\t']).starts_with(':');
        }
        if !in_bcc {
            preview.push_str(line);
        }
    }
    // A Bcc as the last header leaves the line ending of the one before it.
    preview.truncate(preview.trim_end_matches(['\r', '\n']).len());
    let mut cut = preview.len().min(800);
    while !preview.is_char_boundary(cut) {
        cut -= 1;
    }
    preview.truncate(cut);
    preview
}

async fn sent_copy_uid(pool: &imap::ImapPool, account: &ImapConfig, mailbox: &str, message_id: &str) -> Option<u32> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(SENT_RECHECK_SECS);
    let mut session = match tokio::time::timeout_at(deadline, imap::create_imap_session_no_compress(account, pool)).await {
        Ok(Ok(session)) => session,
        Ok(Err(e)) => {
            tracing::warn!("[send:server_append_recheck_fail] mailbox={} error={}", mailbox, e);
            return None;
        }
        Err(_) => {
            tracing::warn!("[send:server_append_recheck_timeout] mailbox={} timeout={}s", mailbox, SENT_RECHECK_SECS);
            return None;
        }
    };
    let mut looks = 0u32;
    let look = async {
        loop {
            looks += 1;
            // SELECT again each time: some servers show a message another
            // session filed only to a mailbox opened after it landed.
            imap::select_mailbox(&mut session, mailbox).await.map(|_| ())?;
            if let Some(uid) = imap::uid_of_message_id(&mut session, message_id).await? {
                return Ok::<_, String>(Some(uid));
            }
            if tokio::time::Instant::now() + SENT_RECHECK_INTERVAL >= deadline {
                return Ok(None);
            }
            tokio::time::sleep(SENT_RECHECK_INTERVAL).await;
        }
    };
    let found = match tokio::time::timeout_at(deadline, look).await {
        Ok(Ok(Some(uid))) => Some(uid),
        Ok(Ok(None)) => {
            tracing::warn!("[send:server_append_recheck_miss] mailbox={} looks={} the server does not hold the message", mailbox, looks);
            None
        }
        Ok(Err(e)) => {
            tracing::warn!("[send:server_append_recheck_fail] mailbox={} looks={} error={}", mailbox, looks, e);
            None
        }
        Err(_) => {
            tracing::warn!("[send:server_append_recheck_timeout] mailbox={} looks={} timeout={}s", mailbox, looks, SENT_RECHECK_SECS);
            None
        }
    };
    // Outside the budget and bounded on its own: what the looks found stands
    // whatever the goodbye does.
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), session.logout()).await;
    found
}

/// File a Sent copy whose connection was lost again, a few times: `true` once the server holds it.
pub(crate) async fn file_sent_until_held(account: &ImapConfig, pool: &imap::ImapPool, mailbox: &str, raw: &[u8], message_id: &str) -> bool {
    for wait in imap::SENT_AGAIN_WAITS {
        tokio::time::sleep(wait).await;
        let filing = imap::file_sent_again(account, pool, mailbox, raw, message_id);
        match tokio::time::timeout(std::time::Duration::from_secs(60), filing).await {
            Ok(Ok(())) => {
                info!("[send:server_append_again_ok] mailbox={}", mailbox);
                return true;
            }
            Ok(Err(e)) => {
                tracing::warn!("[send:server_append_again_fail] mailbox={} error={}", mailbox, e);
                if !imap::sent_copy_lost(&e) {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    false
}

/// The re-check's budget. With the APPEND's 60 s it bounds when the completion
/// event can arrive; compose listens for 90 s (`APPEND_LISTEN_MS`).
const SENT_RECHECK_SECS: u64 = 15;

/// The wait between two of the re-check's looks.
const SENT_RECHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

/// One message the transport took, and the Message-ID header it went out
/// under (brackets stripped: see `send_logged`).
pub(crate) struct Sent {
    pub result: smtp::SendResult,
    pub message_id_header: Option<String>,
}

/// A send that did not go through: the transport's own words, and what they
/// mean for the message (core `send::classify`). `MayHaveSent` means the
/// connection broke after the server may have taken it: never sent again
/// on its own.
#[derive(Debug)]
pub(crate) struct SendFailed {
    pub message: String,
    pub verdict: SendVerdict,
    /// Nothing went out and the network was at fault: the app tries again by itself.
    pub retry: bool,
}

impl SendFailed {
    /// The reply for a failed send RPC. One that may have gone out is not an
    /// RPC error: it answers `{success: false, mayHaveSent: true, error}`, so
    /// the app keeps it as uncertain and never resends it on its own (the
    /// shell passes only an error's message on). One the network stopped before
    /// it left answers `{success: false, retry: true, error}`. Anything else is the error
    /// it always was, the transport's own words.
    pub(crate) fn reply(self, id: Value) -> RpcResponse {
        if self.verdict.is_uncertain() {
            RpcResponse::success(id, json!({"success": false, "mayHaveSent": true, "error": self.message}))
        } else if self.retry {
            RpcResponse::success(id, json!({"success": false, "mayHaveSent": false, "retry": true, "error": self.message}))
        } else {
            RpcResponse::error(id, ipc::INTERNAL_ERROR, self.message)
        }
    }
}

/// The Message-ID in the header of `raw`, brackets stripped.
pub(crate) fn message_id_header_of(raw: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    let header_block = match text.find("\r\n\r\n") {
        Some(idx) => &text[..idx],
        None => match text.find("\n\n") {
            Some(idx) => &text[..idx],
            None => &text,
        },
    };
    header_block
        .lines()
        .find(|line| line.to_lowercase().starts_with("message-id"))
        .and_then(|line| {
            let after_colon = line.splitn(2, ':').nth(1)?;
            let stripped: String = after_colon.trim().trim_start_matches('<').trim_end_matches('>').to_string();
            if stripped.is_empty() { None } else { Some(stripped) }
        })
}

/// Build and send (SMTP, Graph or JMAP, by account) with the `[send:*]` log
/// lines every send writes, or send the bytes the caller holds already
/// (`staged`). Both go through core's phased send, so a connection cut after
/// the server may have taken the message is told apart from one that sent
/// nothing. `smtp_send_email` and `compose.send` both come through here, so
/// the log reads the same for either.
pub(crate) async fn send_logged(account: &ImapConfig, email: &smtp::OutgoingEmail, staged: Option<Vec<u8>>, _operation: OperationPermit) -> Result<Sent, SendFailed> {
    let account_id_for_log = account.email.clone();
    info!("[send:smtp_start] account={} staged={}", account_id_for_log, staged.is_some());

    let sent = match staged {
        Some(raw) => smtp::send_staged_phased(account, email, raw).await,
        None => match smtp::build_mime(account, email) {
            Ok(built) => smtp::send_built_phased(account, email, built).await,
            Err(message) => Err(smtp::PhasedSendError { phase: smtp::SendPhase::NotSent, permanent: false, lost: false, message }),
        },
    };
    let result = match sent {
        Ok(r) => r,
        Err(e) => {
            tracing::error!("[send:smtp_fail] account={} error={}", account_id_for_log, e.message);
            // `permanent` is not read: on desktop the words decide what is
            // final, as they always did.
            let verdict = classify_failure(e.phase, false, &e.message);
            if verdict.is_uncertain() {
                tracing::warn!("[send:may_have_sent] account={} the server may have the message; not sent again on its own", account_id_for_log);
            }
            let retry = verdict.may_retry_automatically() && !e.permanent && (e.lost || mailvault_core::net::looks_like_network_down(&e.message));
            return Err(SendFailed { message: e.message, verdict, retry });
        }
    };

    info!(
        "[send:smtp_ok] account={} messageId={} raw_bytes={}",
        account_id_for_log, result.message_id, result.raw_rfc2822.len()
    );

    // To/Cc and Subject: Verbose logs only.
    tracing::debug!("[send:raw_headers]\n{}", header_preview(&result.raw_rfc2822));

    // Message-ID header, brackets stripped (unlike built_mime_json
    // above): SEARCH HEADER matches a substring of the field value,
    // so the bare id hits `<id>` on servers that store the brackets
    // and on those that don't. Verbatim from commands.rs.
    let message_id_header = message_id_header_of(&result.raw_rfc2822);

    info!("[send:messageid_header] account={} extracted={:?}", account_id_for_log, message_id_header);
    Ok(Sent { result, message_id_header })
}

/// What becomes of the server's Sent copy of a message that went out, and
/// the `send-server-append-complete` event that reports it. `landed` runs
/// first, told whether the server holds the copy (compose drops its staged
/// local copy there); `extra` joins the event's payload.
///
/// Microsoft Graph filed its own copy in Sent Items when it took the message
/// (202), and a JMAP server filed it in Sent when the submission was created
/// (`onSuccessUpdateEmail`); neither account has IMAP to APPEND over. So the
/// event comes now, naming this message, before the caller answers. Waiting
/// to see the copy in Sent Items instead could wait for good: Exchange may
/// rewrite the Message-ID.
///
/// Otherwise a best-effort APPEND to `sent_mailbox` runs in the background
/// and never holds up the caller: a dedicated no-compress session, never the
/// daemon's pooled ImapPool (the Hostinger APPEND hang `commands.rs`
/// documented). No mailbox, no APPEND, no event, and `landed` never runs.
pub(crate) async fn report_sent_copy<F, Fut>(
    state: &Arc<DaemonState>,
    account: &ImapConfig,
    sent_mailbox: Option<String>,
    sent: &Sent,
    operation: OperationPermit,
    extra: Value,
    landed: F,
) where
    F: FnOnce(bool) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let account_id_for_log = account.email.clone();
    let result = &sent.result;
    let with_extra = move |mut payload: Value| {
        if let (Some(map), Some(more)) = (payload.as_object_mut(), extra.as_object()) {
            map.extend(more.clone());
        }
        payload
    };

    // Core's Sent copy rule (both apps): Graph and JMAP filed it, anything
    // else that went out over SMTP is appended here, Gmail included.
    if sent_copy_policy(account, result) == SentCopy::ServerFiled {
        let payload = json!({
            "accountId": account_id_for_log,
            "mailbox": sent_mailbox,
            "messageId": result.message_id,
            "messageIdHeader": sent.message_id_header,
            "ok": true,
            "verify": {"serverSaved": true},
        });
        info!("[send:server_saved_sent] account={} the server filed the Sent copy, no APPEND", account_id_for_log);
        landed(true).await;
        state.events.emit("send-server-append-complete", with_extra(payload));
        return;
    }

    // Two distinct skip reasons, kept apart (not collapsed into one
    // `filter`) so the `[send:server_append_skip]` log line still says which
    // one happened: this repo has needed exact `[send:...]` log shapes to
    // diagnose before.
    let sent_mailbox_present = sent_mailbox.is_some();
    if let Some(mailbox) = sent_mailbox.filter(|m| !m.is_empty()) {
        let raw_bytes: Vec<u8> = result.raw_rfc2822.clone();
        let account_clone = account.clone();
        let state_clone = Arc::clone(state);
        let account_id_bg = account_id_for_log.clone();
        let message_id_bg = result.message_id.clone();
        let message_id_header_bg = sent.message_id_header.clone();
        tokio::spawn(async move {
            let _actual_owner = operation;
            #[cfg(test)]
            let _append_done = tests::append_pause(&state_clone.app_dir).await;
            #[cfg(test)]
            tests::append_unwind(&state_clone.app_dir);
            let mailbox_for_log = mailbox.clone();
            info!(
                "[send:server_append_start] account={} mailbox={} bytes={} messageId_header={:?}",
                account_id_bg, mailbox_for_log, raw_bytes.len(), message_id_header_bg
            );
            let account_id_inner = account_id_bg.clone();
            info!("[send:dedicated_session_start] account={} mailbox={} — using fresh no-compress session to avoid Hostinger APPEND hang", account_id_inner, mailbox_for_log);
            let mid_for_closure = message_id_header_bg.clone();
            let raw_again = raw_bytes.clone();
            let mailbox_for_closure = mailbox.clone();
            let verified_result: Result<Result<(u32, u32, Option<u32>), String>, tokio::time::error::Elapsed> = tokio::time::timeout(
                std::time::Duration::from_secs(60),
                async {
                    let mut session = imap::create_imap_session_no_compress(&account_clone, &state_clone.imap_pool).await
                        .map_err(|e| format!("dedicated session create failed: {}", e))?;
                    info!("[send:dedicated_session_ok] account={} — calling append_email_verified", account_id_inner);
                    let res = imap::append_email_verified(
                        &mut session,
                        &mailbox_for_closure,
                        &raw_bytes,
                        "\\Seen",
                        mid_for_closure.as_deref(),
                        // The Sent copy was written this instant — "now" is its real date.
                        None,
                    ).await;
                    let _ = session.logout().await;
                    info!("[send:dedicated_session_logout] account={}", account_id_inner);
                    res
                },
            ).await;
            let (mut ok, mut verify_payload) = match verified_result {
                Ok(Ok((before, after, found_uid))) => {
                    let delta = after as i64 - before as i64;
                    info!(
                        "[send:server_append_ok] account={} mailbox={} messageId={} messageId_header={:?} exists_before={} exists_after={} delta={} searched_uid={:?}",
                        account_id_bg, mailbox_for_log, message_id_bg, message_id_header_bg, before, after, delta, found_uid
                    );
                    if delta <= 0 {
                        tracing::warn!(
                            "[send:server_append_no_delta] account={} mailbox={} server reports no change in EXISTS — APPEND may have been silently rejected or routed elsewhere",
                            account_id_bg, mailbox_for_log
                        );
                    }
                    if found_uid.is_none() && message_id_header_bg.is_some() {
                        tracing::warn!(
                            "[send:server_append_search_miss] account={} mailbox={} Message-ID {:?} not found via UID SEARCH HEADER — server may not index Message-ID or email is in a different folder",
                            account_id_bg, mailbox_for_log, message_id_header_bg
                        );
                    }
                    (true, json!({"existsBefore": before, "existsAfter": after, "delta": delta, "foundUid": found_uid}))
                }
                Ok(Err(e)) => {
                    tracing::warn!("[send:server_append_fail] account={} mailbox={} error={}", account_id_bg, mailbox_for_log, e);
                    (false, json!({"error": e}))
                }
                Err(_) => {
                    tracing::warn!("[send:server_append_timeout] account={} mailbox={} timeout=60s", account_id_bg, mailbox_for_log);
                    (false, json!({"error": "timeout"}))
                }
            };
            // A client that gave up is not a server that refused: a
            // slow server keeps an APPEND the client timed out on
            // (Hostinger went silent 15s+ and still filed it). Ask it.
            // A failure reported for a message it holds left the
            // staged local copy beside the server's for good.
            #[cfg(test)]
            let mut _recovery_done = None;
            if !ok {
                #[cfg(test)]
                { _recovery_done = tests::recovery_pause(&state_clone.app_dir).await; }
                if let Some(mid) = message_id_header_bg.as_deref() {
                    if let Some(uid) = sent_copy_uid(&state_clone.imap_pool, &account_clone, &mailbox_for_log, mid).await {
                        info!(
                            "[send:server_append_recovered] account={} mailbox={} uid={} — the APPEND reported failure but the server holds the message",
                            account_id_bg, mailbox_for_log, uid
                        );
                        ok = true;
                        verify_payload = json!({"recovered": true, "error": verify_payload["error"].clone(), "foundUid": uid});
                    } else if verify_payload["error"].as_str().is_some_and(imap::sent_copy_lost)
                        && file_sent_until_held(&account_clone, &state_clone.imap_pool, &mailbox_for_log, &raw_again, mid).await
                    {
                        ok = true;
                        verify_payload = json!({"recovered": true, "error": verify_payload["error"].clone()});
                    }
                }
            }
            let payload = with_extra(json!({
                "accountId": account_id_bg,
                "mailbox": mailbox_for_log,
                "messageId": message_id_bg,
                "messageIdHeader": message_id_header_bg,
                "ok": ok,
                "verify": verify_payload,
            }));
            landed(ok).await;
            info!("[send:server_append_event_emit] payload={}", payload);
            state_clone.events.emit("send-server-append-complete", payload);
        });
    } else if sent_mailbox_present {
        tracing::warn!("[send:server_append_skip] account={} reason=empty_sent_mailbox", account_id_for_log);
    } else {
        tracing::warn!("[send:server_append_skip] account={} reason=no_sent_mailbox_passed", account_id_for_log);
    }
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if let Some(resp) = crate::handlers::jmap_bridge::intercept(state, method, &id, params).await { return Some(resp); }
    Some(match method {
        "smtp_test_connection" => {
            let account = match account_arg(&id, params) {
                Ok(a) => a,
                Err(resp) => return Some(resp),
            };
            info!(
                "[test-connection] Testing SMTP {} → {}:{}",
                account.email,
                account.smtp_host.as_deref().unwrap_or("<none>"),
                account.smtp_port.unwrap_or(587)
            );
            // Whole probe capped at 15s — the transport's own io_timeout is
            // also 15s, this guards against a stall before/around the
            // handshake. Verbatim from commands.rs.
            let outcome = tokio::time::timeout(std::time::Duration::from_secs(15), smtp::test_connection(&account)).await;
            let (host, port) = (account.smtp_host.as_deref().unwrap_or(""), account.smtp_port.unwrap_or(587));
            match outcome {
                Ok(Ok(())) => RpcResponse::success(id, json!({"success": true, "message": "SMTP connection successful"})),
                Ok(Err(e)) => RpcResponse::success(id, super::common::failed_connection_test(&e, None, host, port)),
                Err(_) => RpcResponse::success(
                    id,
                    super::common::failed_connection_test(&format!("SMTP connection test timed out for {}", account.email), None, host, port),
                ),
            }
        }

        "smtp_build_mime" => {
            let account = match account_arg(&id, params) {
                Ok(a) => a,
                Err(resp) => return Some(resp),
            };
            let mut email = match email_arg(&id, params) {
                Ok(e) => e,
                Err(resp) => return Some(resp),
            };
            if let Err(e) = crate::handlers::smime::equip(state, &mut email).await {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
            }
            match smtp::build_mime(&account, &email) {
                Ok(built) => RpcResponse::success(id, built_mime_json(built, &account, "build_mime")),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "smtp_build_draft_mime" => {
            let account = match account_arg(&id, params) {
                Ok(a) => a,
                Err(resp) => return Some(resp),
            };
            let mut email = match email_arg(&id, params) {
                Ok(e) => e,
                Err(resp) => return Some(resp),
            };
            if let Err(e) = crate::handlers::smime::equip(state, &mut email).await {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
            }
            match smtp::build_draft_mime(&account, &email) {
                Ok(built) => RpcResponse::success(id, built_mime_json(built, &account, "build_draft_mime")),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "smtp_send_email" => {
            let account = match account_arg(&id, params) {
                Ok(a) => a,
                Err(resp) => return Some(resp),
            };
            let mut email = match email_arg(&id, params) {
                Ok(e) => e,
                Err(resp) => return Some(resp),
            };
            if let Err(e) = crate::handlers::smime::equip(state, &mut email).await {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e));
            }
            let sent_mailbox = params.get("sentMailbox").and_then(Value::as_str).map(str::to_owned);
            let operation = match state.account_lifecycle.try_unscoped_operation() {
                Ok(permit) => permit,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };
            let sent = match send_logged(&account, &email, None, operation.clone()).await {
                Ok(sent) => sent,
                Err(failed) => return Some(failed.reply(id)),
            };
            let message_id_for_response = sent.result.message_id.clone();
            report_sent_copy(state, &account, sent_mailbox, &sent, operation.clone(), json!({}), |_| async {}).await;
            RpcResponse::success(id, json!({"success": true, "mayHaveSent": false, "messageId": message_id_for_response}))
        }

        _ => return None,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use mock_imap::{MockImap, Scenario};

    static APPEND_GATES: crate::test_gates::Gates<std::path::PathBuf, crate::test_gates::AsyncDoneGate> = crate::test_gates::Gates::new();
    fn append_unwinds() -> &'static std::sync::Mutex<std::collections::BTreeSet<std::path::PathBuf>> {
        static PATHS: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeSet<std::path::PathBuf>>> = std::sync::OnceLock::new();
        PATHS.get_or_init(Default::default)
    }
    pub(super) fn append_unwind(path: &std::path::Path) {
        if append_unwinds().lock().unwrap().remove(path) {
            panic!("injected actual Sent APPEND child unwind");
        }
    }
    pub(super) async fn append_pause(path: &std::path::Path) -> Option<crate::credentials::TestTaskDone> {
        APPEND_GATES.pause_done(path).await
    }
    static RECOVERY_GATES: crate::test_gates::Gates<std::path::PathBuf, crate::test_gates::AsyncDoneGate> = crate::test_gates::Gates::new();
    pub(super) async fn recovery_pause(path: &std::path::Path) -> Option<crate::credentials::TestTaskDone> {
        RECOVERY_GATES.pause_done(path).await
    }
    pub(crate) struct AppendPause {
        release: Option<tokio::sync::oneshot::Sender<()>>,
        entered: std::sync::mpsc::Receiver<()>,
        done: Option<std::sync::mpsc::Receiver<()>>,
    }
    impl AppendPause {
        pub(crate) fn arm(state: &Arc<DaemonState>) -> Self {
            let (notice, release, finished) = APPEND_GATES.hold_done(state.app_dir.clone());
            Self { release: Some(release), entered: notice, done: Some(finished) }
        }
        fn arm_recovery(state: &Arc<DaemonState>) -> Self {
            let (notice, release, finished) = RECOVERY_GATES.hold_done(state.app_dir.clone());
            Self { release: Some(release), entered: notice, done: Some(finished) }
        }
        pub(crate) fn entered(&self) { self.entered.recv_timeout(std::time::Duration::from_secs(5)).expect("actual append child entered"); }
        pub(crate) fn release(&mut self) { let _ = self.release.take().unwrap().send(()); }
        pub(crate) fn done(&mut self) {
            self.done.take().unwrap().recv_timeout(std::time::Duration::from_secs(10)).expect("actual append child completed");
        }
        pub(crate) fn finish(&mut self) { self.release(); self.done(); }
    }
    impl Drop for AppendPause {
        fn drop(&mut self) {
            if let Some(release) = self.release.take() { let _ = release.send(()); }
            if let Some(done) = self.done.take() {
                if done.recv_timeout(std::time::Duration::from_secs(10)).is_err() { std::process::abort(); }
            }
        }
    }

    fn lifecycle_lease(id: &str) -> crate::account_workflows::AccountLease {
        crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: [id.to_owned()].into(), ..Default::default() },
        )
    }

    /// Closes account "a" once the send's task lets go of it. The task sends its event and only then
    /// drops its operation owner, so the event alone does not prove the release.
    async fn close_once_released(s: &Arc<DaemonState>) -> crate::account_lifecycle::RemovalClaim {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Ok(claim) = s.account_lifecycle.try_close(lifecycle_lease("a"), "a") { break claim; }
                tokio::task::yield_now().await;
            }
        }).await.expect("the send released its account")
    }

    fn st(mail_dir_ok: bool) -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-smtp-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        let s = DaemonState::for_test(dir.clone(), dir, mail_dir_ok);
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        s
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_unscoped_legacy_send_excludes_closing_in_both_orders() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let s = st(true);
        let mut pause = AppendPause::arm(&s);
        let mut rx = s.events.subscribe();
        let sent = call(&s, "smtp_send_email", json!({
            "account": account_json(&server), "email": outgoing_email("partner@example.com"), "sentMailbox":"Sent",
        })).await;
        assert!(sent.result.is_some(), "actual SMTP transport accepted: {:?}", sent.error);
        pause.entered();
        assert_eq!(server.sent_messages().len(), 1, "one actual SMTP send");
        let a = s.account_lifecycle.try_close(lifecycle_lease("a"), "a");
        let b = s.account_lifecycle.try_close(lifecycle_lease("b"), "b");
        let excluded_while_append = a.is_err() && b.is_err();
        drop(a);
        drop(b);
        pause.finish();
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
        let (event, payload) = mailvault_core::daemon_ipc::parse_event(&line).unwrap();
        assert_eq!(event, "send-server-append-complete");
        assert_eq!(payload["ok"], json!(true), "{payload}");
        assert_eq!(server.state().find("Sent").unwrap().messages.len(), 1);
        let first = close_once_released(&s).await;
        let denied = call(&s, "smtp_send_email", json!({
            "account": account_json(&server), "email": outgoing_email("again@example.com"),
        })).await;
        let close_first_refused = denied.error.is_some() && server.sent_messages().len() == 1;
        drop(first);
        assert!(excluded_while_append && close_first_refused,
            "legacy send ownership failed: excluded_while_append={excluded_while_append} close_first_refused={close_first_refused} sent_count={} response={denied:?}",
            server.sent_messages().len());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_append_recovery_and_event_keep_actual_owner() {
        plaintext();
        let server = MockImap::start(
            Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent"))
                .fault(mock_imap::Trigger::on("APPEND"), mock_imap::Action::Respond("NO".into(), "Try again later".into())),
        );
        let s = st(true);
        let mut recovery = AppendPause::arm_recovery(&s);
        let mut rx = s.events.subscribe();
        let mut email = outgoing_email("partner@example.com");
        email["messageId"] = json!("<p3.recovered@mock.test>");
        let sent = call(&s, "smtp_send_email", json!({
            "account": account_json(&server), "email": email, "sentMailbox":"Sent",
        })).await;
        assert!(sent.result.is_some(), "accepted transport: {:?}", sent.error);
        recovery.entered();
        assert_eq!(server.sent_messages().len(), 1);
        assert_eq!(server.state().find("Sent").unwrap().messages.len(), 1, "APPEND happened before the lost answer");
        let a = s.account_lifecycle.try_close(lifecycle_lease("a"), "a");
        let b = s.account_lifecycle.try_close(lifecycle_lease("b"), "b");
        let excluded = a.is_err() && b.is_err();
        drop(a);
        drop(b);
        recovery.finish();
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
        let (event, payload) = mailvault_core::daemon_ipc::parse_event(&line).unwrap();
        assert_eq!(event, "send-server-append-complete");
        assert_eq!(payload["ok"], json!(true), "{payload}");
        assert_eq!(payload["verify"]["recovered"], json!(true), "{payload}");
        assert!(payload["verify"]["foundUid"].as_u64().is_some(), "{payload}");
        assert!(excluded, "append recovery child released closing exclusion before recovered UID and event");
        close_once_released(&s).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p3_append_unwind_releases_unscoped_owner() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let s = st(true);
        append_unwinds().lock().unwrap().insert(s.app_dir.clone());
        let mut pause = AppendPause::arm(&s);
        let mut rx = s.events.subscribe();
        let sent = call(&s, "smtp_send_email", json!({
            "account": account_json(&server), "email": outgoing_email("partner@example.com"), "sentMailbox":"Sent",
        })).await;
        assert!(sent.result.is_some(), "transport accepted before append child: {:?}", sent.error);
        pause.entered();
        assert_eq!(server.sent_messages().len(), 1);
        assert!(matches!(s.account_lifecycle.try_close(lifecycle_lease("a"), "a"), Err(crate::account_lifecycle::LifecycleError::Busy)));
        pause.finish();
        // The pause guard drops during unwinding, before the spawned task
        // releases its operation owner. Observe the actual owner release.
        drop(close_once_released(&s).await);
        assert!(s.account_lifecycle.try_close(lifecycle_lease("b"), "b").is_ok(), "actual unwound child released B");
        assert!(server.state().find("Sent").unwrap().messages.is_empty(), "APPEND panicked before server effect");
        assert!(tokio::time::timeout(std::time::Duration::from_millis(100), rx.recv()).await.is_err(), "unwound append must not emit false success");
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    /// The Verbose log's header preview is for To/Cc and Subject. A Graph
    /// send writes the Bcc into the MIME it sends, and the hidden recipients
    /// must not land in a log file: every `Bcc:` line goes, in any case, with
    /// the lines folded under it, for either line ending.
    #[test]
    fn the_header_preview_leaves_out_bcc() {
        let crlf = b"From: a@x.com\r\nTo: b@x.com\r\nBcc: Hidden One <hidden1@x.com>,\r\n Hidden Two <hidden2@x.com>\r\nbCC:\thidden3@x.com\r\nSubject: s\r\n\r\nBcc: not a header\r\n";
        assert_eq!(header_preview(crlf), "From: a@x.com\r\nTo: b@x.com\r\nSubject: s");

        let lf = b"From: a@x.com\nBCC: hidden@x.com,\n\tmore@x.com\nSubject: s\n\nbody";
        assert_eq!(header_preview(lf), "From: a@x.com\nSubject: s");

        let last = b"From: a@x.com\r\nBcc: hidden@x.com\r\n\r\nbody";
        assert_eq!(header_preview(last), "From: a@x.com");

        // Bcc-ish names that are other headers stay.
        let other = b"Bcc-Note: kept\r\nX-Bcc: kept\r\n\r\nbody";
        assert_eq!(header_preview(other), "Bcc-Note: kept\r\nX-Bcc: kept");
    }

    /// Cut to 800 bytes on a character boundary: a cut through a multi-byte
    /// character would panic the handler of a send that had already gone out.
    #[test]
    fn the_header_preview_is_cut_on_a_character_boundary() {
        let raw = format!("Subject: {}\r\n\r\nbody", "\u{e9}".repeat(600));
        let preview = header_preview(raw.as_bytes());
        assert!(preview.len() <= 800 && preview.len() >= 798, "{}", preview.len());
        assert!(raw.starts_with(&preview));
    }

    /// Both mock listeners (IMAP + SMTP) are set before any connection is
    /// attempted. `smtp_send_email`'s background APPEND dials IMAP too, so
    /// tests exercising it need both plaintext hatches, same as
    /// `src-core/src/smtp.rs`'s own `wire_tests`.
    fn plaintext() {
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    }

    fn account_json(server: &MockImap) -> Value {
        json!({
            "email": "luke@mock.test",
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "smtpHost": server.host(),
            "smtpPort": server.smtp_port(),
            "smtpSecure": false,
        })
    }

    fn outgoing_email(to: &str) -> Value {
        json!({"to": to, "subject": "Wire subject", "text": "Body"})
    }

    #[tokio::test]
    async fn build_mime_returns_the_raw_base64_and_message_id() {
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(&s, "smtp_build_mime", json!({"account": account_json(&server), "email": outgoing_email("to@example.com")})).await;
        let result = resp.result.expect("success");
        assert!(result["rawBase64"].as_str().unwrap().len() > 0);
        assert!(result["rawSize"].as_u64().unwrap() > 0);
        // Brackets intact (unlike smtp_send_email's SEARCH-HEADER copy) — the
        // compose flow matches this against parse_header's rows, which also
        // keep `<...>`; stripping here would make the optimistic Sent row
        // unmatchable. lettre always sets a Message-ID when none is given.
        let message_id = result["messageId"].as_str().expect("messageId must be present");
        assert!(message_id.starts_with('<') && message_id.ends_with('>'), "{message_id}");
    }

    #[tokio::test]
    async fn build_mime_without_a_recipient_is_an_error_but_build_draft_mime_accepts_it() {
        let server = MockImap::start(Scenario::new());
        let s = st(true);
        let mut draft = outgoing_email("");
        draft["to"] = json!("");

        let resp = call(&s, "smtp_build_mime", json!({"account": account_json(&server), "email": draft.clone()})).await;
        assert!(resp.result.is_none(), "a recipient-less email must fail smtp_build_mime");

        let resp = call(&s, "smtp_build_draft_mime", json!({"account": account_json(&server), "email": draft})).await;
        resp.result.expect("smtp_build_draft_mime must accept a draft with no recipient yet");
    }

    // A forward used to hand over attachments with no bytes (the light fetch
    // carries none), and the reason was dropped: the user saw only "Missing or
    // invalid email". The field serde stumbled on has to reach them.
    #[tokio::test]
    async fn build_mime_names_the_field_a_malformed_email_is_missing() {
        let server = MockImap::start(Scenario::new());
        let s = st(true);
        let mut email = outgoing_email("to@example.com");
        email["attachments"] = json!([{ "filename": "a.pdf", "contentType": "application/pdf" }]);

        let resp = call(&s, "smtp_build_mime", json!({"account": account_json(&server), "email": email})).await;
        let message = resp.error.expect("an attachment without content must be refused").message;
        assert!(message.contains("content"), "{message}");
    }

    #[tokio::test]
    async fn send_email_succeeds_against_the_mock_and_the_server_holds_the_message() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": account_json(&server), "email": outgoing_email("partner@example.com")}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert!(result["messageId"].as_str().unwrap().len() > 0);

        let sent = server.sent_messages();
        assert_eq!(sent.len(), 1, "commands: {:?}", server.smtp_commands());
    }

    /// Cut off after DATA, `smtp_send_email` answers like `compose.send`:
    /// a reply (not an RPC error) with `success: false, mayHaveSent: true`
    /// and the transport's words. `api.sendEmail` turns that into a thrown
    /// error with the flag, so no caller reads it as accepted.
    #[tokio::test]
    async fn send_email_cut_off_after_data_answers_may_have_sent() {
        plaintext();
        let server = MockImap::start(Scenario::new().smtp_drop_after_data("SEND-EMAIL-CUT-AFTER-DATA"));
        let s = st(true);
        let mut email = outgoing_email("partner@example.com");
        email["text"] = json!("SEND-EMAIL-CUT-AFTER-DATA");

        let resp = call(&s, "smtp_send_email", json!({"account": account_json(&server), "email": email})).await;
        let result = resp.result.expect("a reply, not an RPC error");
        assert_eq!(result["success"], json!(false), "{result}");
        assert_eq!(result["mayHaveSent"], json!(true), "{result}");
        assert!(result["error"].as_str().is_some_and(|e| !e.is_empty()), "{result}");
        assert_eq!(server.sent_messages().len(), 1, "the server took it once");
    }

    /// Compose's two calls: `smtp_build_mime` stages the local Sent copy, then
    /// `smtp_send_email` sends under that id. The server must receive the staged
    /// bytes, so its copy is the local copy (same Date, same everything).
    #[tokio::test]
    async fn send_email_after_build_mime_sends_the_staged_bytes() {
        use base64::Engine;
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);
        let mut email = outgoing_email("staged-partner@example.com");

        let built = call(&s, "smtp_build_mime", json!({"account": account_json(&server), "email": email.clone()})).await;
        let built = built.result.expect("build success");
        let staged = base64::engine::general_purpose::STANDARD.decode(built["rawBase64"].as_str().unwrap()).unwrap();
        email["messageId"] = built["messageId"].clone();

        let resp = call(&s, "smtp_send_email", json!({"account": account_json(&server), "email": email})).await;
        assert_eq!(resp.result.expect("success")["success"], json!(true));

        let sent = server.sent_messages();
        assert_eq!(sent.len(), 1, "commands: {:?}", server.smtp_commands());
        // DATA's closing CRLF is the message's last line ending (RFC 5321 §4.1.1.4).
        let mut stored = staged.clone();
        if !stored.ends_with(b"\r\n") { stored.extend_from_slice(b"\r\n"); }
        assert_eq!(sent[0], stored);
    }

    #[tokio::test]
    async fn send_email_with_no_sent_mailbox_does_not_append() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": account_json(&server), "email": outgoing_email("partner@example.com")}),
        )
        .await;
        assert_eq!(resp.result.expect("success")["success"], json!(true));
        // No sentMailbox param at all — the background APPEND path must
        // never even open an IMAP connection (`if let Some(mailbox) = ...`
        // is skipped whole), so nothing IMAP-side ever runs. Give the
        // background task a moment to have run if it (wrongly) did.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(server.count_commands("APPEND"), 0, "commands: {:?}", server.commands());
    }

    #[tokio::test]
    async fn send_email_appends_to_the_sent_mailbox_and_emits_the_event() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let s = st(true);
        let mut rx = s.events.subscribe();

        let resp = call(
            &s,
            "smtp_send_email",
            json!({
                "account": account_json(&server),
                "email": outgoing_email("partner@example.com"),
                "sentMailbox": "Sent",
            }),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));

        // The background APPEND is fire-and-forget — wait for its completion
        // event on the daemon's own EventBus rather than sleeping.
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .expect("send-server-append-complete must be emitted")
            .unwrap();
        let (name, payload) = mailvault_core::daemon_ipc::parse_event(&line).expect("a valid event line");
        assert_eq!(name, "send-server-append-complete");
        assert_eq!(payload["accountId"], json!("luke@mock.test"));
        assert_eq!(payload["mailbox"], json!("Sent"));
        assert_eq!(payload["ok"], json!(true));
    }

    /// The id compose staged its local copy under is the id of the message
    /// the SMTP server received, of the server's Sent copy, and of the one the
    /// completion event names — so the local copy and the server's can be
    /// matched, and a listener can tell its own send's event from another's.
    #[tokio::test]
    async fn send_email_keeps_the_staged_message_id_end_to_end() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let s = st(true);
        let mut rx = s.events.subscribe();
        let mut email = outgoing_email("partner@example.com");
        email["messageId"] = json!("<staged.99@mock.test>");

        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": account_json(&server), "email": email, "sentMailbox": "Sent"}),
        )
        .await;
        resp.result.expect("success");

        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .expect("send-server-append-complete must be emitted")
            .unwrap();
        let (_, payload) = mailvault_core::daemon_ipc::parse_event(&line).expect("a valid event line");
        assert_eq!(payload["ok"], json!(true));
        assert_eq!(payload["messageIdHeader"], json!("staged.99@mock.test"));

        let has_id = |raw: &[u8]| String::from_utf8_lossy(raw).contains("Message-ID: <staged.99@mock.test>\r\n");
        let sent = server.sent_messages();
        assert_eq!(sent.len(), 1);
        assert!(has_id(&sent[0]), "SMTP got: {}", String::from_utf8_lossy(&sent[0]));
        let state = server.state();
        let copies = &state.find("Sent").expect("Sent").messages;
        assert_eq!(copies.len(), 1);
        assert!(has_id(&copies[0].raw), "Sent copy: {}", String::from_utf8_lossy(&copies[0].raw));
    }

    /// Send with a staged id to a server whose APPEND misbehaves as `action`,
    /// and return the completion event's payload.
    async fn append_event_when(action: mock_imap::Action) -> (MockImap, Value) {
        append_event_when_on(mock_imap::Trigger::on("APPEND"), action).await
    }

    async fn append_event_when_on(trigger: mock_imap::Trigger, action: mock_imap::Action) -> (MockImap, Value) {
        plaintext();
        let server = MockImap::start(
            Scenario::new()
                .mailbox(mock_imap::state::Mailbox::new("Sent"))
                .fault(trigger, action),
        );
        let s = st(true);
        let mut rx = s.events.subscribe();
        let mut email = outgoing_email("partner@example.com");
        email["messageId"] = json!("<staged.5@mock.test>");
        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": account_json(&server), "email": email, "sentMailbox": "Sent"}),
        )
        .await;
        resp.result.expect("the SMTP send itself succeeds");
        let line = tokio::time::timeout(std::time::Duration::from_secs(60), rx.recv())
            .await
            .expect("send-server-append-complete must be emitted")
            .unwrap();
        let (_, payload) = mailvault_core::daemon_ipc::parse_event(&line).expect("a valid event line");
        (server, payload)
    }

    /// The client gave up on the APPEND (a refusal here; a timeout on a slow
    /// server) but the server kept the message. Reporting that as a failure
    /// left the staged local copy beside the server's for good: the event has
    /// to say what the server holds.
    #[tokio::test]
    async fn an_append_reported_failed_that_the_server_kept_counts_as_landed() {
        let (server, payload) = append_event_when(mock_imap::Action::Respond("NO".into(), "Try again later".into())).await;
        assert_eq!(server.state().find("Sent").unwrap().messages.len(), 1, "the fault stores, then refuses");
        assert_eq!(payload["ok"], json!(true), "{payload}");
        assert_eq!(payload["messageIdHeader"], json!("staged.5@mock.test"));
        assert_eq!(payload["verify"]["recovered"], json!(true), "{payload}");
        assert!(payload["verify"]["foundUid"].as_u64().is_some(), "{payload}");
    }

    /// A slow server files the APPEND after the client gave up on it, and
    /// after the re-check's first look too: the timed-out session's LOGOUT can
    /// come back (a read timeout) before the server has stored the message.
    /// One look then found nothing and the staged local copy stayed beside the
    /// server's for good; the re-check has to keep looking for its budget.
    #[tokio::test]
    async fn the_recheck_finds_a_copy_the_server_files_after_its_first_look() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let s = st(true);
        let account: ImapConfig = serde_json::from_value(account_json(&server)).unwrap();
        let raw = b"From: luke@mock.test\r\nTo: partner@example.com\r\nSubject: late\r\nMessage-ID: <late.1@mock.test>\r\n\r\nbody\r\n".to_vec();

        let (found, ()) = tokio::join!(
            sent_copy_uid(&s.imap_pool, &account, "Sent", "late.1@mock.test"),
            async {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                server.mutate(|st| {
                    st.find_mut("Sent").unwrap().add(mock_imap::state::Message::new(7, raw));
                });
            },
        );

        assert_eq!(found, Some(7), "commands: {:?}", server.commands());
    }

    /// The connection died before the server got the copy: it is filed again.
    #[tokio::test]
    async fn an_append_cut_off_is_filed_again_once() {
        let (server, payload) = append_event_when_on(mock_imap::Trigger::OnNthCommand("APPEND".into(), 1), mock_imap::Action::DropConnection).await;
        assert_eq!(server.state().find("Sent").unwrap().messages.len(), 1);
        assert_eq!(payload["ok"], json!(true), "{payload}");
    }

    /// And an APPEND that really never landed stays a failure.
    #[tokio::test]
    async fn an_append_the_server_never_got_stays_a_failure() {
        let (server, payload) = append_event_when(mock_imap::Action::DropConnection).await;
        assert!(server.state().find("Sent").unwrap().messages.is_empty());
        assert_eq!(payload["ok"], json!(false), "{payload}");
    }

    /// The network stopped the send before it left: the app is told to try again itself.
    #[tokio::test]
    async fn a_send_the_network_stopped_asks_to_be_tried_again() {
        plaintext();
        let server = MockImap::start(Scenario::new().smtp_drop_at_mail(99));
        let resp = call(&st(true), "smtp_send_email", json!({"account": account_json(&server), "email": outgoing_email("p@example.com")})).await;
        let result = resp.result.expect("a reply, not an RPC error");
        assert_eq!((&result["retry"], &result["mayHaveSent"]), (&json!(true), &json!(false)), "{result}");
        assert!(server.sent_messages().is_empty());
    }

    /// A header injection through the id is dropped at the daemon boundary: a
    /// fresh id goes out and no smuggled header reaches the wire.
    #[tokio::test]
    async fn send_email_refuses_an_injected_message_id() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);
        let mut email = outgoing_email("partner@example.com");
        email["messageId"] = json!("<x@mock.test>\r\nBcc: evil@attacker.test");

        let resp = call(&s, "smtp_send_email", json!({"account": account_json(&server), "email": email})).await;
        resp.result.expect("success");

        let sent = server.sent_messages();
        assert_eq!(sent.len(), 1);
        let raw = String::from_utf8_lossy(&sent[0]).to_string();
        assert!(!raw.contains("evil@attacker.test"), "{raw}");
        assert!(!raw.contains("<x@mock.test>"), "{raw}");
        let log = server.smtp_commands();
        assert!(!log.iter().any(|l| l.contains("evil@attacker.test")), "{log:?}");
    }

    /// An Outlook.com account signed in with Microsoft: Graph transport and
    /// token, no SMTP server. Its IMAP host is a live mock so a test can prove
    /// nothing ever dialled it.
    fn graph_account_json(server: &MockImap) -> Value {
        json!({
            "email": "leia@outlook.test",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "authType": "oauth2",
            "oauth2Transport": "graph",
            "oauth2AccessToken": "graph-token-123",
        })
    }

    /// The Graph send (discussion #22). Graph files its own copy in Sent Items
    /// and there is no IMAP to APPEND over, so the completion event compose
    /// waits for (to drop its staged local copy) comes straight after Graph's
    /// 202, naming this message. Without it the staged copy stayed beside the
    /// server's for good. A `sentMailbox` passed anyway changes nothing.
    #[tokio::test]
    async fn a_graph_send_goes_through_graph_and_reports_the_sent_copy_without_imap() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(202, String::new())]);
        let s = st(true);
        let mut rx = s.events.subscribe();
        let mut email = outgoing_email("partner@example.com");
        email["bcc"] = json!("hidden@example.com");
        email["messageId"] = json!("<graph.7@outlook.test>");

        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": graph_account_json(&server), "email": email, "sentMailbox": "Sent"}),
        )
        .await;
        let result = resp.result.unwrap_or_else(|| panic!("the Graph send failed: {:?}", resp.error));
        assert_eq!(result["success"], json!(true));

        let requests = crate::handlers::graph::test_graph_requests();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert_eq!(requests[0].method, "POST");
        assert!(requests[0].path.ends_with("/me/sendMail"), "{}", requests[0].path);

        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .expect("send-server-append-complete must be emitted")
            .unwrap();
        let (name, payload) = mailvault_core::daemon_ipc::parse_event(&line).expect("a valid event line");
        assert_eq!(name, "send-server-append-complete");
        assert_eq!(payload["accountId"], json!("leia@outlook.test"));
        assert_eq!(payload["ok"], json!(true), "{payload}");
        assert_eq!(payload["messageIdHeader"], json!("graph.7@outlook.test"), "{payload}");

        // Graph has no IMAP: nothing was appended, nothing even connected.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(server.commands().is_empty(), "IMAP was dialled: {:?}", server.commands());
        assert!(server.state().find("Sent").unwrap().messages.is_empty());
    }

    /// A refused Graph send is an RPC error in Graph's terms, and no
    /// completion event: the staged copy is all the user has.
    #[tokio::test]
    async fn a_refused_graph_send_is_an_error_and_emits_nothing() {
        let server = MockImap::start(Scenario::new());
        let _graph = crate::handlers::graph::test_graph_mock_with(vec![(
            401,
            json!({"error": {"code": "InvalidAuthenticationToken", "message": "Access token has expired."}}).to_string(),
        )]);
        let s = st(true);
        let mut rx = s.events.subscribe();

        let resp = call(
            &s,
            "smtp_send_email",
            json!({"account": graph_account_json(&server), "email": outgoing_email("partner@example.com")}),
        )
        .await;
        let err = resp.error.expect("a 401 must fail the send").message;
        assert!(err.contains("Sign in to this account again"), "{err}");
        assert!(!err.contains("Authentication failed for"), "{err}");
        assert!(tokio::time::timeout(std::time::Duration::from_millis(300), rx.recv()).await.is_err(), "no event for a failed send");
    }

    /// A JMAP mock with Inbox, Drafts and Sent, sending as `me@example.test`.
    fn jmap_send_mock() -> mock_jmap::MockJmap {
        mailvault_core::jmap::base::allow_loopback_for_tests();
        let mailbox = |id: &str, name: &str, role: &str| mock_jmap::ScenarioMailbox {
            id: id.into(),
            name: name.into(),
            parent_id: None,
            role: Some(role.into()),
            emails: vec![],
        };
        mock_jmap::MockJmap::start(mock_jmap::Scenario {
            accounts: vec![mock_jmap::ScenarioAccount {
                username: "me@example.test".into(),
                password: "pw".into(),
                token: None,
                identities: vec![("me@example.test".into(), "Me".into())],
                mailboxes: vec![
                    mailbox("mb-inbox", "Inbox", "inbox"),
                    mailbox("mb-drafts", "Drafts", "drafts"),
                    mailbox("mb-sent", "Sent", "sent"),
                ],
            }],
            ..Default::default()
        })
    }

    /// The carry from Task 5a: `smtp_send_email` for a JMAP account used to
    /// reach the SMTP arm. It sends through `EmailSubmission/set`, the server
    /// files the Sent copy, and the completion event compose waits for comes
    /// at once with `serverSaved`. Its IMAP host is a live mock: nothing
    /// dials it, so there is no Sent APPEND.
    #[tokio::test]
    async fn a_jmap_send_submits_through_jmap_and_reports_the_sent_copy_without_imap() {
        plaintext();
        let server = MockImap::start(Scenario::new().mailbox(mock_imap::state::Mailbox::new("Sent")));
        let m = jmap_send_mock();
        let s = st(true);
        let mut rx = s.events.subscribe();
        let account = json!({
            "email": "me@example.test",
            "password": "pw",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "authType": "password",
            "jmapSessionUrl": m.session_url(),
            "jmapAuth": "basic",
        });
        let mut email = outgoing_email("partner@example.com");
        email["messageId"] = json!("<jmap.7@example.test>");

        let resp = call(&s, "smtp_send_email", json!({"account": account, "email": email, "sentMailbox": "Sent"})).await;
        let result = resp.result.unwrap_or_else(|| panic!("the JMAP send failed: {:?}", resp.error));
        assert_eq!(result["success"], json!(true));
        assert_eq!(m.submitted().len(), 1, "one submission");
        assert_eq!(m.count_calls("EmailSubmission/set"), 1);
        assert_eq!(m.read(|st| st.emails_in("acc1", "mb-sent")).len(), 1, "the server holds the Sent copy");

        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .expect("send-server-append-complete must be emitted")
            .unwrap();
        let (name, payload) = mailvault_core::daemon_ipc::parse_event(&line).expect("a valid event line");
        assert_eq!(name, "send-server-append-complete");
        assert_eq!(payload["accountId"], json!("me@example.test"));
        assert_eq!(payload["ok"], json!(true), "{payload}");
        assert_eq!(payload["verify"], json!({"serverSaved": true}), "{payload}");
        assert_eq!(payload["messageIdHeader"], json!("jmap.7@example.test"), "{payload}");

        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(server.commands().is_empty(), "IMAP was dialled: {:?}", server.commands());
        assert!(server.state().find("Sent").unwrap().messages.is_empty(), "a Sent APPEND ran");
    }

    /// A refused JMAP submission is an RPC error carrying its code, and no
    /// completion event: the staged copy is all the user has.
    #[tokio::test]
    async fn a_refused_jmap_send_is_an_error_and_emits_nothing() {
        let m = jmap_send_mock();
        m.mutate(|st| st.faults.push(mock_jmap::Fault::SubmissionRejected));
        let s = st(true);
        let mut rx = s.events.subscribe();
        let account = json!({
            "email": "me@example.test", "password": "pw", "imapHost": "127.0.0.1", "authType": "password",
            "jmapSessionUrl": m.session_url(), "jmapAuth": "basic",
        });

        let resp = call(&s, "smtp_send_email", json!({"account": account, "email": outgoing_email("partner@example.com")})).await;
        let err = resp.error.expect("a refused submission must fail the send").message;
        assert!(err.starts_with("E_JMAP_SUBMIT:forbiddenFrom"), "{err}");
        assert!(tokio::time::timeout(std::time::Duration::from_millis(300), rx.recv()).await.is_err(), "no event for a failed send");
    }

    #[tokio::test]
    async fn test_connection_reports_success_against_the_mock() {
        plaintext();
        let server = MockImap::start(Scenario::new());
        let s = st(true);

        let resp = call(&s, "smtp_test_connection", json!({"account": account_json(&server)})).await;
        let result = resp.result.expect("success");
        assert_eq!(result, json!({"success": true, "message": "SMTP connection successful"}));
    }

    /// A failed test answers `success:false` with a code the app words its
    /// message by, and the host and port a blocked-port message names. Not an
    /// RPC error: the shell forwards only an error's text, and the code would
    /// never reach the account form.
    #[tokio::test]
    async fn test_connection_against_a_bogus_host_says_what_failed() {
        let s = st(true);
        let account = json!({
            "email": "a@b.co", "password": "x",
            "imapHost": "127.0.0.1", "imapPort": 1,
            "smtpHost": "127.0.0.1", "smtpPort": 1, "smtpSecure": false,
        });
        let resp = call(&s, "smtp_test_connection", json!({"account": account})).await;
        let result = resp.result.expect("a failed test is a result, not an RPC error");
        assert_eq!(result["success"], json!(false), "a bogus SMTP host must not report success");
        assert_eq!(result["errorCode"], json!("refused"), "error was: {}", result["error"]);
        assert_eq!(result["host"], json!("127.0.0.1"));
        assert_eq!(result["port"], json!(1));
        assert!(result["error"].as_str().is_some_and(|e| !e.is_empty()), "the text stays");
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let s = st(true);
        assert!(route(&s, "imap_get_mailboxes", &json!({}), json!(1)).await.is_none());
    }
}
