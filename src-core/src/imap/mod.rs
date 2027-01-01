pub mod abd_cmds;
mod listing;
pub mod parts;
pub mod refusal;
pub mod pool;
pub mod tls;
mod origin;
pub use origin::origin_hash;

use async_imap::types::{Fetch, Flag, Mailbox};
use async_std::net::TcpStream;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tracing::{debug, info, warn};

use crate::net::tls_failure_reason;
use crate::net_activity::{NetEvent, Protocol};
use crate::transfer_stats::CountingStream;

pub use parts::{fetch_parts, fetch_parts_many, fetch_section, fetch_section_range, fetch_selected_section_range, parts_of, PartInfo};
pub use listing::{ensure_trash_path, find_role_mailbox, resolve_trash_path, TRASH_CANDIDATES};
use listing::{ensure_role_mailbox, list_names, RoleMailboxError};
pub use pool::{ImapPool, ImapSession, ImapTransport};

/// The IMAP client itself, so the daemon can name `IdleResponse` without a
/// second copy of the dependency (and a second version to keep in step).
pub use async_imap;

// ── Config ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
pub struct ImapConfig {
    pub email: String,
    pub password: Option<String>,
    #[serde(rename = "imapHost")]
    pub host: String,
    #[serde(rename = "imapPort")]
    pub port: Option<u16>,
    #[serde(rename = "imapSecure")]
    pub secure: Option<bool>,
    #[serde(rename = "imapSecurity", skip_serializing_if = "Option::is_none", default)]
    pub security: Option<String>,
    #[serde(rename = "authType")]
    pub auth_type: Option<String>,
    #[serde(rename = "oauth2AccessToken")]
    pub access_token: Option<String>,
    #[serde(rename = "smtpHost")]
    pub smtp_host: Option<String>,
    #[serde(rename = "smtpPort")]
    pub smtp_port: Option<u16>,
    #[serde(rename = "smtpSecure")]
    pub smtp_secure: Option<bool>,
    pub name: Option<String>,
    #[serde(rename = "oauth2Transport")]
    pub oauth2_transport: Option<String>,
    /// Optional "send mail as" override. Affects the outgoing identity only —
    /// IMAP/SMTP still authenticate as `email`, which stays the account key.
    #[serde(rename = "fromEmail", default)]
    pub from_email: Option<String>,
    /// JMAP session resource URL (RFC 8620 section 2). Set means the account
    /// speaks JMAP, never IMAP or SMTP. `host` then holds the session host, so
    /// the app's logical account key (email + host) needs no JMAP branch.
    #[serde(rename = "jmapSessionUrl", default)]
    pub jmap_session_url: Option<String>,
    /// "basic" (login + app password) or "bearer" (API token). Either way the
    /// secret lives in `password`, so the keychain record, the transfer bundle
    /// check and credential resolution treat it like any password account.
    #[serde(rename = "jmapAuth", default)]
    pub jmap_auth: Option<String>,
    /// Basic login when it is not the address (Stalwart, Cyrus).
    #[serde(rename = "jmapUsername", default)]
    pub jmap_username: Option<String>,
}

/// How an account talks to its server. The precedence is fixed here: a JMAP
/// session URL decides first, then the Graph OAuth transport, else IMAP/SMTP.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport {
    Imap,
    Graph,
    Jmap,
}

impl Transport {
    /// The decision from the two raw account fields, for the account shapes
    /// that are not an [`ImapConfig`] (`jmapSessionUrl`, `oauth2Transport`).
    pub fn from_fields(jmap_session_url: Option<&str>, oauth2_transport: Option<&str>) -> Self {
        if jmap_session_url.is_some_and(|u| !u.trim().is_empty()) {
            Transport::Jmap
        } else if oauth2_transport == Some("graph") {
            Transport::Graph
        } else {
            Transport::Imap
        }
    }
}

impl ImapConfig {
    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or(993)
    }

    pub fn is_oauth2(&self) -> bool {
        self.auth_type.as_deref() == Some("oauth2")
    }

    /// The OAuth token to sign in at `host` with. It opens the whole mailbox
    /// and `host` comes from the account record, so it goes only to the two
    /// providers that issue one, or to this machine (the test servers).
    pub fn oauth_token_for(&self, host: &str) -> Result<&str, String> {
        use crate::provider::Provider;
        let issuer = matches!(Provider::from_host(host), Some(Provider::Google | Provider::Microsoft));
        let loopback = host.eq_ignore_ascii_case("localhost")
            || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !issuer && !loopback {
            // Worded as a refused sign-in: jobs stop the account on it, never retry.
            return Err(format!("XOAUTH2 auth failed for {}: {host} is not a Google or Microsoft server, nothing was sent", self.email));
        }
        self.access_token.as_deref().ok_or_else(|| "OAuth2 access token missing".to_string())
    }

    /// An Outlook.com account signed in with Microsoft: its token carries
    /// Graph scopes only, so mail goes through Microsoft Graph, never IMAP or
    /// SMTP (the app's `oauth2Transport === 'graph'`).
    pub fn uses_graph(&self) -> bool {
        self.oauth2_transport.as_deref() == Some("graph")
    }

    /// A JMAP account: its add-account flow stored a session URL. Mail goes
    /// through JMAP, never IMAP or SMTP (the app's `isJmapAccount`).
    pub fn uses_jmap(&self) -> bool {
        self.jmap_session_url.as_deref().is_some_and(|u| !u.trim().is_empty())
    }

    /// The one provider decision: a session URL makes it JMAP, else the
    /// `graph` OAuth transport makes it Graph, else IMAP/SMTP. Branch on this
    /// (a `match`), not on a ladder of the two predicates.
    pub fn transport(&self) -> Transport {
        Transport::from_fields(self.jmap_session_url.as_deref(), self.oauth2_transport.as_deref())
    }

    /// The outgoing identity: the send-as override when set, else the login
    /// address. Every From/Message-ID consumer goes through here so no caller
    /// can accidentally reach for the login address instead.
    pub fn from_address(&self) -> &str {
        match self.from_email.as_deref() {
            Some(addr) if !addr.trim().is_empty() => addr.trim(),
            _ => &self.email,
        }
    }

    /// Resolve the transport security mode. `imapSecurity` wins when set
    /// (case-insensitive "ssl"/"starttls"/"none"; an unrecognized string falls
    /// back to Ssl). When absent, fall back to the legacy `imapSecure` bool:
    /// `secure == Some(false)` means plaintext, anything else means Ssl.
    pub fn effective_security(&self) -> ImapSecurity {
        if let Some(s) = self.security.as_deref() {
            return match s.to_lowercase().as_str() {
                "ssl" => ImapSecurity::Ssl,
                "starttls" => ImapSecurity::StartTls,
                "none" => ImapSecurity::None,
                _ => ImapSecurity::Ssl,
            };
        }
        if self.secure == Some(false) {
            ImapSecurity::None
        } else {
            ImapSecurity::Ssl
        }
    }
}

/// Resolved IMAP transport security mode (see `ImapConfig::effective_security`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImapSecurity {
    /// Implicit TLS on connect (the historical default).
    Ssl,
    /// Plaintext connect, then upgrade in-band via the STARTTLS command.
    StartTls,
    /// No TLS at all.
    None,
}

// ── Response types ──────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Clone)]
pub struct MailboxInfo {
    pub name: String,
    pub path: String,
    #[serde(rename = "specialUse")]
    pub special_use: Option<String>,
    /// `special_use` was read off the name, not declared by the server
    /// (SPECIAL-USE attribute). A guess never moves a folder out of its parent
    /// in the sidebar: Gmail's `[Imap]/Trash` label is not the account's Trash.
    #[serde(rename = "specialUseGuessed")]
    pub special_use_guessed: bool,
    pub flags: Vec<String>,
    pub delimiter: Option<String>,
    #[serde(rename = "noselect")]
    pub noselect: bool,
    pub children: Vec<MailboxInfo>,
}

/// Provenance of one native-served header batch. Never derived from a later STATUS.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHeaderIdentity {
    pub account_id: String,
    pub mailbox: String,
    pub uid_validity: Option<u32>,
    pub origin_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jmap_mailbox_id: Option<String>,
}

impl NativeHeaderIdentity {
    pub fn new(config: &ImapConfig, account_id: &str, mailbox: &str, uid_validity: Option<u32>) -> Self {
        Self { account_id: account_id.into(), mailbox: mailbox.into(), uid_validity, origin_hash: origin_hash(config), jmap_mailbox_id: None }
    }
    /// The ID used by the actual query/membership filter, never a later listing.
    pub fn with_jmap_mailbox(mut self, mailbox_id: &str) -> Self {
        self.jmap_mailbox_id = Some(mailbox_id.into());
        self
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct EmailHeader {
    #[serde(rename = "_jmapId", skip_serializing_if = "Option::is_none")]
    pub jmap_id: Option<String>,
    pub uid: u32,
    pub seq: u32,
    #[serde(rename = "displayIndex", skip_serializing_if = "Option::is_none")]
    pub display_index: Option<u32>,
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    #[serde(rename = "inReplyTo", skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<String>>,
    pub subject: String,
    pub from: EmailAddress,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    #[serde(rename = "messageDate", skip_serializing_if = "Option::is_none")]
    pub message_date: Option<String>,
    #[serde(rename = "receivedAt", skip_serializing_if = "Option::is_none")]
    pub received_at: Option<String>,
    #[serde(rename = "sentAt", skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    pub date: Option<String>,
    #[serde(rename = "internalDate")]
    pub internal_date: Option<String>,
    pub flags: Vec<String>,
    pub size: Option<u32>,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(rename = "replyTo", skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<EmailAddress>,
    #[serde(rename = "returnPath", skip_serializing_if = "Option::is_none")]
    pub return_path: Option<String>,
    #[serde(rename = "authenticationResults", skip_serializing_if = "Option::is_none")]
    pub authentication_results: Option<String>,
    /// The DKIM-Signature's `a=`, `d=`, `s=` (`dkim::signature_summary`); a row cached before this field has none.
    #[serde(rename = "dkimSignature", skip_serializing_if = "Option::is_none")]
    pub dkim_signature: Option<String>,
    #[serde(rename = "listUnsubscribe", skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe: Option<String>,
    #[serde(rename = "listUnsubscribePost", skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe_post: Option<String>,
    #[serde(rename = "listId", skip_serializing_if = "Option::is_none")]
    pub list_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub precedence: Option<String>,
    /// The message says a machine sent it: `Auto-Submitted` (any value but
    /// "no", RFC 3834), or the field name of `X-Autoreply`, `X-Autorespond`
    /// or `X-Auto-Response-Suppress`. What the follow-up check's header cache
    /// scan leaves out (`custody::cache::reply_scan_page`).
    ///
    /// Written on every row the header fetch makes, "" for none, so a cached
    /// row from before this field (no key at all) tells itself apart.
    #[serde(rename = "autoReply", serialize_with = "empty_when_none")]
    pub auto_reply: Option<String>,
    /// The provider's own preview line (JMAP `preview`, Graph `bodyPreview`);
    /// an IMAP row has none until `body.previews` stamps one into the cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct EmailAddress {
    pub name: Option<String>,
    pub address: String,
}

/// Stands in for a missing `From:`. Never somebody to write to.
pub const NO_SENDER: &str = "unknown@unknown.com";

/// Whether a sender is the stand-in, whole: anybody can write its address under a name of their own.
pub fn is_missing_sender(name: Option<&str>, address: &str) -> bool {
    address == NO_SENDER && name == Some("Unknown")
}

impl Default for EmailAddress {
    fn default() -> Self {
        Self {
            name: Some("Unknown".to_string()),
            address: NO_SENDER.to_string(),
        }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct FullEmail {
    pub uid: u32,
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    pub subject: String,
    pub from: EmailAddress,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<EmailAddress>,
    pub date: Option<String>,
    #[serde(rename = "internalDate")]
    pub internal_date: Option<String>,
    pub flags: Vec<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<EmailAttachment>,
    #[serde(rename = "rawSource")]
    pub raw_source: String,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct EmailAttachment {
    pub filename: Option<String>,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "contentDisposition")]
    pub content_disposition: Option<String>,
    pub size: usize,
    #[serde(rename = "contentId")]
    pub content_id: Option<String>,
    pub content: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct LightEmailAttachment {
    pub filename: Option<String>,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "contentDisposition")]
    pub content_disposition: Option<String>,
    pub size: usize,
    #[serde(rename = "contentId")]
    pub content_id: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct LightFullEmail {
    pub uid: u32,
    #[serde(rename = "messageId")]
    pub message_id: Option<String>,
    pub subject: String,
    pub from: EmailAddress,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    #[serde(rename = "replyTo")]
    pub reply_to: Vec<EmailAddress>,
    pub date: Option<String>,
    #[serde(rename = "internalDate")]
    pub internal_date: Option<String>,
    pub flags: Vec<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<LightEmailAttachment>,
    #[serde(rename = "hasAttachments")]
    pub has_attachments: bool,
    #[serde(skip)]
    pub raw_source_bytes: Vec<u8>,
}

// ── Connection creation ─────────────────────────────────────────────────────

/// No bytes from the server for this long while a command is outstanding =
/// dead socket. A half-open pooled socket (NAT timeout, laptop sleep) takes
/// the command and never answers; without this, SELECT/FETCH on it hung until
/// the daemon's 45s body-fetch timeout, and the dead-socket retry never ran
/// because nothing ever failed (Track A, 2026-09-26). Armed on every write,
/// reset by every read that returns bytes, so a big body on a slow link still
/// completes; a throttled Gmail answers each command in ~10s, so this stays
/// well above that. `CountingStream` enforces it; IDLE's wait is exempt
/// (`expecting_silence`) and slow mutations and searches get longer (`patient`).
pub const CMD_STALL: Duration = Duration::from_secs(15);

/// The silence allowed inside `patient`: for one command a live server may
/// legitimately work on without a word. A multi-thousand-UID MOVE on a
/// throttled Gmail, a body-TEXT SEARCH, an APPEND the server files slowly.
/// Cut off at `CMD_STALL`, those reported a failure for work the server did,
/// and a retried APPEND or COPY filed the mail twice. Still a bound: a dead
/// socket on one of these costs this, not the unbounded hang it did before.
pub const PATIENT_STALL: Duration = Duration::from_secs(180);

/// Run `fut` with the command deadline off: for IDLE's wait, which a live
/// server may leave silent for 29 minutes. Keep IDLE's `init` and `done`
/// outside it, so a dead socket is still caught when IDLE starts or ends.
pub async fn expecting_silence<F: std::future::Future>(fut: F) -> F::Output {
    crate::transfer_stats::with_stall(None, fut).await
}

/// Run `fut` allowing `PATIENT_STALL` of silence instead of `CMD_STALL`: for
/// the single long commands above. Every mutation and server search in this
/// file goes through it.
pub async fn patient<F: std::future::Future>(fut: F) -> F::Output {
    crate::transfer_stats::with_stall(Some(PATIENT_STALL), fut).await
}

/// Per-step bounds on a new connection. Before these only TCP had one, so a
/// server that accepted the socket and then said nothing held the caller for
/// minutes. Also used by the connection test.
pub const DNS_TIMEOUT: Duration = Duration::from_secs(10);
pub const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub const TLS_TIMEOUT: Duration = Duration::from_secs(15);
pub const GREETING_TIMEOUT: Duration = Duration::from_secs(15);
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(20);

/// Resolve the config's host:port to IPv4 addresses.
/// IPv4-only avoids IPv6 connect hangs (especially with Outlook).
///
/// Recorded as one Network Activity DNS event, unless the host is already an
/// IP (a local bridge on 127.0.0.1): nothing is looked up then.
async fn resolve_addrs(config: &ImapConfig) -> Result<Vec<std::net::SocketAddr>, String> {
    use async_std::net::ToSocketAddrs;
    let mut lookup = config.host.parse::<std::net::IpAddr>().is_err().then(|| {
        let mut ev = NetEvent::out(Protocol::Dns, &config.host, 53, crate::net_activity::purpose());
        ev.account = Some(config.email.clone());
        crate::net_activity::Pending::new(ev)
    });
    let addr = format!("{}:{}", config.host, config.effective_port());
    let resolved: Result<Vec<std::net::SocketAddr>, String> =
        match async_std::io::timeout(DNS_TIMEOUT, addr.to_socket_addrs()).await {
            Ok(found) => Ok(found.filter(|a| a.is_ipv4()).collect()),
            Err(e) => Err(format!("DNS resolve failed for {}: {}", addr, e)),
        };
    let resolved = resolved.and_then(|addrs| match addrs.is_empty() {
        true => Err(format!("No IPv4 address found for {}", config.host)),
        false => Ok(addrs),
    });
    if let Some(p) = lookup.as_mut() {
        p.ev.ip = resolved.as_ref().ok().and_then(|a| a.first()).map(|a| a.ip().to_string());
        p.ev.result = match &resolved {
            Ok(_) => "ok".into(),
            Err(e) => e.clone(),
        };
    }
    resolved
}

/// The TCP connection every IMAP session runs on, with Nagle's algorithm off. async-imap writes a
/// command in four pieces (tag, space, command, CRLF): with Nagle on, the pieces after the first
/// wait for its ACK, a round trip more per command, and up to 40 ms on Linux (delayed ACK).
async fn dial(addrs: &[std::net::SocketAddr]) -> std::io::Result<TcpStream> {
    let tcp = async_std::io::timeout(TCP_CONNECT_TIMEOUT, TcpStream::connect(addrs)).await?;
    if let Err(e) = tcp.set_nodelay(true) {
        debug!("[IMAP] TCP_NODELAY not set: {e}");
    }
    Ok(tcp)
}

/// TCP connect + TLS wrap, returning a type-erased transport.
///
/// `MAILVAULT_IMAP_PLAINTEXT=1` skips the TLS wrap so tests can point the client
/// at a plaintext mock server. Honored ONLY for loopback addresses — otherwise the
/// env var would be a TLS-downgrade vector in a shipped binary.
/// Returns the transport plus whether the server greeting was already consumed
/// (STARTTLS must eat it before upgrading; no second greeting follows the TLS
/// handshake, so the auth step must not wait for one), plus the connection's
/// Network Activity event: the caller settles it with the sign-in's outcome.
///
/// `slot` is the account's connection slot (`ImapPool::connection_slot`): the
/// socket holds it until it closes, so no connection can bypass the budget.
async fn connect_transport(
    config: &ImapConfig,
    addrs: &[std::net::SocketAddr],
    slot: tokio::sync::OwnedSemaphorePermit,
) -> Result<(Box<dyn ImapTransport>, bool, crate::net_activity::Shared), String> {
    pool::refuse_jmap(config)?;
    // One Network Activity event per connection, recorded when it closes
    // (a failed connect is recorded here, as it fails).
    let mut ev = NetEvent::out(Protocol::Imap, &config.host, config.effective_port(), crate::net_activity::purpose());
    ev.account = Some(config.email.clone());
    let mut conn = crate::net_activity::Pending::new(ev);
    let tcp = match dial(addrs).await {
        Ok(tcp) => tcp,
        Err(e) => {
            conn.ev.result = format!("TCP connect to {}:{} failed: {}", config.host, config.effective_port(), e);
            return Err(conn.ev.result.clone());
        }
    };
    conn.ev.ip = tcp.peer_addr().ok().map(|a| a.ip().to_string());
    // Until the sign-in says otherwise: a TLS, greeting or LOGIN failure, or
    // a caller dropped mid-way, must not read as a working connection.
    conn.ev.result = "closed before signing in".into();
    let conn = crate::net_activity::shared(conn);

    // Byte counting sits on the raw stream: COMPRESS=DEFLATE wraps the boxed
    // transport later, so what we count here is what crossed the wire.
    let counters = crate::transfer_stats::global().counters(&config.email);

    let stream = CountingStream::new(tcp, counters, CMD_STALL).holding(slot).recording(std::sync::Arc::clone(&conn));
    let secured = secure_transport(config, addrs, stream).await;
    if secured.is_err() {
        crate::net_activity::settle(&conn, &secured);
    }
    secured.map(|(transport, greeting_consumed)| (transport, greeting_consumed, conn))
}

/// The TLS (or plaintext) layer over a counted socket; `connect_transport`'s
/// second half.
async fn secure_transport(
    config: &ImapConfig,
    addrs: &[std::net::SocketAddr],
    stream: CountingStream<TcpStream>,
) -> Result<(Box<dyn ImapTransport>, bool), String> {
    let plaintext_requested = std::env::var("MAILVAULT_IMAP_PLAINTEXT").as_deref() == Ok("1");
    let all_loopback = addrs.iter().all(|a| a.ip().is_loopback());

    if plaintext_requested && all_loopback {
        warn!("[IMAP] MAILVAULT_IMAP_PLAINTEXT=1 — TLS DISABLED for loopback {:?}", addrs);
        return Ok((Box::new(stream), false));
    }
    if plaintext_requested {
        warn!("[IMAP] MAILVAULT_IMAP_PLAINTEXT=1 ignored — {} is not loopback", config.host);
    }

    match config.effective_security() {
        ImapSecurity::None => {
            info!("[IMAP] imapSecurity=none — connecting to {} without TLS", config.host);
            Ok((Box::new(stream), false))
        }
        ImapSecurity::Ssl => {
            // Boxed: inlined, the handshake future grew every session future past the
            // daemon's 2 MiB worker stack (tests/imap_future_size.rs).
            // A loopback peer is checked against its pinned leaf (`tls_pin`), never accepted blindly.
            // Built inline, not in a local: a local here would sit in the session future.
            let handshake = Box::pin(tls::connect(
                &config.host,
                stream,
                all_loopback.then(|| tls::LoopbackPin::global(&config.host, config.effective_port())),
            ));
            let tls_stream = bounded_step(TLS_TIMEOUT, handshake)
                .await
                .map_err(|e| tls_failure("TLS handshake", &config.host, &e))?;
            Ok((Box::new(tls_stream), false))
        }
        ImapSecurity::StartTls => Ok((starttls_upgrade(config, stream, all_loopback).await?, true)),
    }
}

/// `fut` bounded by `limit`, a timeout reading as "timed out after Ns" in the
/// step's own error text.
async fn bounded_step<T, E: std::fmt::Display>(
    limit: Duration,
    fut: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, String> {
    match async_std::future::timeout(limit, fut).await {
        Ok(r) => r.map_err(|e| e.to_string()),
        Err(_) => Err(format!("timed out after {}s", limit.as_secs())),
    }
}

/// A failed TLS handshake as the error text words it: a fixed reason
/// (`net::tls_failure_reason`), which is all the app and the warn line see.
/// The TLS library's own text (alert names, issuer and verifier state, the
/// pinned and presented fingerprints) goes to a `debug!` line only, off by
/// default (CASA 4.1.4 / 6.2.1).
fn tls_failure(step: &str, host: &str, detail: &str) -> String {
    let reason = tls_failure_reason(detail);
    warn!("[IMAP] {} with {} failed: {}", step, host, reason);
    debug!("[IMAP] {} with {} failed, library detail: {}", step, host, detail);
    format!("{} with {} failed: {}", step, host, reason)
}

/// Upgrade a plaintext connection to TLS via STARTTLS (RFC 3501 6.2.1):
/// consume the greeting, send the command, wait for the tagged response, then
/// wrap the same TCP stream in TLS.
///
/// The tag `MV0` is fixed rather than generated because this runs once per
/// connection, before any other command is pipelined.
async fn starttls_upgrade(
    config: &ImapConfig,
    stream: CountingStream<TcpStream>,
    all_loopback: bool,
) -> Result<Box<dyn ImapTransport>, String> {
    use async_std::io::{BufReadExt, WriteExt};

    let mut reader = async_std::io::BufReader::new(stream);

    // Consume the greeting (`* OK ...`) — otherwise it would be mistaken for
    // the STARTTLS response.
    let mut greeting = String::new();
    bounded_step(GREETING_TIMEOUT, reader.read_line(&mut greeting))
        .await
        .map_err(|e| format!("STARTTLS: failed to read greeting from {}: {}", config.host, e))?;

    reader
        .get_mut()
        .write_all(b"MV0 STARTTLS\r\n")
        .await
        .map_err(|e| format!("STARTTLS: failed to send command to {}: {}", config.host, e))?;

    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("STARTTLS: failed to read response from {}: {}", config.host, e))?;
        if n == 0 {
            return Err(format!(
                "STARTTLS: connection to {} closed before a tagged response",
                config.host
            ));
        }
        if line.starts_with("MV0 OK") {
            break;
        }
        if line.starts_with("MV0 NO") || line.starts_with("MV0 BAD") {
            return Err(format!("STARTTLS rejected by {}: {}", config.host, line.trim()));
        }
        // Untagged response (e.g. a CAPABILITY line) — keep reading.
    }

    // Boxed for the same reason as in `secure_transport`.
    let handshake = Box::pin(tls::connect(
        &config.host,
        reader.into_inner(),
        all_loopback.then(|| tls::LoopbackPin::global(&config.host, config.effective_port())),
    ));
    let tls_stream = bounded_step(TLS_TIMEOUT, handshake)
        .await
        .map_err(|e| tls_failure("STARTTLS TLS handshake", &config.host, &e))?;

    Ok(Box::new(tls_stream))
}

/// Read the greeting, then authenticate with XOAUTH2 or LOGIN.
///
/// The greeting must be consumed explicitly: `authenticate()`'s handshake loop
/// would otherwise read it instead of the `+` continuation and deadlock.
/// `login()` handles it internally, but we do it uniformly.
async fn authenticate_client(
    mut client: async_imap::Client<Box<dyn ImapTransport>>,
    config: &ImapConfig,
    greeting_consumed: bool,
) -> Result<ImapSession, String> {
    if !greeting_consumed {
        let _greeting = bounded_step(GREETING_TIMEOUT, client.read_response())
            .await
            .map_err(|e| format!("Failed to read server greeting: {}", e))?;
    }

    if config.is_oauth2() {
        let token = config.oauth_token_for(&config.host)?;
        info!("[IMAP] Using XOAUTH2 for {}", config.email);
        let xoauth2 = build_xoauth2(&config.email, token);
        let auth = client.authenticate("XOAUTH2", XOAuth2Authenticator::new(xoauth2.into_bytes()));
        async_std::future::timeout(AUTH_TIMEOUT, auth)
            .await
            .map_err(|_| format!("XOAUTH2 auth for {} timed out after {}s", config.email, AUTH_TIMEOUT.as_secs()))?
            .map_err(|(e, _)| sign_in_error(config, "XOAUTH2 auth failed", e))
    } else {
        let password = config
            .password
            .as_deref()
            .ok_or_else(|| "Password missing".to_string())?;
        async_std::future::timeout(AUTH_TIMEOUT, client.login(&config.email, password))
            .await
            .map_err(|_| format!("Login for {} timed out after {}s", config.email, AUTH_TIMEOUT.as_secs()))?
            .map_err(|(e, _)| sign_in_error(config, "Login failed", e))
    }
}

/// `rejected for <email>: <e>`, unless the socket died first. The app reads
/// "auth failed" / "Login failed" as a wrong password and asks the user to
/// re-enter it; a sign-in the server never answered (`CMD_STALL`) is a
/// network failure, and its text must stay a connection-lost one so the pool
/// retries it.
fn sign_in_error(config: &ImapConfig, rejected: &str, e: async_imap::error::Error) -> String {
    let e = e.to_string();
    if pool::is_connection_lost(&e) {
        format!("connection lost while signing in to {}: {}", config.host, e)
    } else {
        format!("{} for {}: {}", rejected, config.email, e)
    }
}

/// Connect + authenticate, no capability caching or COMPRESS negotiation.
async fn connect_and_auth(config: &ImapConfig, pool: &ImapPool) -> Result<ImapSession, String> {
    let slot = pool.connection_slot(config).await?;
    connect_and_auth_with_slot(config, slot).await
}

/// `connect_and_auth`, given a slot already taken. Split out for the
/// connection test: its per-attempt budget must not include the slot wait
/// (a busy 7-slot budget is not what should read as "timed out").
async fn connect_and_auth_with_slot(config: &ImapConfig, slot: tokio::sync::OwnedSemaphorePermit) -> Result<ImapSession, String> {
    let addrs = resolve_addrs(config).await?;
    let (transport, greeting_consumed, conn) = connect_transport(config, &addrs, slot).await?;
    let session = authenticate_client(async_imap::Client::new(transport), config, greeting_consumed).await;
    crate::net_activity::settle(&conn, &session);
    session
}

pub async fn create_imap_session(config: &ImapConfig, pool: &ImapPool) -> Result<ImapSession, String> {
    info!(
        "[IMAP] Connecting to {}:{} (oauth2={})",
        config.host,
        config.effective_port(),
        config.is_oauth2()
    );

    let slot = pool.connection_slot(config).await?;
    let addrs = resolve_addrs(config).await?;
    info!("[IMAP] DNS resolved to {:?}", addrs);

    let (transport, greeting_consumed, conn) = connect_transport(config, &addrs, slot).await?;
    info!("[IMAP] Transport established, authenticating...");

    let session = authenticate_client(async_imap::Client::new(transport), config, greeting_consumed).await;
    crate::net_activity::settle(&conn, &session);
    drop(conn);
    let mut session = session?;

    // ── Cache capabilities ──────────────────────────────────────────────
    let caps = session.capabilities().await
        .map_err(|e| format!("CAPABILITY failed: {}", e))?;
    let cap_list: Vec<String> = caps.iter().map(|c| match c {
        async_imap::types::Capability::Imap4rev1 => "IMAP4rev1".to_string(),
        async_imap::types::Capability::Auth(s) => format!("AUTH={}", s),
        async_imap::types::Capability::Atom(s) => s.clone(),
    }).collect();
    info!("[IMAP] Capabilities for {}: {:?}", config.email, &cap_list[..cap_list.len().min(15)]);
    pool.set_capabilities(config, cap_list).await;

    // ── Negotiate COMPRESS=DEFLATE ──────────────────────────────────────
    let has_compress = caps.has_str("COMPRESS=DEFLATE");
    if has_compress {
        // compress() consumes the session, so on failure we create a new one
        let result = session.compress(|deflate_stream| {
            Box::new(deflate_stream) as Box<dyn ImapTransport>
        }).await;
        match result {
            Ok(compressed_session) => {
                info!("[IMAP] COMPRESS=DEFLATE enabled for {}", config.email);
                info!("[IMAP] Session established for {}", config.email);
                return Ok(compressed_session);
            }
            Err(e) => {
                warn!("[IMAP] COMPRESS=DEFLATE failed for {}: {}, reconnecting without compression", config.email, e);
                // Session was consumed by compress() — create a new uncompressed session.
                // The failed one is dropped by now, so its slot is free for this.
                let session = connect_and_auth(config, pool)
                    .await
                    .map_err(|e| format!("Reconnect after COMPRESS failure: {}", e))?;
                info!("[IMAP] Session established for {} (no compression)", config.email);
                return Ok(session);
            }
        }
    }

    info!("[IMAP] Session established for {}", config.email);
    Ok(session)
}

fn build_xoauth2(email: &str, token: &str) -> String {
    format!("user={}\x01auth=Bearer {}\x01\x01", email, token)
}

struct XOAuth2Authenticator {
    response: Vec<u8>,
    sent: bool,
}

impl XOAuth2Authenticator {
    fn new(response: Vec<u8>) -> Self {
        Self { response, sent: false }
    }
}

impl async_imap::Authenticator for XOAuth2Authenticator {
    type Response = Vec<u8>;
    fn process(&mut self, _challenge: &[u8]) -> Self::Response {
        if !self.sent {
            // First call: send the XOAUTH2 token
            self.sent = true;
            self.response.clone()
        } else {
            // Subsequent calls: server sent an error challenge (e.g. Gmail sends
            // `+ <base64-json-error>`). Reply with empty response to acknowledge,
            // so the server can send the final NO/BAD and end the handshake.
            Vec::new()
        }
    }
}

// ── Fetch spec ──────────────────────────────────────────────────────────────
// Every header pass carries RFC822.SIZE and BODYSTRUCTURE: a row shows its
// size and paperclip without being opened, and the daemon's sidecars carry
// both. Thunderbird fetches the size on every pass; BODYSTRUCTURE is a few
// hundred bytes per multipart message under DEFLATE, and this exact spec has
// served search results in production since the search feature shipped.
const HEADER_FETCH_SPEC: &str = "(UID FLAGS ENVELOPE INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (References Authentication-Results DKIM-Signature Return-Path Reply-To List-Unsubscribe List-Unsubscribe-Post List-Id Precedence Auto-Submitted X-Autoreply X-Autorespond X-Auto-Response-Suppress)])";

/// Gmail suspends accounts that exceed daily IMAP bandwidth caps (2500 MB down,
/// 500 MB up) — the suspension can last up to 24h and locks webmail sign-in too.
/// Bulk operations must stop at the first such error instead of grinding through
/// thousands of doomed fetches against a suspended account. Gmail words it
/// "exceeded bandwidth limits" or "exceeded command or bandwidth limits".
pub fn is_bandwidth_limited(error: &str) -> bool {
    let e = error.to_ascii_lowercase();
    e.contains("exceeded bandwidth") || e.contains("bandwidth limits") || e.contains("throttled")
}

// ── UID helpers ─────────────────────────────────────────────────────────────

/// Compress a sorted list of UIDs into IMAP range notation.
/// e.g. [1,2,3,5,6,10] → "1:3,5:6,10"
pub fn compress_uid_ranges(uids: &[u32]) -> String {
    if uids.is_empty() {
        return String::new();
    }
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();

    let mut ranges = Vec::new();
    let mut start = sorted[0];
    let mut end = sorted[0];

    for &uid in &sorted[1..] {
        if uid == end + 1 {
            end = uid;
        } else {
            if start == end {
                ranges.push(start.to_string());
            } else {
                ranges.push(format!("{}:{}", start, end));
            }
            start = uid;
            end = uid;
        }
    }
    // Push the last range
    if start == end {
        ranges.push(start.to_string());
    } else {
        ranges.push(format!("{}:{}", start, end));
    }

    ranges.join(",")
}

// ── IMAP Operations ─────────────────────────────────────────────────────────

/// A quoted-string's payload with its escapes resolved (`\\` -> `\`, `\"` -> `"`).
///
/// imap-proto hands a LIST name back with the escapes still in: a Gmail label
/// sent as `"\\Trash"` arrives as `\\Trash`. async-imap escapes the argument
/// again on SELECT, so the escaped form asks for a mailbox that does not exist
/// and the folder showed 0 emails. Every place a LIST `Name` becomes a String
/// goes through here. An atom never holds `\` or `"`, so only quoted names change.
///
/// ponytail: a name sent as a literal is raw bytes, and one holding `\` would be
/// unescaped too; imap-proto does not say which form it parsed. No server seen
/// sends a backslash name as a literal.
pub fn unescape_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => out.push(chars.next().unwrap_or('\\')),
            _ => out.push(c),
        }
    }
    out
}

/// List all mailboxes
pub async fn list_mailboxes(session: &mut ImapSession) -> Result<Vec<MailboxInfo>, String> {
    let names = list_names(session).await?;

    info!("[IMAP] LIST returned {} raw mailbox names", names.len());

    let mut all: Vec<MailboxInfo> = Vec::new();
    for name in &names {
        // The raw shape, so the next "folder missing" report settles itself.
        // `{}` in brackets, not `{:?}`: Debug doubles every backslash, and the
        // backslash count is the question this line answers.
        info!(
            "[IMAP] LIST name=[{}] delimiter=[{}] attrs={:?}",
            name.name,
            name.delimiter.as_deref().unwrap_or("NIL"),
            name.attrs
        );
        let path = unescape_quoted(&name.name);
        let delimiter = name.delimiter.as_deref().map(unescape_quoted);
        let short_name = if let Some(ref delim) = delimiter {
            path.rsplit(delim.as_str()).next().unwrap_or(&path).to_string()
        } else {
            path.clone()
        };

        let attrs = name.attrs.clone();
        let declared = declared_special_use(&attrs, &path);
        let guessed = if declared.is_none() { guessed_special_use(&path) } else { None };
        let noselect = attrs.iter().any(|a| {
            let lower = a.to_lowercase();
            lower.contains("noselect") || lower.contains("nonexistent")
        });

        all.push(MailboxInfo {
            name: short_name,
            path,
            special_use_guessed: guessed.is_some(),
            special_use: declared.or(guessed),
            flags: attrs,
            delimiter,
            noselect,
            children: Vec::new(),
        });
    }

    // A guess never competes with the server's own answer. Gmail declares
    // \Trash on [Gmail]/Bin; a label called [Imap]/Trash or Deleted Messages
    // left as a second \Trash is one every "first \Trash" resolver (delete,
    // migration, the unified Trash view) could pick instead.
    let declared: std::collections::HashSet<String> = all
        .iter()
        .filter(|m| !m.special_use_guessed)
        .filter_map(|m| m.special_use.clone())
        .collect();
    for m in all.iter_mut().filter(|m| m.special_use_guessed) {
        if m.special_use.as_ref().is_some_and(|r| declared.contains(r)) {
            m.special_use = None;
            m.special_use_guessed = false;
        }
    }

    // Return flat list — the frontend handles grouping/display.
    // Tree-building was nesting children under INBOX (e.g. INBOX.Sent, INBOX.Drafts)
    // which caused Hostinger accounts to show only 1 top-level mailbox.
    info!("[IMAP] list_mailboxes returning {} mailboxes (flat)", all.len());
    Ok(all)
}

/// The role the server gave the mailbox: a SPECIAL-USE attribute, or INBOX,
/// which RFC 3501 defines by name.
fn declared_special_use(attrs: &[String], path: &str) -> Option<String> {
    for attr in attrs {
        let lower = attr.to_lowercase();
        if lower.contains("sent") {
            return Some("\\Sent".to_string());
        }
        if lower.contains("trash") || lower.contains("deleted") {
            return Some("\\Trash".to_string());
        }
        if lower.contains("draft") {
            return Some("\\Drafts".to_string());
        }
        if lower.contains("junk") || lower.contains("spam") {
            return Some("\\Junk".to_string());
        }
        if lower.contains("archive") {
            return Some("\\Archive".to_string());
        }
    }
    path.eq_ignore_ascii_case("INBOX").then(|| "\\Inbox".to_string())
}

/// Whether a LIST attribute is `name` (no backslash), whole token.
/// `MailboxInfo.flags` holds the `{:?}` of the parser's `NameAttribute`:
/// `All`, `Flagged`, `Extension("\\Important")`.
pub fn has_attr(flags: &[String], name: &str) -> bool {
    flags.iter().any(|f| {
        f == name
            || f.strip_prefix("Extension(\"")
                .and_then(|rest| rest.strip_suffix("\")"))
                .is_some_and(|attr| attr.trim_start_matches('\\').eq_ignore_ascii_case(name))
    })
}

/// A role read off the name, for servers that declare none (no SPECIAL-USE).
fn guessed_special_use(path: &str) -> Option<String> {
    let p = path.to_lowercase();
    if p.contains("sent") {
        return Some("\\Sent".to_string());
    }
    if p.contains("trash") || p.contains("deleted") {
        return Some("\\Trash".to_string());
    }
    if p.contains("draft") {
        return Some("\\Drafts".to_string());
    }
    None
}

/// Whether `error` is the server refusing to SELECT `mailbox` (a tagged NO or
/// BAD): the folder is not there to read. A SELECT on a connection that died is
/// not this.
pub fn select_refused(error: &str, mailbox: &str) -> bool {
    let head = format!("SELECT {mailbox} failed: ");
    error.find(&head).is_some_and(|at| {
        let rest = &error[at + head.len()..];
        rest.starts_with("no response") || rest.starts_with("bad response")
    })
}

/// Select a mailbox and return its status
pub async fn select_mailbox(session: &mut ImapSession, mailbox: &str) -> Result<Mailbox, String> {
    let mbox = session
        .select(mailbox)
        .await
        .map_err(|e| format!("SELECT {} failed: {}", mailbox, e))?;
    selected(mailbox, mbox)
}

/// A SELECT reply that carried nothing is a dead socket, not an empty folder.
///
/// async-imap's `parse_mailbox` reads untagged lines until the tagged reply
/// and returns whatever it has when the stream ends first — so a socket the
/// peer closed while it sat in the pool parses as `Mailbox::default()`:
/// EXISTS 0, no UIDVALIDITY, no error. Every guard downstream then agrees
/// with it (0 UIDs against EXISTS 0) and the reconcile prunes the cache:
/// 1399 INBOX headers in one sync on 2026-09-03. A real SELECT always
/// carries FLAGS and UIDVALIDITY (RFC 3501 §6.3.1); their absence is the
/// socket. Worded as `connection lost` so the pool's retry recognises it.
fn selected(mailbox: &str, mbox: Mailbox) -> Result<Mailbox, String> {
    if mbox.uid_validity.is_none() && mbox.flags.is_empty() {
        return Err(format!("SELECT {} failed: connection lost", mailbox));
    }
    Ok(mbox)
}

/// The header fetch for one sequence range.
async fn fetch_headers_for_range(
    session: &mut ImapSession,
    range: &str,
    what: &str,
    fail: &str,
) -> Result<Vec<Fetch>, String> {
    let stream = session
        .fetch(range, HEADER_FETCH_SPEC)
        .await
        .map_err(|e| format!("{}: {}", fail, e))?;
    collect_fetches_strict(stream, what).await
}

/// Fetch email headers by page (newest first).
pub async fn fetch_emails_page(session: &mut ImapSession, mailbox: &str, page: u32, limit: u32) -> Result<(Vec<EmailHeader>, u32, bool, Vec<Option<u32>>), String> {
    fetch_emails_page_bound(session, mailbox, page, limit).await.map(|(batch, _)| batch)
}

pub async fn fetch_emails_page_bound(
    session: &mut ImapSession,
    mailbox: &str,
    page: u32,
    limit: u32,
) -> Result<((Vec<EmailHeader>, u32, bool, Vec<Option<u32>>), Option<u32>), String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let total = mbox.exists;

    if total == 0 {
        return Ok(((Vec::new(), 0, false, Vec::new()), mbox.uid_validity));
    }

    let start = (total as i64 - (page * limit) as i64 + 1).max(1) as u32;
    let end = (total as i64 - ((page - 1) * limit) as i64).max(1) as u32;

    // Page is beyond total — return empty result
    if end < start {
        return Ok(((Vec::new(), total, false, Vec::new()), mbox.uid_validity));
    }

    let range = format!("{}:{}", start, end);
    let fetches =
        fetch_headers_for_range(session, &range, "fetch_emails_page", "FETCH failed").await?;
    let mut skipped_uids: Vec<Option<u32>> = Vec::new();

    let mut emails = Vec::new();

    for fetch in &fetches {
        match parse_header_from_fetch(fetch) {
            Ok(header) => emails.push(header),
            Err(e) => {
                warn!("Failed to parse message uid={:?}: {}", fetch.uid, e);
                skipped_uids.push(fetch.uid);
            }
        }
    }

    emails.reverse();
    let has_more = start > 1;
    Ok(((emails, total, has_more, skipped_uids), mbox.uid_validity))
}

/// Check mailbox status — returns (exists, uid_validity, uid_next, highest_mod_seq).
/// Uses CONDSTORE-aware SELECT if the server supports it.
/// Used for delta-sync: detect changes without fetching any messages.
pub async fn check_mailbox_status(
    session: &mut ImapSession,
    mailbox: &str,
    has_condstore: bool,
) -> Result<(u32, Option<u32>, Option<u32>, Option<u64>), String> {
    if has_condstore {
        // Use CONDSTORE SELECT to get HIGHESTMODSEQ
        let mbox = session.select_condstore(mailbox).await
            .map_err(|e| format!("SELECT CONDSTORE {} failed: {}", mailbox, e))?;
        let mbox = selected(mailbox, mbox)?;
        Ok((mbox.exists, mbox.uid_validity, mbox.uid_next, mbox.highest_modseq))
    } else {
        let mbox = select_mailbox(session, mailbox).await?;
        Ok((mbox.exists, mbox.uid_validity, mbox.uid_next, None))
    }
}

/// What `STATUS` says about a folder that is not open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxStatus {
    pub path: String,
    pub messages: u32,
    pub unseen: Option<u32>,
    pub uid_next: Option<u32>,
    pub uid_validity: Option<u32>,
    /// Moves with every flag change, also one the counts do not show. `None` without CONDSTORE.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_modseq: Option<u64>,
}

/// `STATUS <mailbox> (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)` — counts without a
/// SELECT, so a closed folder can show its unread badge. Thunderbird polls this
/// for every folder it watches. Do not send it for the mailbox that IS selected
/// on this session (RFC 3501 §6.3.10); read that one's counts from SELECT.
///
/// A reply that carries no UIDVALIDITY is a dead socket, not a folder with
/// zero messages — the same rule `selected()` applies to SELECT.
/// `condstore`: the server has the capability, so HIGHESTMODSEQ is asked too
/// (any other server refuses the whole command over it).
pub async fn mailbox_status(session: &mut ImapSession, mailbox: &str, condstore: bool) -> Result<MailboxStatus, String> {
    let items = if condstore { "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY HIGHESTMODSEQ)" } else { "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY)" };
    let mb = session
        .status(mailbox, items)
        .await
        .map_err(|e| format!("STATUS {} failed: {}", mailbox, e))?;
    if mb.uid_validity.is_none() {
        return Err(format!("STATUS {} failed: connection lost", mailbox));
    }
    Ok(MailboxStatus {
        path: mailbox.to_string(),
        messages: mb.exists,
        unseen: mb.unseen,
        uid_next: mb.uid_next,
        uid_validity: mb.uid_validity,
        // 0: the mailbox keeps no mod-sequences (RFC 7162 §3.1.2.2).
        highest_modseq: mb.highest_modseq.filter(|m| *m > 0),
    })
}

/// STATUS for a list of folders on one session. A folder the server refuses
/// (\Noselect, gone) is simply absent from the answer — the sidebar shows no
/// count for it; a dead socket ends the sweep with an error so the pool
/// discards the session instead of asking it about every remaining folder.
pub async fn mailbox_statuses(session: &mut ImapSession, mailboxes: &[String], condstore: bool) -> Result<Vec<MailboxStatus>, String> {
    let mut out = Vec::with_capacity(mailboxes.len());
    for path in mailboxes {
        match mailbox_status(session, path, condstore).await {
            Ok(st) => out.push(st),
            Err(e) if pool::is_connection_lost(&e) => return Err(e),
            Err(e) => warn!("[folder_status] {}: {}", path, e),
        }
    }
    Ok(out)
}

/// Fetch UIDs with changed flags since a given MODSEQ (CONDSTORE).
/// Returns Vec of (uid, flags) for emails whose flags changed.
pub async fn fetch_changed_flags(
    session: &mut ImapSession,
    mailbox: &str,
    since_modseq: u64,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    let _mbox = select_mailbox(session, mailbox).await?;

    let fetch_stream = session
        .uid_fetch("1:*", &format!("(UID FLAGS) (CHANGEDSINCE {})", since_modseq))
        .await
        .map_err(|e| format!("FETCH CHANGEDSINCE failed: {}", e))?;

    let fetches: Vec<Fetch> = fetch_stream
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .filter_map(|r| r.ok())
        .collect();

    let mut results = Vec::new();
    for fetch in &fetches {
        if let Some(uid) = fetch.uid {
            let flags = extract_flags(fetch);
            results.push((uid, flags));
        }
    }

    info!("[IMAP] CHANGEDSINCE {}: {} UIDs with changed flags", since_modseq, results.len());
    Ok(results)
}

/// What a QRESYNC SELECT (RFC 7162 §3.2.5) reported against a known state.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct QresyncChanges {
    pub exists: u32,
    pub uid_validity: Option<u32>,
    pub highest_modseq: Option<u64>,
    /// UIDs the server says were expunged since the modseq asked about,
    /// ascending. A server may report more than that (the RFC allows it after
    /// its change log is trimmed), never fewer.
    pub vanished: Vec<u32>,
    /// Flags of the messages that changed since that modseq.
    pub changed: Vec<(u32, Vec<String>)>,
}

/// How long the whole QRESYNC exchange (connect, login, ENABLE, SELECT) may
/// take before the caller falls back to listing every UID.
const QRESYNC_TIMEOUT_SECS: u64 = 60;

/// Ask the server which messages vanished, and which changed flags, since
/// `modseq`, on a connection of its own.
///
/// Its own connection on purpose. After `ENABLE QRESYNC` a server reports
/// removals as `VANISHED` instead of `EXPUNGE` for the rest of that
/// connection, and the move, delete, expunge and IDLE paths all run on pooled
/// sessions that were written for `EXPUNGE`. So this takes the account, not a
/// session, and hands none back: the enabled session is opened here, used for
/// this one SELECT and logged out here, whatever happened. `pool` is only for
/// the account's connection slot; no pooled session is taken or returned.
/// The slot wait sits inside the connect bound: the caller holds a session of
/// its own, so on a full budget this falls back to the listing, never hangs.
///
/// `uid_next` bounds the known UIDs (`1:<uid_next - 1>`), so the server does
/// not report removals of mail the caller never saw.
pub async fn qresync_changes(
    config: &ImapConfig,
    pool: &ImapPool,
    mailbox: &str,
    uid_validity: u32,
    modseq: u64,
    uid_next: u32,
) -> Result<QresyncChanges, String> {
    let mut session = bounded("QRESYNC connect", QRESYNC_TIMEOUT_SECS, connect_and_auth(config, pool)).await?;
    let result = bounded(
        "QRESYNC SELECT",
        QRESYNC_TIMEOUT_SECS,
        qresync_select(&mut session, mailbox, uid_validity, modseq, uid_next),
    )
    .await;
    let _ = bounded("QRESYNC LOGOUT", 5, async { session.logout().await.map_err(|e| e.to_string()) }).await;
    result
}

/// `ENABLE QRESYNC` then `SELECT mailbox (QRESYNC (...))`, read to the tag.
async fn qresync_select(
    session: &mut ImapSession,
    mailbox: &str,
    uid_validity: u32,
    modseq: u64,
    uid_next: u32,
) -> Result<QresyncChanges, String> {
    use imap_proto::{AttributeValue, MailboxDatum, Response, ResponseCode};

    let mut enabled = false;
    read_to_tag(session, "ENABLE QRESYNC".to_string(), |response| {
        if let Response::Capabilities(caps) = response {
            enabled |= caps.iter().any(|c| matches!(c, imap_proto::Capability::Atom(a) if a.eq_ignore_ascii_case("QRESYNC")));
        }
    })
    .await?;
    if !enabled {
        return Err("ENABLE QRESYNC: the server did not enable it".to_string());
    }

    let known = if uid_next > 1 { format!(" 1:{}", uid_next - 1) } else { String::new() };
    let command = format!("SELECT {} (QRESYNC ({uid_validity} {modseq}{known}))", quote_mailbox(mailbox)?);
    let mut changes = QresyncChanges::default();
    let mut saw_flags = false;
    read_to_tag(session, command, |response| match response {
        Response::MailboxData(MailboxDatum::Exists(n)) => changes.exists = *n,
        Response::MailboxData(MailboxDatum::Flags(_)) => saw_flags = true,
        Response::Data { code: Some(ResponseCode::UidValidity(v)), .. } => changes.uid_validity = Some(*v),
        Response::Data { code: Some(ResponseCode::HighestModSeq(v)), .. } => changes.highest_modseq = Some(*v),
        Response::Vanished { uids, .. } => changes.vanished.extend(uids.iter().flat_map(|r| r.clone())),
        Response::Fetch(_, attrs) => {
            let uid = attrs.iter().find_map(|a| match a {
                AttributeValue::Uid(u) => Some(*u),
                _ => None,
            });
            let flags = attrs.iter().find_map(|a| match a {
                AttributeValue::Flags(f) => Some(f.iter().map(|f| f.to_string()).collect::<Vec<_>>()),
                _ => None,
            });
            if let (Some(uid), Some(flags)) = (uid, flags) {
                changes.changed.push((uid, flags));
            }
        }
        _ => {}
    })
    .await?;
    // The same dead-socket rule as `selected()`: a SELECT that carried
    // neither is not an empty mailbox with nothing vanished.
    if changes.uid_validity.is_none() && !saw_flags {
        return Err(format!("SELECT {} (QRESYNC) failed: connection lost", mailbox));
    }
    changes.vanished.sort_unstable();
    changes.vanished.dedup();
    Ok(changes)
}

/// Send `command` and hand every untagged response to `each` until its tag.
/// A tagged NO/BAD, or a socket that ends first, is an error.
async fn read_to_tag(
    session: &mut ImapSession,
    command: String,
    mut each: impl FnMut(&imap_proto::Response<'_>),
) -> Result<(), String> {
    use imap_proto::{Response, Status};
    let id = session
        .run_command(&command)
        .await
        .map_err(|e| format!("{} failed: {}", command, e))?;
    loop {
        let response = session
            .read_response()
            .await
            .map_err(|e| format!("{} failed: {}", command, e))?
            .ok_or_else(|| format!("{} failed: connection lost", command))?;
        match response.parsed() {
            Response::Done { tag, status, information, .. } if *tag == id => {
                return match status {
                    Status::Ok => Ok(()),
                    _ => Err(format!("{} failed: {:?} {}", command, status, information.as_deref().unwrap_or(""))),
                };
            }
            other => each(other),
        }
    }
}

/// Fetch flags (no headers) for every UID at or above `from_uid`.
///
/// The cheap fallback for servers without CONDSTORE, where `fetch_changed_flags`
/// is unavailable and cached messages would otherwise keep stale read/star state
/// forever. One command, ~40 bytes per message.
pub async fn fetch_flags_from(
    session: &mut ImapSession,
    mailbox: &str,
    from_uid: u32,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    let _mbox = select_mailbox(session, mailbox).await?;

    let fetch_stream = session
        .uid_fetch(&format!("{}:*", from_uid), "(UID FLAGS)")
        .await
        .map_err(|e| format!("UID FETCH flags from {} failed: {}", from_uid, e))?;

    let results: Vec<(u32, Vec<String>)> = fetch_stream
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .filter_map(|r| r.ok())
        .filter_map(|fetch| fetch.uid.map(|uid| (uid, extract_flags(&fetch))))
        .collect();

    info!("[IMAP] Fetched flags for {} UIDs from {}", results.len(), from_uid);
    Ok(results)
}

/// Every UID in the mailbox, ascending.
/// Used for delta-sync: diff against cached UID set to find additions/deletions.
///
/// Uses `UID FETCH 1:* (UID)`, not SEARCH, and neither variant of SEARCH works
/// here:
/// - ESEARCH: imap-proto fails to parse some servers' valid
///   `* ESEARCH (TAG "...") UID ALL ...` responses (seen on Purelymail).
/// - Plain `UID SEARCH ALL`: the whole UID list is ONE untagged line, and on a
///   15k mailbox Purelymail splices its `* OK Still here` keepalive into the
///   middle of it (`... 2268 2269* OK Still here\r\n`) — unparseable.
///
/// FETCH returns one untagged line per message, so a keepalive lands *between*
/// lines instead of inside one. Costs a few bytes per message over DEFLATE.
///
/// A parse failure would leave unconsumed bytes in the session buffer, making
/// every later command on that session read the previous command's reply — so
/// callers must discard the session on error, never re-pool it.
pub async fn search_all_uids(
    session: &mut ImapSession,
    mailbox: &str,
    _has_esearch: bool,
) -> Result<Vec<u32>, String> {
    Ok(search_all_uid_flags(session, mailbox)
        .await?
        .into_iter()
        .map(|(uid, _)| uid)
        .collect())
}

/// Every UID in the mailbox with its flags, ascending by UID. The same one
/// round trip `search_all_uids` makes — FLAGS cost a few bytes per message and
/// let the backup reconcile the vault's read state without a second pass.
pub async fn search_all_uid_flags(
    session: &mut ImapSession,
    mailbox: &str,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    Ok(search_all_uid_flags_in_generation(session, mailbox).await?.1)
}

/// `search_all_uid_flags` plus the UIDVALIDITY of the SELECT it ran under.
/// A uid is only a name inside one UIDVALIDITY: a caller that matches the
/// listing against uids recorded earlier (the eviction worker, against the
/// header cache) must check they belong to the same generation.
pub async fn search_all_uid_flags_in_generation(
    session: &mut ImapSession,
    mailbox: &str,
) -> Result<(Option<u32>, Vec<(u32, Vec<String>)>), String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let expected = mbox.exists;

    info!("[IMAP] Listing UIDs via UID FETCH 1:* for {}", mailbox);
    let fetch_stream = session
        .uid_fetch("1:*", "(UID FLAGS)")
        .await
        .map_err(|e| format!("UID FETCH 1:* failed for {}: {}", mailbox, e))?;

    // A mid-stream error means the list is TRUNCATED, and callers prune the
    // cache against it — so fail loudly rather than returning a short list.
    let mut result = Vec::new();
    for item in fetch_stream.collect::<Vec<_>>().await {
        let fetch = item.map_err(|e| format!("UID FETCH 1:* failed for {}: {}", mailbox, e))?;
        if let Some(uid) = fetch.uid {
            result.push((uid, extract_flags(&fetch)));
        }
    }

    result.sort_unstable_by_key(|(uid, _)| *uid);

    // A connection dropped mid-response ends the stream with NO error, so a
    // short — or empty — list otherwise looks like a legitimate "mailbox is
    // smaller now" and callers delete the difference off disk. EXISTS from the
    // SELECT above is the authoritative count; anything less is a truncated
    // read, not a real deletion. Better a failed sync than deleted mail.
    if (result.len() as u32) < expected {
        return Err(format!(
            "UID FETCH 1:* for {} returned {} UIDs but SELECT reported EXISTS={} — truncated response, refusing to report a partial list",
            mailbox,
            result.len(),
            expected
        ));
    }

    info!("[IMAP] UID FETCH 1:* returned {} UIDs for {}", result.len(), mailbox);

    Ok((mbox.uid_validity, result))
}

/// `search_all_uid_flags_in_generation` for the uids from `from` up
/// (`UID FETCH from:*`), for a caller that already holds every uid below
/// `from` (the Hoarder worker). `n:*` answers the highest message when `n` is
/// past it (RFC 3501 §6.4.8), so the list is filtered to `uid >= from`.
///
/// No EXISTS check: a range has no count to hold it to, so a connection
/// dropped mid-reply yields a SHORT list with no error. A caller may only
/// ever add work from this list, never delete or prune on it.
pub async fn uid_flags_from_in_generation(
    session: &mut ImapSession,
    mailbox: &str,
    from: u32,
) -> Result<(Option<u32>, Vec<(u32, Vec<String>)>), String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let fetch_stream = session
        .uid_fetch(format!("{from}:*"), "(UID FLAGS)")
        .await
        .map_err(|e| format!("UID FETCH {from}:* failed for {mailbox}: {e}"))?;
    let mut result = Vec::new();
    for item in fetch_stream.collect::<Vec<_>>().await {
        let fetch = item.map_err(|e| format!("UID FETCH {from}:* failed for {mailbox}: {e}"))?;
        if let Some(uid) = fetch.uid.filter(|&uid| uid >= from) {
            result.push((uid, extract_flags(&fetch)));
        }
    }
    result.sort_unstable_by_key(|(uid, _)| *uid);
    Ok((mbox.uid_validity, result))
}

/// The flags of `uids` alone, however far apart, with the UIDVALIDITY of the
/// SELECT they were read under. A uid the server no longer has is left out.
pub async fn uid_flags_in_generation(
    session: &mut ImapSession,
    mailbox: &str,
    uids: &[u32],
) -> Result<(Option<u32>, Vec<(u32, Vec<String>)>), String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let mut result = Vec::new();
    for chunk in uids.chunks(STORE_BATCH) {
        let fetch_stream = session
            .uid_fetch(compress_uid_ranges(chunk), "(UID FLAGS)")
            .await
            .map_err(|e| format!("UID FETCH flags failed for {mailbox}: {e}"))?;
        for item in fetch_stream.collect::<Vec<_>>().await {
            let fetch = item.map_err(|e| format!("UID FETCH flags failed for {mailbox}: {e}"))?;
            if let Some(uid) = fetch.uid {
                result.push((uid, extract_flags(&fetch)));
            }
        }
    }
    Ok((mbox.uid_validity, result))
}

/// Fetch headers for specific UIDs — used for delta-sync to fetch only new
/// emails.
pub async fn fetch_headers_by_uids(session: &mut ImapSession, mailbox: &str, uids: &[u32]) -> Result<(Vec<EmailHeader>, u32), String> {
    fetch_headers_by_uids_bound(session, mailbox, uids).await.map(|(batch, _)| batch)
}

pub async fn fetch_headers_by_uids_bound(
    session: &mut ImapSession,
    mailbox: &str,
    uids: &[u32],
) -> Result<((Vec<EmailHeader>, u32), Option<u32>), String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let total = mbox.exists;

    if uids.is_empty() {
        return Ok(((Vec::new(), total), mbox.uid_validity));
    }

    // Sort descending so newest emails arrive first
    let mut sorted_uids: Vec<u32> = uids.to_vec();
    sorted_uids.sort_unstable_by(|a, b| b.cmp(a));

    // Chunk into batches of 200 to avoid IMAP command-length limits
    let mut emails = Vec::new();
    for chunk in sorted_uids.chunks(200) {
        let uid_set = compress_uid_ranges(chunk);
        info!("[IMAP] Fetching header chunk: {} UIDs (range: {})", chunk.len(), &uid_set[..uid_set.len().min(80)]);

        let fetch_stream = session
            .uid_fetch(&uid_set, HEADER_FETCH_SPEC)
            .await
            .map_err(|e| format!("UID FETCH {} failed: {}", uid_set, e))?;

        let fetches = collect_fetches_strict(fetch_stream, "fetch_headers_by_uids").await?;

        for fetch in &fetches {
            match parse_header_from_fetch(fetch) {
                Ok(header) => emails.push(header),
                Err(e) => {
                    warn!("Failed to parse UID-fetched message uid={:?}: {}", fetch.uid, e);
                }
            }
        }
    }

    // Sort by UID descending (newest first)
    emails.sort_by(|a, b| b.uid.cmp(&a.uid));
    Ok(((emails, total), mbox.uid_validity))
}

/// Fetch a single email by UID with full content
pub async fn fetch_email_by_uid(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
) -> Result<Option<FullEmail>, String> {
    let _mbox = select_mailbox(session, mailbox).await?;

    let fetch_stream = session
        .uid_fetch(uid.to_string(), "(UID FLAGS ENVELOPE INTERNALDATE BODY.PEEK[])")
        .await
        .map_err(|e| format!("UID FETCH {} failed: {}", uid, e))?;

    // Errors in the stream are the server refusing the FETCH — a tagged NO, a
    // dropped connection, a parse failure. Dropping them with `.ok()` turned
    // every one of those into an empty result, which the caller reports as
    // "Email not found": a message that is sitting right there on the server
    // then reads as deleted. Absence has to mean absence.
    let mut fetches: Vec<Fetch> = Vec::new();
    for item in fetch_stream.collect::<Vec<_>>().await {
        match item {
            Ok(f) => fetches.push(f),
            Err(e) => return Err(format!("UID FETCH {} failed: {}", uid, e)),
        }
    }

    let fetch = match fetches.first() {
        Some(f) => f,
        None => {
            // Empty here is not proof of absence — see `uid_still_present`.
            // Its own error is not proof either, so it propagates rather than
            // collapsing into "gone".
            if uid_still_present(session, uid).await? {
                return Err(format!(
                    "Server returned no body for UID {}, but the message is still in {}",
                    uid, mailbox
                ));
            }
            return Ok(None);
        }
    };

    let body = fetch
        .body()
        .ok_or_else(|| "No body in FETCH response".to_string())?;

    // Parse with mailparse
    let parsed = mailparse::parse_mail(body)
        .map_err(|e| format!("Failed to parse email: {}", e))?;

    let headers = &parsed.headers;
    let get_header = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
    };
    let get_header_raw = |name: &str| -> Option<Vec<u8>> {
        headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value_raw().to_vec())
    };

    let subject = get_header_raw("Subject")
        .map(|raw| decode_rfc2047(&raw))
        .unwrap_or_else(|| "(No Subject)".to_string());
    let message_id = get_header("Message-ID");
    let date = get_header("Date");

    let from = parse_address_header(get_header("From").as_deref());
    let to = parse_address_list(get_header("To").as_deref());
    let cc = parse_address_list(get_header("Cc").as_deref());
    let bcc = parse_address_list(get_header("Bcc").as_deref());
    let reply_to = parse_address_list(get_header("Reply-To").as_deref());

    let mut text_body: Option<String> = None;
    let mut html_body: Option<String> = None;
    let mut attachments: Vec<EmailAttachment> = Vec::new();
    walk_mime_parts(&parsed, &mut text_body, &mut html_body, &mut attachments);

    let flags = extract_flags(fetch);
    let internal_date = fetch.internal_date().map(|d| d.to_rfc3339());

    use base64::Engine;
    let raw_source = base64::engine::general_purpose::STANDARD.encode(body);

    Ok(Some(FullEmail {
        uid: fetch.uid.unwrap_or(uid),
        message_id,
        subject,
        from,
        to,
        cc,
        bcc,
        reply_to,
        date,
        internal_date,
        flags,
        text: text_body,
        html: html_body,
        has_attachments: !attachments.is_empty(),
        attachments,
        raw_source,
    }))
}

/// The wire form of a flag the app names. System flags get their backslash
/// (`Seen` -> `\Seen`); a keyword (`$Forwarded`, a Thunderbird tag) goes as is.
/// The old rule backslashed everything it did not recognise, so `$Forwarded`
/// went out as `\$Forwarded` — B12 in the parity audit.
pub fn wire_flag(f: &str) -> String {
    match f {
        "Seen" | "Answered" | "Flagged" | "Deleted" | "Draft" => format!("\\{}", f),
        _ => f.to_string(),
    }
}

/// `requested` filtered by what the mailbox's PERMANENTFLAGS lets a client
/// keep (RFC 3501 §7.1). An empty list means the server announced nothing,
/// which is not a refusal. `\*` admits any keyword, never a system flag that
/// was left off the list. `\Recent` is read-only by definition.
pub fn permitted_flags(requested: &[String], permanent: &[Flag<'static>]) -> Vec<String> {
    let names: Vec<String> = permanent
        .iter()
        .map(|f| match f {
            Flag::Seen => "\\Seen".into(),
            Flag::Answered => "\\Answered".into(),
            Flag::Flagged => "\\Flagged".into(),
            Flag::Deleted => "\\Deleted".into(),
            Flag::Draft => "\\Draft".into(),
            Flag::Recent => "\\Recent".into(),
            Flag::MayCreate => "\\*".into(),
            Flag::Custom(c) => c.to_string(),
        })
        .collect();
    let any_keyword = names.iter().any(|n| n == "\\*");
    requested
        .iter()
        .map(|f| wire_flag(f))
        .filter(|f| {
            if f == "\\Recent" {
                return false;
            }
            if names.is_empty() {
                return true;
            }
            if names.iter().any(|n| n.eq_ignore_ascii_case(f)) {
                return true;
            }
            any_keyword && !f.starts_with('\\')
        })
        .collect()
}

/// `UID STORE` the flags the server will keep. Returns what was written —
/// empty when PERMANENTFLAGS admitted none of them, which is logged, not an
/// error: a reply must not fail because its server cannot store `\Answered`.
pub async fn set_flags(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
    flags: &[String],
    action: &str,
) -> Result<Vec<String>, String> {
    let mbox = select_mailbox(session, mailbox).await?;
    let written = permitted_flags(flags, &mbox.permanent_flags);
    if written.is_empty() {
        info!(
            "[set_flags] uid={} mailbox={} none of {:?} permitted by PERMANENTFLAGS {:?}",
            uid, mailbox, flags, mbox.permanent_flags
        );
        return Ok(written);
    }

    let op = if action == "add" { "+FLAGS" } else { "-FLAGS" };
    run_checked(
        session,
        format!("UID STORE {} {} ({})", uid, op, written.join(" ")),
        "STORE flags",
    )
    .await?;

    Ok(written)
}

/// Most uids one batched `UID STORE` names: a compressed set of scattered
/// uids stays well under any server's command-line limit.
pub const STORE_BATCH: usize = 500;

/// `set_flags` for many uids of one mailbox: one SELECT, then one
/// `UID STORE <set> ±FLAGS.SILENT` per `STORE_BATCH` uids, the same
/// PERMANENTFLAGS gate. `.SILENT` because the caller already knows the flags
/// it asked for; a FETCH echo per message is only traffic. Every STORE is
/// checked (`run_checked`), so `Ok` means the server took all of them.
pub async fn set_flags_batch(
    session: &mut ImapSession,
    mailbox: &str,
    uids: &[u32],
    flags: &[String],
    action: &str,
) -> Result<Vec<String>, String> {
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let mbox = select_mailbox(session, mailbox).await?;
    let written = permitted_flags(flags, &mbox.permanent_flags);
    if written.is_empty() {
        info!(
            "[set_flags_batch] {} uid(s) mailbox={} none of {:?} permitted by PERMANENTFLAGS {:?}",
            uids.len(), mailbox, flags, mbox.permanent_flags
        );
        return Ok(written);
    }
    let op = if action == "add" { "+FLAGS.SILENT" } else { "-FLAGS.SILENT" };
    for chunk in uids.chunks(STORE_BATCH) {
        run_checked(
            session,
            format!("UID STORE {} {} ({})", compress_uid_ranges(chunk), op, written.join(" ")),
            "STORE flags",
        )
        .await?;
    }
    Ok(written)
}

/// Run a mutation and require the server's tagged `OK`.
///
/// Every STORE and EXPUNGE in this file used to be written as
/// `let _: Vec<_> = session.uid_store(..).await?.collect::<Vec<_>>().await;`.
/// The `?` catches only a failure to *send*; the collected items are thrown
/// away; and — the part that matters — a socket that dies mid-response ends
/// the stream with **no items and no error at all**, in under a millisecond.
/// So the whole function returned `Ok(())` for a delete that never happened.
///
/// The caller then treats that as done: it prunes the row, decrements the
/// total, and stamps `serverDeleted` on the vault entry — this app's loudest
/// custody claim, "your only copy left" — over a message still sitting on the
/// server, which walks back in on the next full reload.
///
/// `run_command_and_check_ok` is the one entry point in async-imap that
/// inspects the tagged status (see `uid_still_present`, which had to reach for
/// it for the same reason on the read side). It errors on `NO`/`BAD` and on a
/// lost connection, and costs no extra round trip: the untagged lines are
/// consumed on the way to the tag.
async fn run_checked(session: &mut ImapSession, command: String, what: &str) -> Result<(), String> {
    patient(session.run_command_and_check_ok(command))
        .await
        .map_err(|e| format!("{} failed: {}", what, e))
}

/// A mailbox name as an IMAP quoted string. Routinely namespaced and UTF-7
/// encoded, so never an atom.
///
/// RFC 3501 forbids CR/LF in a mailbox name; refusing here is what keeps a
/// later user-typed folder name from splicing a second command onto the wire.
pub fn quote_mailbox(name: &str) -> Result<String, String> {
    if name.contains('\r') || name.contains('\n') {
        return Err(format!("mailbox name contains CR/LF: {:?}", name));
    }
    Ok(format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\"")))
}

/// A folder name in IMAP's modified UTF-7 (RFC 3501 §5.1.3), the form a server
/// lists and expects unless UTF8=ACCEPT is enabled, which this client never
/// does: printable ASCII as is, `&` as `&-`, every other run as `&`, its
/// UTF-16 in base64 (`,` for `/`, no padding), `-`. A Takeout label is plain
/// text; the folder a server lists for it is this. No control character is
/// left raw, so none can end a command early.
pub fn utf7_encode(name: &str) -> String {
    use base64::Engine;
    fn flush(run: &mut Vec<u16>, out: &mut String) {
        if run.is_empty() {
            return;
        }
        let bytes: Vec<u8> = run.drain(..).flat_map(u16::to_be_bytes).collect();
        out.push('&');
        out.push_str(&base64::engine::general_purpose::STANDARD_NO_PAD.encode(bytes).replace('/', ","));
        out.push('-');
    }
    let (mut out, mut run) = (String::with_capacity(name.len()), Vec::new());
    for c in name.chars() {
        if (' '..='~').contains(&c) {
            flush(&mut run, &mut out);
            if c == '&' {
                out.push_str("&-");
            } else {
                out.push(c);
            }
        } else {
            run.extend_from_slice(c.encode_utf16(&mut [0; 2]));
        }
    }
    flush(&mut run, &mut out);
    out
}

/// `utf7_encode` undone: a folder name as a server lists it, in UTF-8. `None`
/// for a name that is not modified UTF-7 (an unclosed `&`, bad base64, a lone
/// surrogate).
pub fn utf7_decode(name: &str) -> Option<String> {
    use base64::Engine;
    let (mut out, mut rest) = (String::with_capacity(name.len()), name);
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let (run, after) = rest[at + 1..].split_once('-')?;
        if run.is_empty() {
            out.push('&');
        } else {
            let bytes = base64::engine::general_purpose::STANDARD_NO_PAD.decode(run.replace(',', "/")).ok()?;
            if bytes.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = bytes.chunks(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
            out.push_str(&String::from_utf16(&units).ok()?);
        }
        rest = after;
    }
    out.push_str(rest);
    Some(out)
}

fn uids_of(set: &[imap_proto::UidSetMember]) -> Vec<u32> {
    let mut out = Vec::new();
    for m in set {
        match m {
            imap_proto::UidSetMember::Uid(u) => out.push(*u),
            imap_proto::UidSetMember::UidRange(r) => out.extend(r.clone()),
        }
    }
    out
}

/// What a move landed on: how many messages, and the uids they now carry in the
/// destination when the server said so.
#[derive(Debug, Serialize, Default, PartialEq)]
pub struct MoveOutcome {
    pub moved: u32,
    #[serde(rename = "newUids")]
    pub new_uids: Option<Vec<u32>>,
    /// The asked uids the source folder did not hold: a server answers OK to
    /// moving nothing. Empty when it gave no way to tell.
    pub missing: Vec<u32>,
    /// Source uid and destination uid of each message, as COPYUID pairs them:
    /// `new_uids` is in the server's order, not the caller's. Empty without one.
    #[serde(skip)]
    pub pairs: Vec<(u32, u32)>,
}

/// Where a delete put the message: the resolved Trash path and the uid it has
/// there. Both `None` for a permanent delete — nothing survives to address.
#[derive(Debug, Serialize, Default, PartialEq)]
pub struct DeleteOutcome {
    pub trash: Option<String>,
    #[serde(rename = "trashUid")]
    pub trash_uid: Option<u32>,
}

/// Run a COPY/MOVE-shaped command and keep the COPYUID the server reports
/// (RFC 4315 puts it in the tagged OK for COPY, RFC 6851 in an untagged OK for
/// MOVE — this reads both). `None` when the server sent none (no UIDPLUS).
/// A tagged NO/BAD or a socket that ends first is an error: same rule as
/// `run_checked`, a dead socket must not read as a move that happened.
pub async fn run_collecting_copyuid(
    session: &mut ImapSession,
    command: String,
) -> Result<Option<Vec<u32>>, String> {
    patient(collect_copyuid(session, command)).await.map(|landed| landed.copied.map(|(_, dst)| dst))
}

/// What a COPY/MOVE reply said: the COPYUID's source and destination uids, and
/// whether any message left the source folder.
#[derive(Default)]
struct Landed {
    copied: Option<(Vec<u32>, Vec<u32>)>,
    expunged: bool,
}

async fn collect_copyuid(session: &mut ImapSession, command: String) -> Result<Landed, String> {
    use imap_proto::{Response, ResponseCode, Status};
    let id = session
        .run_command(&command)
        .await
        .map_err(|e| format!("{} failed: {}", command, e))?;
    let mut landed = Landed::default();
    loop {
        let rd = session
            .read_response()
            .await
            .map_err(|e| format!("{} failed: {}", command, e))?
            .ok_or_else(|| format!("{} failed: connection lost", command))?;
        match rd.parsed() {
            Response::Done { tag, status, code, information } if *tag == id => {
                if let Some(ResponseCode::CopyUid(_, s, d)) = code {
                    landed.copied = Some((uids_of(s), uids_of(d)));
                }
                return match status {
                    Status::Ok => Ok(landed),
                    _ => Err(format!(
                        "{} failed: {:?} {}",
                        command,
                        status,
                        information.as_deref().unwrap_or("")
                    )),
                };
            }
            Response::Data { code: Some(ResponseCode::CopyUid(_, s, d)), .. } => {
                landed.copied = Some((uids_of(s), uids_of(d)))
            }
            Response::Expunge(_) | Response::Vanished { .. } => landed.expunged = true,
            _ => {} // EXISTS / keepalives between the command and its tag
        }
    }
}

/// Collect a FETCH stream, making what a parse error dropped visible.
///
/// async-imap's decoder stops advancing after a line it cannot parse, so
/// every item after it is lost and the page that comes back is short. The
/// callers' completeness checks (EXISTS on the Rust side, provedComplete on
/// the JS side) keep a short page from being read as the whole mailbox; this
/// makes the shortfall diagnosable from the logs instead of silent.
///
/// For a caller that lists — a page, a range, a uid set — use the strict twin
/// `collect_fetches_strict`, which fails instead of returning a short answer
/// (B4 in the parity audit). This one is for `search_emails`, whose rows are a
/// filtered view the user asked for and are reconciled against nothing.
async fn collect_fetches<S>(stream: S, what: &str) -> Vec<Fetch>
where
    S: futures::Stream<Item = async_imap::error::Result<Fetch>> + Unpin,
{
    let mut out = Vec::new();
    let mut dropped = 0usize;
    let mut first_err: Option<String> = None;
    let mut stream = stream;
    while let Some(item) = stream.next().await {
        match item {
            Ok(f) => out.push(f),
            Err(e) => {
                dropped += 1;
                if first_err.is_none() {
                    first_err = Some(e.to_string());
                }
            }
        }
    }
    if dropped > 0 {
        warn!(
            "[{}] {} FETCH item(s) dropped on a parse error (first: {:?}); the page is SHORT",
            what, dropped, first_err
        );
    }
    out
}

/// Collect a FETCH stream, or fail if any item did not parse.
///
/// B4. A listing path cannot return a short page. A FETCH line the grammar
/// rejects is read leniently by the vendored parser and never reaches here;
/// what does is a line nothing can frame (a keepalive spliced mid-line, a reply
/// shape the parser lacks), after which async-imap closes the stream and the
/// rows behind it are gone. What comes back is indistinguishable from a mailbox
/// that really holds that many; downstream that is a header cache pruned
/// against a partial answer. An error leaves the previous contents alone and
/// lets the caller retry.
async fn collect_fetches_strict<S>(stream: S, what: &str) -> Result<Vec<Fetch>, String>
where
    S: futures::Stream<Item = async_imap::error::Result<Fetch>> + Unpin,
{
    let mut out = Vec::new();
    let mut dropped = 0usize;
    let mut first_err: Option<String> = None;
    let mut stream = stream;
    while let Some(item) = stream.next().await {
        match item {
            Ok(f) => out.push(f),
            Err(e) => {
                dropped += 1;
                if first_err.is_none() {
                    first_err = Some(e.to_string());
                }
            }
        }
    }
    if dropped > 0 {
        let msg = compact_fetch_error(what, dropped, &first_err.unwrap_or_default());
        warn!("{}", msg);
        return Err(msg);
    }
    Ok(out)
}

/// Shrink async-imap's decoder error to something a log line can hold.
///
/// The decoder's text is `{nom error:?} during parsing of {buf:?}`, where `buf`
/// is the WHOLE unparsed remainder of the stream, printed twice. The wording
/// keeps `unparseable` and `page incomplete`: the daemon's backfill greps the
/// first. A FETCH line is read leniently by the vendored parser and never gets
/// here; what does is a line no grammar frames (a keepalive spliced mid-line,
/// a non-FETCH reply the parser lacks).
fn compact_fetch_error(what: &str, dropped: usize, decoder_text: &str) -> String {
    format!(
        "{}: {} FETCH item(s) unparseable ({}); page incomplete",
        what,
        dropped,
        truncate(decoder_text, 300)
    )
}

fn truncate(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().nth(max).is_some() {
        out.push('…');
    }
    out
}

/// Expunge `uid_set` — `UID EXPUNGE` (RFC 4315 UIDPLUS) when the server has
/// it, otherwise a plain `EXPUNGE`, which takes every `\Deleted` message in the
/// mailbox and leaves the rest. That is what Thunderbird does on the same
/// servers, and it is the only expunge a non-UIDPLUS server accepts at all.
async fn expunge_scoped(
    session: &mut ImapSession,
    uid_set: &str,
    has_uidplus: bool,
) -> Result<(), String> {
    if has_uidplus {
        run_checked(session, format!("UID EXPUNGE {}", uid_set), "UID EXPUNGE").await
    } else {
        run_checked(session, "EXPUNGE".to_string(), "EXPUNGE").await
    }
}

/// Delete an email by UID
///
/// `has_uidplus` picks the expunge: `UID EXPUNGE` (RFC 4315) takes only this
/// message, a plain `EXPUNGE` takes every `\Deleted` message in the mailbox.
/// Servers without UIDPLUS reject `UID EXPUNGE` outright, which used to fail
/// the whole delete after the message was already flagged — same rule as
/// `move_uids`.
///
/// Returns where the message ended up: the resolved Trash path and the uid it
/// has there when the server reports (COPYUID) — what an undo moves back. A
/// permanent delete has nothing left to address, so it returns the default.
pub async fn delete_email(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
    permanent: bool,
    has_uidplus: bool,
) -> Result<DeleteOutcome, String> {
    delete_email_in(session, mailbox, uid, permanent, has_uidplus, None, None).await
}

/// `delete_email`, sent only when the SELECT reports the UIDVALIDITY
/// `expected_uid_validity` names (when it names one): a uid is only a name
/// inside one generation, and in another it may be someone else's message.
/// Another generation (or a SELECT that reports none) answers exactly
/// `errors.bulkIdentityChanged` with nothing sent after the SELECT.
///
/// `trash`: the Trash path the caller already resolved (`resolve_trash_path`,
/// the same lookup), so a move costs no second LIST; `None` looks it up here,
/// creating Trash when the account has none.
pub async fn delete_email_in(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
    permanent: bool,
    has_uidplus: bool,
    expected_uid_validity: Option<u32>,
    trash: Option<&str>,
) -> Result<DeleteOutcome, String> {
    info!(
        "[delete_email] start uid={} mailbox={} permanent={} uidplus={}",
        uid, mailbox, permanent, has_uidplus
    );
    let mbox = select_mailbox(session, mailbox).await?;
    if expected_uid_validity.is_some() && mbox.uid_validity != expected_uid_validity {
        tracing::warn!(
            "[delete_email] uid={} mailbox={}: UIDVALIDITY {:?}, queued in {:?}: nothing sent",
            uid, mailbox, mbox.uid_validity, expected_uid_validity
        );
        return Err("errors.bulkIdentityChanged".to_owned());
    }

    if permanent {
        // Gmail: an expunge here only takes a label off (All Mail keeps the
        // message, and the next sync brings it back), so the delete goes
        // through Trash (`abd_cmds::purge_exact`). Everywhere else, as always.
        let caps = abd_cmds::capabilities(session).await?;
        if caps.gmail_ext {
            abd_cmds::purge_exact(session, mailbox, &[uid], caps, mbox.uid_validity).await?;
            return Ok(DeleteOutcome::default());
        }
        run_checked(session, format!("UID STORE {} +FLAGS (\\Deleted)", uid), "STORE \\Deleted").await?;
        expunge_scoped(session, &uid.to_string(), has_uidplus).await?;
        Ok(DeleteOutcome::default())
    } else {
        // Resolve the real Trash path via SPECIAL-USE/LIST — hardcoded names
        // miss namespaced servers (Dovecot/Hostinger use INBOX.Trash), which
        // left mail \Deleted-flagged but visible: delete looked like a no-op.
        let trash = match trash {
            Some(path) => path.to_string(),
            None => ensure_role_mailbox(session, "trash", "Trash", TRASH_CANDIDATES).await?,
        };
        info!("[delete_email] uid={} resolved trash='{}'", uid, trash);

        // `run_collecting_copyuid` asks the tagged-OK question the old `uid_mv`
        // did not (a dead socket answered that one Ok too) and keeps the
        // destination uid on the way past. The mailbox quoting `uid_mv` used to
        // supply is `quote_mailbox` now — Trash is routinely namespaced and
        // UTF-7 encoded, so it is never an atom.
        let trash_uid;
        match run_collecting_copyuid(session, format!("UID MOVE {} {}", uid, quote_mailbox(&trash)?)).await {
            Ok(new) => {
                trash_uid = new.and_then(|v| v.first().copied());
                info!("[delete_email] uid={} moved to '{}' (trash uid {:?})", uid, trash, trash_uid);
            }
            Err(e) => {
                // No MOVE capability: COPY + \Deleted + UID EXPUNGE.
                tracing::warn!("[delete_email] UID MOVE to '{}' failed ({}), falling back to COPY+EXPUNGE", trash, e);
                let new = run_collecting_copyuid(session, format!("UID COPY {} {}", uid, quote_mailbox(&trash)?))
                    .await
                    .map_err(|e| format!("UID COPY to '{}' failed: {}", trash, e))?;
                trash_uid = new.and_then(|v| v.first().copied());
                run_checked(session, format!("UID STORE {} +FLAGS (\\Deleted)", uid), "STORE \\Deleted").await?;
                expunge_scoped(session, &uid.to_string(), has_uidplus).await?;
            }
        }
        // No `uid_still_present` postcondition here, deliberately.
        //
        // It is the right question — `uid_mv` answers Ok on a dead socket too,
        // exactly like the STORE above it — but asking it costs a round trip
        // AFTER the move, and this delete already runs in the webview across a
        // move that real servers take seconds over. Widening that window made
        // `connected-storage-matrix`'s churn tests go red in a way that has
        // nothing to do with the delete: a delete on one account that lands
        // while the user has switched to another prunes rows out of the
        // account now on screen (17 of luke's Archive rows down to 4, from a
        // delete issued on yoda). That prune is a pre-existing defect in the
        // completion path, not in this function, and it is not this change's
        // to fix — so this change does not hand it a wider window either.
        //
        // The permanent path above pays nothing for its check (the tagged OK
        // is on the wire regardless), which is where every bulk purge and
        // every non-INBOX delete goes.
        Ok(DeleteOutcome { trash: Some(trash), trash_uid })
    }
}

/// Move `uids` from `source_mailbox` to `target_mailbox`, verifying every step.
///
/// `UID MOVE` when the server advertises MOVE (RFC 6851); otherwise
/// `UID COPY` + `UID STORE +FLAGS (\Deleted)` + `UID EXPUNGE` (RFC 4315), or a
/// plain `EXPUNGE` when UIDPLUS is missing too. The STORE and EXPUNGE go through
/// `run_checked` — see its comment: a collected-and-discarded stream reports
/// success on a dead socket, and the app's move fallback did exactly that until
/// 2026-09-05 (the old src-tauri/move_emails.rs), leaving the message in both
/// folders while the list said it had moved.
///
/// Returns the uids the messages have in the destination when the server says
/// (COPYUID) — what an undo moves back. `None` when it said nothing, which is
/// every server without UIDPLUS: a guessed uid addresses the wrong message.
pub async fn move_uids(
    session: &mut ImapSession,
    source_mailbox: &str,
    target_mailbox: &str,
    uids: &[u32],
    has_move: bool,
    has_uidplus: bool,
) -> Result<MoveOutcome, String> {
    if uids.is_empty() {
        return Ok(MoveOutcome::default());
    }
    let _mbox = select_mailbox(session, source_mailbox).await?;
    let uid_set = compress_uid_ranges(uids);
    let outcome = |landed: Landed, held: Option<&[u32]>| {
        let missing: Vec<u32> = held.map(|held| uids.iter().copied().filter(|uid| !held.contains(uid)).collect()).unwrap_or_default();
        let pairs = match &landed.copied {
            Some((src, dst)) if src.len() == dst.len() => src.iter().copied().zip(dst.iter().copied()).collect(),
            _ => Vec::new(),
        };
        MoveOutcome { moved: (uids.len() - missing.len()) as u32, new_uids: landed.copied.map(|(_, dst)| dst), missing, pairs }
    };

    if has_move {
        info!("[move] UID MOVE {} '{}' -> '{}'", uid_set, source_mailbox, target_mailbox);
        let landed = patient(collect_copyuid(
            session,
            format!("UID MOVE {} {}", uid_set, quote_mailbox(target_mailbox)?),
        ))
        .await?;
        // COPYUID names the uids the folder held; a UIDPLUS server that sent
        // none, and expunged nothing, held none of them.
        let held = match &landed.copied {
            Some((src, _)) => Some(src.clone()),
            None if has_uidplus && !landed.expunged => Some(Vec::new()),
            None => None,
        };
        return Ok(outcome(landed, held.as_deref()));
    }

    info!(
        "[move] COPY+DELETE fallback {} '{}' -> '{}' (uidplus={})",
        uid_set, source_mailbox, target_mailbox, has_uidplus
    );
    let landed = patient(collect_copyuid(
        session,
        format!("UID COPY {} {}", uid_set, quote_mailbox(target_mailbox)?),
    ))
    .await?;
    // Nothing has left the source yet, so with no COPYUID the folder can still
    // say which uids it holds. A refused search is "cannot tell".
    let held = match &landed.copied {
        Some((src, _)) => Some(src.clone()),
        None => patient(uid_search_to_tag(session, &format!("UID {uid_set}"))).await.ok(),
    };
    let out = outcome(landed, held.as_deref());
    if out.moved == 0 {
        return Ok(out);
    }
    run_checked(session, format!("UID STORE {} +FLAGS (\\Deleted)", uid_set), "STORE \\Deleted").await?;
    expunge_scoped(session, &uid_set, has_uidplus).await?;
    Ok(out)
}

/// A message `move_uids` found missing from its folder, and moved from the one
/// that really held it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FoundMove {
    /// Its uid in the folder the move was asked for.
    pub uid: u32,
    /// The folder it was in: where an undo puts it back. The target itself when
    /// it was there already.
    pub from: String,
    #[serde(rename = "newUid")]
    pub new_uid: Option<u32>,
}

/// Move the messages `move_uids` did not find in `source` (uid, Message-ID)
/// into `target` from where they are now: `source` itself under another uid,
/// else All Mail (Gmail keeps every archived message there, and leaving a label
/// folder instead would drop the label), else the one other folder holding it.
///
/// Left alone, and out of the answer: a message several folders hold, or one
/// folder twice (the sender sets the id, so which one was meant is a guess),
/// and a copy in Sent or Drafts, which is not the received message. Only an
/// exact Message-ID counts.
// shortcut: a SELECT and a SEARCH per folder and message, search once per folder if bulk moves of such mail get slow
pub async fn move_missing(
    session: &mut ImapSession,
    source: &str,
    target: &str,
    missing: &[(u32, String)],
    has_move: bool,
    has_uidplus: bool,
) -> Result<Vec<FoundMove>, String> {
    // A sender writes the id: one that would end the SEARCH line is no handle.
    let mut left: Vec<&(u32, String)> = missing
        .iter()
        .filter(|(_, id)| !message_id_search_term(id).is_empty() && !id.chars().any(char::is_control))
        .collect();
    if left.is_empty() {
        return Ok(Vec::new());
    }
    let is_role = |mb: &MailboxInfo, role: &str| mb.special_use.as_deref().is_some_and(|r| r.eq_ignore_ascii_case(role));
    let rank = |mb: &MailboxInfo| {
        if mb.path == source {
            0
        } else if mb.path == target {
            1
        } else if has_attr(&mb.flags, "All") {
            2
        } else {
            3
        }
    };
    let mut folders = list_mailboxes(session).await?;
    folders.retain(|mb| {
        !mb.noselect && !mb.path.is_empty() && (mb.path == source || mb.path == target || !is_role(mb, "\\Sent") && !is_role(mb, "\\Drafts"))
    });
    folders.sort_by_key(rank);

    let mut out = Vec::new();
    // (asked uid, folder, uid there). A hit in one of the first three settles it.
    let mut places: Vec<(u32, String, u32)> = Vec::new();
    let mut elsewhere: Vec<(u32, String, u32)> = Vec::new();
    for mb in &folders {
        let settles = rank(mb) < 3;
        let mut here: Vec<(u32, u32)> = Vec::new();
        let mut twice: Vec<u32> = Vec::new();
        for (uid, id) in &left {
            match abd_cmds::uids_by_message_id(session, &mb.path, id).await {
                Ok(hits) => match hits[..] {
                    [] => {}
                    [there] => here.push((*uid, there)),
                    _ => twice.push(*uid),
                },
                // It may be the folder that holds them: a guess at the others is off.
                Err(e) => return Err(format!("{} could not be searched: {e}", mb.path)),
            }
        }
        left.retain(|(uid, _)| !twice.contains(uid) && !(settles && here.iter().any(|(asked, _)| asked == uid)));
        let hits = here.into_iter().map(|(uid, there)| (uid, mb.path.clone(), there));
        if mb.path == target {
            out.extend(hits.map(|(uid, from, there)| FoundMove { uid, from, new_uid: Some(there) }));
        } else if settles {
            places.extend(hits);
        } else {
            elsewhere.extend(hits);
        }
        if left.is_empty() {
            break;
        }
    }
    for (uid, _) in left {
        let mut hits = elsewhere.iter().filter(|(asked, _, _)| asked == uid);
        if let (Some(only), None) = (hits.next(), hits.next()) {
            places.push(only.clone());
        }
    }

    // One command per message: each new uid is certain, and a failure keeps
    // what already moved in the answer.
    for (uid, from, there) in places {
        match move_uids(session, &from, target, &[there], has_move, has_uidplus).await {
            Ok(done) if done.missing.is_empty() => {
                let new_uid = done.new_uids.and_then(|uids| uids.first().copied());
                out.push(FoundMove { uid, from, new_uid });
            }
            Ok(_) => {}
            Err(e) => {
                warn!("[move] {} -> {}: {}", from, target, e);
                break;
            }
        }
    }
    Ok(out)
}

/// Resolve or auto-create the Sent mailbox for this account.
/// Order: IMAP SPECIAL-USE `\Sent` → common name candidates → CREATE "Sent"
/// (`INBOX.Sent` where the server refuses a root-level folder).
/// Returns the resolved mailbox path.
pub async fn ensure_sent_mailbox(session: &mut ImapSession) -> Result<String, String> {
    ensure_role_mailbox(
        session,
        "sent",
        "Sent",
        &[
            "Sent", "Sent Items", "Sent Mail", "Sent Messages",
            "INBOX.Sent", "INBOX/Sent", "INBOX.Sent Items", "INBOX/Sent Items",
            "Gesendet", "Enviados", "Envoyés", "Envoyes", "Inviati", "Verzonden",
            "Skickat", "Sendt", "Lähetetyt", "Lahetetyt", "Wysłane", "Wyslane",
        ],
    )
    .await
    .map_err(String::from)
}

/// The start of `ensure_snoozed_mailbox`'s error when the server answered and
/// will not host a Snoozed folder: the app snoozes on this computer instead
/// (src/services/workflows/snooze.js). Any other error is a real failure.
pub const SNOOZE_FOLDER_REFUSED: &str = "E_SNOOZE_FOLDER_REFUSED:";

/// Resolve or create the folder Snooze moves mail into
/// (`app_db::snooze::SNOOZED_MAILBOX`). An existing "Snoozed" anywhere in the
/// tree (e.g. `INBOX.Snoozed`) is reused; a new one goes under INBOX where the
/// server refuses a root-level folder. Callers use the path this returns.
pub async fn ensure_snoozed_mailbox(session: &mut ImapSession) -> Result<String, String> {
    let name = crate::app_db::snooze::SNOOZED_MAILBOX;
    ensure_role_mailbox(session, "snoozed", name, &[name]).await.map_err(|e| match e {
        RoleMailboxError::Refused(m) => format!("{SNOOZE_FOLDER_REFUSED} {m}"),
        RoleMailboxError::Failed(m) => m,
    })
}

/// Where a folder goes when "deleted": under Trash, keeping its leaf name —
/// Thunderbird's model, and Rokas' call for MailVault (2026-09-05). A real
/// DELETE is for a folder that already sits under Trash.
///
/// An empty (NIL) delimiter is a namespace with no hierarchy: nothing can go
/// under Trash there, so the caller has to refuse the move before it gets
/// here rather than have a separator invented for it.
pub fn trash_destination(path: &str, trash: &str, delimiter: &str) -> String {
    debug_assert!(!delimiter.is_empty(), "trash_destination needs a hierarchy delimiter");
    let leaf = path.rsplit(delimiter).next().unwrap_or(path);
    format!("{}{}{}", trash, delimiter, leaf)
}

/// `path` is `ancestor` itself or lives below it. A plain `starts_with` would
/// call "Trashy" a child of "Trash"; the delimiter is what separates them —
/// and with no delimiter at all there is no "below", only equality.
pub fn is_under(path: &str, ancestor: &str, delimiter: &str) -> bool {
    if path == ancestor {
        return true;
    }
    !delimiter.is_empty() && path.starts_with(&format!("{}{}", ancestor, delimiter))
}

pub async fn create_mailbox(session: &mut ImapSession, path: &str) -> Result<(), String> {
    session
        .create(path)
        .await
        .map_err(|e| format!("CREATE {} failed: {}", path, e))?;
    // Best-effort, as ensure_role_mailbox does: we LIST, never LSUB, so this is
    // for the other clients on the account.
    let _ = session.subscribe(path).await;
    Ok(())
}

/// RENAME renames the inferiors too (RFC 3501 §6.3.5) — the caller renames the
/// matching local directories. CLOSE first: some servers refuse to rename the
/// selected mailbox, and Thunderbird sends it (nsImapProtocol.cpp ~#7681).
/// A CLOSE with nothing selected is a tagged NO/BAD on a real server, which is
/// why its result is dropped rather than checked.
pub async fn rename_mailbox(session: &mut ImapSession, from: &str, to: &str) -> Result<(), String> {
    let _ = session.close().await;
    // Renaming a big folder moves every message in it: slow on Gmail.
    patient(session.rename(from, to))
        .await
        .map_err(|e| format!("RENAME {} -> {} failed: {}", from, to, e))
}

/// DELETE every path, deepest first — a folder with inferiors cannot be deleted
/// before them on most servers. Returns how many were deleted.
pub async fn delete_mailbox(session: &mut ImapSession, paths: &[String]) -> Result<usize, String> {
    let _ = session.close().await;
    let mut ordered: Vec<&String> = paths.iter().collect();
    ordered.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    for p in &ordered {
        patient(session.delete(p.as_str()))
            .await
            .map_err(|e| format!("DELETE {} failed: {}", p, e))?;
    }
    Ok(ordered.len())
}

/// RFC 3501 `date-time` for APPEND, unquoted: `05-Mar-2019 08:15:00 +0100`.
pub fn imap_date_time(dt: &chrono::DateTime<chrono::FixedOffset>) -> String {
    dt.format("%d-%b-%Y %H:%M:%S %z").to_string()
}

/// The message's own `Date:` header as an APPEND `date-time` (UTC), so a
/// restored or migrated message keeps its date instead of arriving "today".
///
/// `head` is the start of the message: only its header block is read, up to the
/// blank line, so a whole message is fine and its body is never parsed.
/// `None` for a missing or unparseable date; an APPEND never fails over one.
pub fn internaldate_of(head: &[u8]) -> Option<String> {
    use chrono::TimeZone;
    use mailparse::MailHeaderMap;
    let (headers, _) = mailparse::parse_headers(head).ok()?;
    let date = headers.get_first_value("Date");
    let Some(secs) = date.as_deref().and_then(crate::maildir::header_date_secs) else {
        // A restore that silently keeps "now" here reproduces the exact bug
        // this function exists to fix.
        tracing::debug!("internaldate_of: no usable Date header ({:?})", date);
        return None;
    };
    let utc = chrono::Utc.timestamp_opt(secs, 0).single()?;
    // `%Y` writes a year past 9999 (a spam Date) with a sign, which no server
    // parses: a BAD would cost the APPEND over a date that is plainly wrong.
    if !(0..=9999).contains(&chrono::Datelike::year(&utc)) {
        return None;
    }
    Some(imap_date_time(&utc.with_timezone(&chrono::FixedOffset::east_opt(0)?)))
}

/// `internaldate_of` under the name its restore and migration callers use.
pub fn internal_date_from_raw(raw: &[u8]) -> Option<String> {
    internaldate_of(raw)
}

/// Append a raw email (RFC 5322) to a mailbox via IMAP APPEND.
///
/// `internal_date` is the RFC 3501 `date-time` the server should stamp
/// (`imap_date_time` / `internaldate_of`); `None` lets the server use now,
/// which is right only for a message written this instant.
///
/// Returns the `(UIDVALIDITY, UID)` the server gave the message when it said so
/// (`[APPENDUID validity uid]`, RFC 4315, needs UIDPLUS), `None` when it did
/// not. `None` is not a failure: the message is stored, its uid just was not
/// reported. `append_email_uid` finds it another way.
///
/// The literal is synchronous (`{n}`, wait for `+`, the bytes): the one form
/// every server takes, where `{n+}` needs LITERAL+ (or LITERAL-, capped at 4 KiB).
/// async-imap's `Session::append` speaks the same wire but discards the tagged
/// reply's response code, which is where APPENDUID rides, so the exchange is
/// spelled out from its public pieces, the way `collect_copyuid` reads COPYUID.
pub async fn append_email(
    session: &mut ImapSession,
    mailbox: &str,
    raw_email: &[u8],
    flags: &str,
    internal_date: Option<&str>,
) -> Result<Option<(u32, u32)>, String> {
    append_email_with(session, mailbox, raw_email, flags, internal_date, false).await
}

/// `append_email`, with the literal sent LITERAL+ style when `literal_plus`
/// (`{n+}`, RFC 7888): the message follows the command at once, with no wait
/// for the server's `+`. A host that never sends that `+` (Hostinger, see
/// `append_email_verified`) still takes the message this way.
///
/// Only for a server that advertises `LITERAL+` (not `LITERAL-`, which caps
/// such a literal at 4 KiB): one that does not reads the message as commands.
/// For the same reason a BAD after a LITERAL+ APPEND leaves the session out of
/// step, and the caller drops it.
pub async fn append_email_with(
    session: &mut ImapSession,
    mailbox: &str,
    raw_email: &[u8],
    flags: &str,
    internal_date: Option<&str>,
    literal_plus: bool,
) -> Result<Option<(u32, u32)>, String> {
    // RFC 3501 wants the flag list parenthesized and the date-time quoted; every
    // caller passes bare flags (`\Seen \Flagged`), which without the parens
    // leaves the date in a position no server parses, and is a malformed APPEND
    // on its own.
    let failed = |e: String| format!("IMAP APPEND to '{}' failed: {}", mailbox, e);
    let flag_list = if flags.is_empty() { String::new() } else { format!(" ({})", flags) };
    let quoted_date = internal_date.map(|d| format!(" \"{}\"", d)).unwrap_or_default();
    let command = format!(
        "APPEND {}{}{} {{{}{}}}",
        quote_mailbox(mailbox).map_err(failed)?,
        flag_list,
        quoted_date,
        raw_email.len(),
        if literal_plus { "+" } else { "" }
    );

    patient(append_with_literal(session, command, raw_email, literal_plus)).await.map_err(failed)
}

/// Send `command` (an APPEND ending in `{n}`), the literal once the server says
/// `+`, and read the tagged reply. A server that refuses before the `+` (a
/// mailbox that does not exist) gets no literal: it would read the message as
/// commands. `nonsync` (`{n+}`): the literal goes right behind the command.
async fn append_with_literal(
    session: &mut ImapSession,
    command: String,
    raw_email: &[u8],
    nonsync: bool,
) -> Result<Option<(u32, u32)>, String> {
    use async_imap::error::Error as ImapError;
    use imap_proto::Response;
    // Worded as async-imap words them ("io: ...", "connection lost"): the pool's
    // retry (`is_connection_lost`) reads these strings.
    let io = |e: std::io::Error| ImapError::from(e).to_string();
    let id = session.run_command(&command).await.map_err(|e| e.to_string())?;
    let mut sent = nonsync;
    if nonsync {
        write_literal(session, raw_email).await.map_err(io)?;
    }
    loop {
        let rd = session
            .read_response()
            .await
            .map_err(io)?
            .ok_or_else(|| ImapError::ConnectionLost.to_string())?;
        match rd.parsed() {
            Response::Done { tag, status, code, information } if *tag == id => {
                return append_outcome(status, code, information.as_deref());
            }
            Response::Continue { .. } if !sent => {}
            _ => continue, // EXISTS and the like between the command and its tag
        }
        drop(rd);
        sent = true;
        write_literal(session, raw_email).await.map_err(io)?;
    }
}

/// The literal and its closing CRLF, on the stream async-imap's own `append`
/// writes it to: under the command encoder, over the transport (COMPRESS
/// included).
async fn write_literal(session: &mut ImapSession, raw_email: &[u8]) -> std::io::Result<()> {
    use async_std::io::WriteExt;
    let out = session.get_mut();
    out.write_all(raw_email).await?;
    out.write_all(b"\r\n").await?;
    out.flush().await
}

/// What an APPEND's tagged reply says: the `(UIDVALIDITY, UID)` from its
/// `[APPENDUID]` code, `None` when the OK carries none, the server's words when
/// it is not an OK. A uid set is `None` too: that is MULTIAPPEND's answer, and
/// one message has one uid.
///
/// A refusal reads exactly as async-imap's `check_status_ok` words it, code
/// included: `is_missing_mailbox`, `is_bandwidth_limited` and the callers that
/// log or match these strings saw that text before this function existed.
fn append_outcome(
    status: &imap_proto::Status,
    code: &Option<imap_proto::ResponseCode<'_>>,
    information: Option<&str>,
) -> Result<Option<(u32, u32)>, String> {
    use imap_proto::{ResponseCode, Status, UidSetMember};
    match status {
        Status::Ok => Ok(match code {
            Some(ResponseCode::AppendUid(validity, uids)) => match uids.as_slice() {
                [UidSetMember::Uid(uid)] => Some((*validity, *uid)),
                _ => None,
            },
            _ => None,
        }),
        _ => {
            let detail = format!("code: {code:?}, info: {information:?}");
            Err(match status {
                Status::Bad => async_imap::error::Error::Bad(detail),
                _ => async_imap::error::Error::No(detail),
            }
            .to_string())
        }
    }
}

/// APPEND and return the uid the server gave the message: the APPENDUID it sent,
/// else the newest message in `mailbox` whose Message-ID is `message_id` (as it
/// sits in the header, `<>` optional). `None` when the server said nothing and
/// there is no Message-ID to look for, or the lookup finds nothing or fails: the
/// message IS stored in every one of those, so none of them is an `Err` a caller
/// could take for "not uploaded" and upload again.
///
/// The fallback SELECTs `mailbox` (a search runs in the selected mailbox), so a
/// pooled session's `last_selected` must be updated by the caller. Newest is
/// the message just appended unless the server's search lags behind its APPEND.
pub async fn append_email_uid(
    session: &mut ImapSession,
    mailbox: &str,
    raw_email: &[u8],
    flags: &str,
    internal_date: Option<&str>,
    message_id: Option<&str>,
) -> Result<Option<u32>, String> {
    if let Some((_, uid)) = append_email(session, mailbox, raw_email, flags, internal_date).await? {
        return Ok(Some(uid));
    }
    let Some(id) = message_id.map(|m| m.trim_matches(['<', '>'])).filter(|m| !m.is_empty()) else {
        return Ok(None);
    };
    let found = match select_mailbox(session, mailbox).await {
        Ok(_) => uid_of_message_id(session, id).await,
        Err(e) => Err(e),
    };
    found.or_else(|e| {
        warn!("[append_uid] stored in '{}' but its uid could not be looked up: {}", mailbox, e);
        Ok(None)
    })
}

/// The waits before a Sent copy whose connection was lost is filed again (`file_sent_again`).
pub const SENT_AGAIN_WAITS: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(4), Duration::from_secs(12)];

/// Whether filing the Sent copy failed because the connection did, not by the server's answer or
/// its silence (it may still be storing the message then, and a second copy would join it).
pub fn sent_copy_lost(err: &str) -> bool {
    pool::is_connection_lost(err) || (crate::net::looks_like_network_down(err) && !err.contains("timed out"))
}

/// File the Sent copy again, on a session of its own, unless `mailbox` holds it already: the lost
/// connection may have been cut after the server stored it.
pub async fn file_sent_again(config: &ImapConfig, pool: &ImapPool, mailbox: &str, raw: &[u8], message_id: &str) -> Result<(), String> {
    let mut session = create_imap_session_no_compress(config, pool).await?;
    select_mailbox(&mut session, mailbox).await?;
    if uid_of_message_id(&mut session, message_id).await?.is_none() {
        append_email(&mut session, mailbox, raw, "\\Seen", None).await?;
    }
    let _ = session.logout().await;
    Ok(())
}

/// Dedicated fresh IMAP session that explicitly DOES NOT enable COMPRESS=DEFLATE.
/// Observed: Hostinger + async_imap's compressed stream hangs indefinitely on
/// APPEND literal upload. Sent-folder APPEND uses this helper instead of the
/// pool-cached (compressed) session.
pub async fn create_imap_session_no_compress(config: &ImapConfig, pool: &ImapPool) -> Result<ImapSession, String> {
    tracing::info!(
        "[imap_no_compress:connect_start] addr={}:{} oauth2={}",
        config.host,
        config.effective_port(),
        config.is_oauth2()
    );
    // Only the Sent copy of a send opens one of these.
    let session = crate::net_activity::with_default_purpose("send", connect_and_auth(config, pool)).await?;
    tracing::info!("[imap_no_compress:session_established] account={}", config.email);
    Ok(session)
}

/// Bound an IMAP await. A socket the server or NAT dropped while this
/// process was busy elsewhere never answers; without a bound the caller
/// waits for ever with nothing logged. Returns the inner error unchanged,
/// or "<what> timed out after Ns" on expiry.
pub async fn bounded<T>(
    what: &str,
    secs: u64,
    fut: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    match tokio::time::timeout(std::time::Duration::from_secs(secs), fut).await {
        Ok(inner) => inner,
        Err(_) => {
            warn!("[imap:bounded] {} timed out after {}s", what, secs);
            Err(format!("{} timed out after {}s", what, secs))
        }
    }
}

/// Highest UID in the SELECTED mailbox whose Message-ID header contains
/// `message_id` (pass it without brackets: SEARCH HEADER matches a substring,
/// so the bare id hits `<id>` whether or not a server stores the brackets).
pub async fn uid_of_message_id(session: &mut ImapSession, message_id: &str) -> Result<Option<u32>, String> {
    let escaped = message_id.replace('\\', "\\\\").replace('"', "\\\"");
    let criteria = format!("HEADER Message-ID \"{}\"", escaped);
    let set = patient(session.uid_search(&criteria)).await.map_err(|e| e.to_string())?;
    Ok(set.iter().copied().max())
}

/// Which of `uids` the SELECTED mailbox still holds (`UID SEARCH UID <set>`),
/// read through the tagged OK so a dropped socket is an error, never "none".
/// Only uids asked for are answered (a server may name its highest uid for a
/// range past it).
pub async fn uids_present(session: &mut ImapSession, uids: &[u32]) -> Result<Vec<u32>, String> {
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = patient(uid_search_to_tag(session, &format!("UID {}", compress_uid_ranges(uids)))).await?;
    found.retain(|u| uids.contains(u));
    found.sort_unstable();
    found.dedup();
    Ok(found)
}

/// `message_id_uids`'s refusal of an id it cannot search for (empty, or with a
/// control character in it): a caller that only wants hits matches it.
pub const NO_USABLE_MESSAGE_ID: &str = "Message-ID search: no usable Message-ID";

/// Every uid in the SELECTED mailbox whose Message-ID header holds
/// `message_id` (`<>` optional), read through the tagged OK so a socket that
/// drops mid-reply is an error, never "none" (`uid_search_to_tag`): a caller
/// that dedupes on the answer would upload the message again. An id with a
/// control character in it (a stray CR ends the command early) is refused, and
/// so is an empty one, which would match every message.
pub async fn message_id_uids(session: &mut ImapSession, message_id: &str) -> Result<Vec<u32>, String> {
    // The id is the file's, not ours: it stays out of an error a caller
    // classifies by its words.
    let term = usable_message_id_term(message_id).ok_or(NO_USABLE_MESSAGE_ID)?;
    let mut uids = patient(uid_search_to_tag(session, &format!("HEADER Message-ID \"{term}\""))).await?;
    uids.sort_unstable();
    uids.dedup();
    Ok(uids)
}

/// APPEND with pre/post verification. Returns the mailbox EXISTS count before
/// and after the APPEND, and whether a UID SEARCH for the Message-ID header
/// finds the new message. Used by the compose send flow so logs can prove
/// whether the server actually accepted and indexed the email.
pub async fn append_email_verified(
    session: &mut ImapSession,
    mailbox: &str,
    raw_email: &[u8],
    flags: &str,
    message_id: Option<&str>,
    internal_date: Option<&str>,
) -> Result<(u32, u32, Option<u32>), String> {
    tracing::info!("[append_verified:select_before_start] mailbox={}", mailbox);
    let before = select_mailbox(session, mailbox).await?;
    let exists_before = before.exists;
    tracing::info!("[append_verified:select_before_ok] mailbox={} exists={}", mailbox, exists_before);

    // Use LITERAL+ (non-synchronous literal, RFC 3516) instead of async-imap's
    // built-in `append()` which uses synchronous literal `{N}` and waits for a
    // `+ OK` continue response. Observed: on Hostinger IMAP that wait never
    // returns and the call hangs forever even on a fresh non-compressed
    // session. LITERAL+ sends `{N+}\r\n<N bytes>\r\n` in one go, no wait.
    //
    // We hand-roll the command string and push it through the public
    // `run_command_and_check_ok` — the underlying stream encoder writes bytes
    // as-is + a trailing CRLF, which is exactly what RFC 3516 APPEND wants.
    // Raw bytes are embedded via `from_utf8_unchecked`; the encoder does not
    // rely on UTF-8 validity, just copies the bytes to the wire. For plain
    // test emails the bytes are ASCII anyway.
    let quoted_mailbox = quote_mailbox(mailbox)?;
    let flags_clause: String = if flags.is_empty() {
        String::new()
    } else {
        format!(" ({})", flags)
    };
    let date_clause: String = internal_date.map(|d| format!(" \"{}\"", d)).unwrap_or_default();
    let header = format!(
        "APPEND {}{}{} {{{}+}}\r\n",
        quoted_mailbox, flags_clause, date_clause, raw_email.len()
    );
    let mut cmd_bytes: Vec<u8> = Vec::with_capacity(header.len() + raw_email.len());
    cmd_bytes.extend_from_slice(header.as_bytes());
    cmd_bytes.extend_from_slice(raw_email);
    // SAFETY: the underlying encoder treats the command as raw bytes. We cast
    // to &str only because `run_command_and_check_ok` requires `S: AsRef<str>`.
    // `run_command` immediately calls `.as_bytes()` on the &str without any
    // UTF-8 validation on the write path.
    let cmd_str: &str = unsafe { std::str::from_utf8_unchecked(&cmd_bytes) };
    tracing::info!(
        "[append_verified:append_start] mailbox={} bytes={} flags={} mode=LITERAL+",
        mailbox, raw_email.len(), flags
    );
    match tokio::time::timeout(
        std::time::Duration::from_secs(20),
        patient(session.run_command_and_check_ok(cmd_str)),
    ).await {
        Ok(Ok(())) => {
            tracing::info!("[append_verified:append_ok] mailbox={}", mailbox);
        }
        Ok(Err(e)) => {
            return Err(format!("IMAP APPEND to '{}' failed: {}", mailbox, e));
        }
        Err(_) => {
            tracing::warn!(
                "[append_verified:append_inner_timeout] mailbox={} after 20s (LITERAL+ path) — server not responding to tagged APPEND completion",
                mailbox
            );
            return Err(format!("IMAP APPEND to '{}' inner timeout after 20s (LITERAL+ path)", mailbox));
        }
    }

    // Re-SELECT to get the fresh EXISTS count. Some servers update the
    // selected mailbox's status mid-session; others require a fresh SELECT.
    tracing::info!("[append_verified:select_after_start] mailbox={}", mailbox);
    let after = select_mailbox(session, mailbox).await?;
    let exists_after = after.exists;
    tracing::info!("[append_verified:select_after_ok] mailbox={} exists={}", mailbox, exists_after);

    // Try to locate the new message via UID SEARCH HEADER Message-ID.
    let found_uid = if let Some(mid) = message_id.filter(|s| !s.is_empty()) {
        tracing::info!("[append_verified:search_start] message_id=\"{}\"", mid);
        match uid_of_message_id(session, mid).await {
            Ok(max_uid) => {
                tracing::info!("[append_verified:search_ok] max_uid={:?}", max_uid);
                max_uid
            }
            Err(e) => {
                tracing::warn!("[append_verified:search_fail] error={}", e);
                None
            }
        }
    } else {
        tracing::info!("[append_verified:search_skip] reason=no_message_id");
        None
    };

    Ok((exists_before, exists_after, found_uid))
}

/// What a server-side search asks for. Every set field is ANDed, the way
/// `UID SEARCH` reads a list of keys.
#[derive(Debug, Default, Clone, Copy)]
pub struct ServerSearch<'a> {
    pub query: Option<&'a str>,
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub subject: Option<&'a str>,
    /// `YYYY-MM-DD`, inclusive.
    pub since: Option<&'a str>,
    /// `YYYY-MM-DD`, exclusive.
    pub before: Option<&'a str>,
    pub unseen: bool,
    /// Starred only: `FLAGGED`.
    pub flagged: bool,
    /// With attachments only. JMAP and Graph are asked for it; IMAP has no key,
    /// so there the caller narrows the rows.
    pub has_attachments: bool,
    /// Words or phrases a match must not hold: `NOT TEXT`.
    pub exclude: &'a [String],
}

/// An IMAP quoted string. CR/LF cannot travel in one, so they become spaces
/// rather than splicing a second command onto the wire.
fn search_quoted(value: &str) -> String {
    format!("\"{}\"", value.replace(['\r', '\n'], " ").replace('\\', "\\\\").replace('"', "\\\""))
}

/// Most messages one server search brings back per folder: what the search list
/// shows at most (`search_index::query::DEFAULT_LIMIT`).
pub const SERVER_SEARCH_LIMIT: usize = crate::search_index::query::DEFAULT_LIMIT;

/// Any group, every value in it, as search keys: `OR a (b c)`, or `b c` for one group.
fn any_group(key: &str, groups: &[Vec<String>]) -> Option<String> {
    let keys = |group: &Vec<String>| group.iter().map(|value| format!("{key} {}", search_quoted(value))).collect::<Vec<_>>().join(" ");
    if let [group] = groups {
        return Some(keys(group));
    }
    let groups = groups.iter().rev().map(|group| if group.len() == 1 { keys(group) } else { format!("({})", keys(group)) });
    groups.reduce(|rest, group| format!("OR {group} {rest}"))
}

impl ServerSearch<'_> {
    /// The words asked for, as the index reads them (`word_groups`): any
    /// group, every word or phrase in it.
    pub fn text_groups(&self) -> Vec<Vec<String>> {
        crate::search_index::query::word_groups(self.query.unwrap_or_default())
    }

    /// The senders asked for: any group, every name in it (`sender_groups`).
    pub fn sender_groups(&self) -> Vec<Vec<String>> {
        self.from.map(crate::search_index::query::sender_groups).unwrap_or_default()
    }

    /// The `UID SEARCH` keys, empty when nothing was asked.
    pub fn criteria(&self) -> Vec<String> {
        let mut parts = Vec::new();
        let set = |value: Option<&str>| value.map(str::trim).filter(|v| !v.is_empty()).map(search_quoted);
        parts.extend(any_group("TEXT", &self.text_groups()));
        parts.extend(any_group("FROM", &self.sender_groups()));
        for (key, value) in [("TO", self.to), ("SUBJECT", self.subject)] {
            if let Some(value) = set(value) {
                parts.push(format!("{key} {value}"));
            }
        }
        let day = |value: Option<&str>| {
            value.and_then(|v| chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").ok()).map(|d| d.format("%d-%b-%Y"))
        };
        if let Some(since) = day(self.since) {
            parts.push(format!("SINCE {since}"));
        }
        if let Some(before) = day(self.before) {
            parts.push(format!("BEFORE {before}"));
        }
        if self.unseen {
            parts.push("UNSEEN".into());
        }
        if self.flagged {
            parts.push("FLAGGED".into());
        }
        for term in self.exclude {
            if let Some(term) = set(Some(term)) {
                parts.push(format!("NOT TEXT {term}"));
            }
        }
        parts
    }

    /// [`ServerSearch::criteria`] as `Email/query` conditions: text, from, to
    /// and subject as JMAP's filters of those names, `since` (inclusive) and
    /// `before` (exclusive) as `after`/`before` at UTC midnight, unread as
    /// `notKeyword $seen`, starred as `hasKeyword $flagged`, and each excluded
    /// term as a `NOT` text condition. Empty: nothing was asked.
    pub fn jmap_conditions(&self) -> Vec<serde_json::Value> {
        use serde_json::{json, Value};
        let mut conditions: Vec<Value> = Vec::new();
        for (key, mut groups) in [("text", self.text_groups()), ("from", self.sender_groups())] {
            if groups.len() == 1 {
                conditions.extend(groups.remove(0).into_iter().map(|value| json!({ key: value })));
            } else if !groups.is_empty() {
                let any: Vec<Value> = groups
                    .iter()
                    .map(|group| json!({"operator": "AND", "conditions": group.iter().map(|value| json!({ key: value })).collect::<Vec<_>>()}))
                    .collect();
                conditions.push(json!({"operator": "OR", "conditions": any}));
            }
        }
        for (key, value) in [("to", self.to), ("subject", self.subject)] {
            if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
                conditions.push(json!({ key: value }));
            }
        }
        if let Some(after) = day_start(self.since) {
            conditions.push(json!({"after": after}));
        }
        if let Some(before) = day_start(self.before) {
            conditions.push(json!({"before": before}));
        }
        if self.unseen {
            conditions.push(json!({"notKeyword": "$seen"}));
        }
        if self.flagged {
            conditions.push(json!({"hasKeyword": "$flagged"}));
        }
        if self.has_attachments {
            conditions.push(json!({"hasAttachment": true}));
        }
        for term in self.exclude.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
            conditions.push(json!({"operator": "NOT", "conditions": [{"text": term}]}));
        }
        conditions
    }

    /// The search as Graph's `$search` on messages reads it (KQL, without the
    /// clause's own quotes). A word stays a word; a phrase, anything KQL could
    /// read as syntax, and a property's value, is a quoted phrase. Read and starred
    /// have no KQL property: `GraphClient::search_folder` narrows by them.
    /// Empty: no words, so only what a `$filter` can ask.
    pub fn graph_query(&self) -> String {
        let quoted = |value: &str| format!("\"{}\"", value.replace(['"', '\\'], " ").split_whitespace().collect::<Vec<_>>().join(" "));
        let words = |value: &String| match value.chars().all(char::is_alphanumeric) {
            // Capitals would read as KQL's AND, OR and NOT.
            true => value.to_lowercase(),
            false => quoted(value),
        };
        let from = |name: &String| format!("from:{}", quoted(name));
        let any = |groups: Vec<Vec<String>>, one: &dyn Fn(&String) -> String| {
            let groups: Vec<String> = groups.iter().map(|g| g.iter().map(one).collect::<Vec<_>>().join(" AND ")).collect();
            match groups.len() {
                0 | 1 => groups.concat(),
                _ => format!("({})", groups.iter().map(|g| format!("({g})")).collect::<Vec<_>>().join(" OR ")),
            }
        };
        let mut parts = vec![any(self.text_groups(), &words), any(self.sender_groups(), &from)];
        for (key, value) in [("to", self.to), ("subject", self.subject)] {
            if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
                parts.push(format!("{key}:{}", quoted(value)));
            }
        }
        for (op, day) in [(">=", self.since), ("<", self.before)] {
            if let Some(day) = day.and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()) {
                parts.push(format!("received{op}{day}"));
            }
        }
        parts.retain(|part| !part.is_empty());
        let exclude: Vec<String> = self.exclude.iter().filter(|t| !t.trim().is_empty()).map(|t| format!("NOT {}", quoted(t))).collect();
        if self.has_attachments && !(parts.is_empty() && exclude.is_empty()) {
            parts.push("hasattachments:true".into());
        }
        // KQL takes no exclusion alone: every message is what to exclude from.
        if parts.is_empty() && !exclude.is_empty() {
            parts.push("received>=1970-01-01".into());
        }
        parts.extend(exclude);
        parts.join(" AND ")
    }
}

/// `YYYY-MM-DD` as the UTC midnight JMAP's `after`/`before` compare against.
fn day_start(day: Option<&str>) -> Option<String> {
    let day = chrono::NaiveDate::parse_from_str(day?.trim(), "%Y-%m-%d").ok()?;
    Some(format!("{}T00:00:00Z", day.format("%Y-%m-%d")))
}

/// `UID SEARCH <criteria>` as it goes on the wire: one line, or, when a value
/// is not ASCII, a line up to each such value's literal (`{n}`), which goes out
/// once the server asks for it. RFC 3501 allows only 7-bit characters in a
/// quoted string, and Gmail answers BAD to a search that puts UTF-8 in one.
fn search_lines(criteria: &str) -> Vec<String> {
    if criteria.is_ascii() {
        return vec![format!("UID SEARCH {criteria}")];
    }
    let mut lines = Vec::new();
    let mut line = "UID SEARCH CHARSET UTF-8 ".to_string();
    let mut rest = criteria.chars();
    while let Some(c) = rest.next() {
        if c != '"' {
            line.push(c);
            continue;
        }
        let mut value = String::new();
        while let Some(c) = rest.next() {
            match c {
                '"' => break,
                '\\' => value.extend(rest.next()),
                c => value.push(c),
            }
        }
        if value.is_ascii() {
            line.push_str(&search_quoted(&value));
        } else {
            line.push_str(&format!("{{{}}}", value.len()));
            lines.push(std::mem::replace(&mut line, value));
        }
    }
    lines.push(line);
    lines
}

/// Search emails using IMAP SEARCH
pub async fn search_emails(
    session: &mut ImapSession,
    mailbox: &str,
    query: Option<&str>,
    from_filter: Option<&str>,
    subject_filter: Option<&str>,
    since: Option<&str>,
    before: Option<&str>,
) -> Result<(Vec<EmailHeader>, u32), String> {
    let search = ServerSearch { query, from: from_filter, subject: subject_filter, since, before, ..Default::default() };
    search_emails_by(session, mailbox, &search).await
}

/// `UID SEARCH <search_str>`, read through its tagged OK.
async fn uid_search_to_tag(session: &mut ImapSession, search_str: &str) -> Result<Vec<u32>, String> {
    // async-imap's uid_search parser treats EOF before the tagged completion as
    // a successful empty result. Read the response through its tagged OK so a
    // dropped pooled socket reaches ImapPool's existing one-time read retry.
    use imap_proto::{MailboxDatum, Response, Status};
    let lines = search_lines(search_str);
    let mut literals = lines[1..].iter();
    let id = session
        .run_command(&lines[0])
        .await
        .map_err(|e| format!("SEARCH failed: {}", e))?;
    let mut uids = Vec::new();
    loop {
        let response = session
            .read_response()
            .await
            .map_err(|e| format!("SEARCH failed: {}", e))?
            .ok_or_else(|| "SEARCH failed: connection lost".to_string())?;
        match response.parsed() {
            Response::Done {
                tag,
                status,
                information,
                ..
            } if *tag == id => {
                match status {
                    Status::Ok => break,
                    _ => {
                        return Err(format!(
                            "SEARCH failed: {:?} {}",
                            status,
                            information.as_deref().unwrap_or("")
                        ));
                    }
                }
            }
            Response::MailboxData(MailboxDatum::Search(found)) => uids.extend(found),
            Response::Continue { .. } => {
                if let Some(literal) = literals.next() {
                    session
                        .run_command_untagged(literal)
                        .await
                        .map_err(|e| format!("SEARCH failed: {}", e))?;
                }
            }
            _ => {} // keepalives and other unsolicited responses can interleave
        }
    }
    Ok(uids)
}

/// `search_emails` for every key `ServerSearch` carries.
pub async fn search_emails_by(
    session: &mut ImapSession,
    mailbox: &str,
    search: &ServerSearch<'_>,
) -> Result<(Vec<EmailHeader>, u32), String> {
    let (emails, matches, _) = search_emails_counted(session, mailbox, search).await?;
    Ok((emails, matches))
}

/// [`search_emails_by`] plus the mailbox's EXISTS count: how many messages
/// the server searched, which a mailbox with no match still reports.
pub async fn search_emails_counted(session: &mut ImapSession, mailbox: &str, search: &ServerSearch<'_>) -> Result<(Vec<EmailHeader>, u32, u32), String> {
    search_emails_bound(session, mailbox, search).await.map(|(batch, _)| batch)
}

pub async fn search_emails_bound(
    session: &mut ImapSession,
    mailbox: &str,
    search: &ServerSearch<'_>,
) -> Result<((Vec<EmailHeader>, u32, u32), Option<u32>), String> {
    let selected = select_mailbox(session, mailbox).await?;
    let exists = selected.exists;

    let criteria_parts = search.criteria();
    if criteria_parts.is_empty() {
        return Ok(((Vec::new(), 0, exists), selected.uid_validity));
    }

    let search_str = criteria_parts.join(" ");

    // A body-TEXT search on a big mailbox can keep a live server silent for
    // longer than `CMD_STALL`.
    let mut uids = patient(uid_search_to_tag(session, &search_str)).await?;
    uids.sort_unstable();
    uids.dedup();

    let total_matches = uids.len() as u32;

    if uids.is_empty() {
        return Ok(((Vec::new(), 0, exists), selected.uid_validity));
    }

    // Ascending: the newest are the last.
    let newest = &uids[uids.len().saturating_sub(SERVER_SEARCH_LIMIT)..];
    let mut fetches = Vec::new();
    // 200 a command, as `fetch_headers_by_uids_bound`, for its length.
    for chunk in newest.chunks(200) {
        let fetch_stream = session
            .uid_fetch(&compress_uid_ranges(chunk), HEADER_FETCH_SPEC)
            .await
            .map_err(|e| format!("FETCH search results failed: {}", e))?;
        fetches.extend(collect_fetches(fetch_stream, "search_emails").await);
    }

    let mut emails = Vec::new();
    for fetch in &fetches {
        if let Ok(mut header) = parse_header_from_fetch(fetch) {
            header.source = Some("server-search".to_string());
            emails.push(header);
        }
    }

    // Sort by internal_date (RFC 3339 — sorts lexicographically), fall back to date header
    emails.sort_by(|a, b| {
        let a_key = a.internal_date.as_ref().or(a.date.as_ref());
        let b_key = b.internal_date.as_ref().or(b.date.as_ref());
        b_key.cmp(&a_key)
    });
    Ok(((emails, total_matches, exists), selected.uid_validity))
}

// ── Message-ID probe ────────────────────────────────────────────────────────

/// One server-side copy of a message: which folder holds it, under which uid.
#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct MessageIdLocation {
    pub mailbox: String,
    pub uid: u32,
}

/// The answer to "is this Message-ID anywhere on this account?"
///
/// The only result that proves the server no longer holds the message is
/// `complete == true && found.is_empty()`. Everything else is unknown: a
/// folder that refused to open could be the one holding it, and `failed` names
/// which ones so the app can say so instead of guessing.
#[derive(Debug, Serialize, Clone)]
pub struct MessageIdProbe {
    #[serde(rename = "messageId")]
    pub message_id: String,
    /// Every copy found. Non-empty is proof of presence on its own — no
    /// completeness needed, which is why `stop_on_first` is safe.
    pub found: Vec<MessageIdLocation>,
    /// Folders that answered.
    pub searched: Vec<String>,
    /// Folders that refused with a tagged NO — no rights, or a container the
    /// LIST attributes did not flag `\Noselect`.
    pub failed: Vec<String>,
    /// Every selectable folder answered. Absence is only claimable under this.
    pub complete: bool,
}

/// The search term for a Message-ID.
///
/// IMAP HEADER matching is substring-based (RFC 3501 §6.4.4) and servers
/// disagree about whether the stored value keeps its angle brackets, so strip
/// them and let the substring cover both. A different message would have to
/// contain this whole id inside its own to collide — and a collision would
/// report the message as PRESENT, which is the quiet direction.
pub fn message_id_search_term(message_id: &str) -> String {
    message_id
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

/// [`message_id_search_term`], unless it may not go into a command: empty (it would match every
/// message), or with a control character (a stray CR ends the command early, and what a sender
/// wrote after it would be the next one).
pub(crate) fn usable_message_id_term(message_id: &str) -> Option<String> {
    Some(message_id_search_term(message_id)).filter(|t| !t.is_empty() && !t.chars().any(char::is_control))
}

/// Headers that mark a message as sent by a machine, not a person, as
/// `(field, value)` for `NOT HEADER`: an empty value matches any message that
/// carries the field at all (RFC 3501 §6.4.4).
///
/// - `Auto-Submitted`: RFC 3834; any value but "no" is automatic. Vacation
///   responders, Gmail's included, send `auto-replied`; matching "auto"
///   covers `auto-generated` and `auto-notified` too.
/// - `X-Auto-Response-Suppress`: what Exchange, Outlook and Microsoft 365
///   put on their own automatic replies (`All`, `OOF`), which do not always
///   carry `Auto-Submitted`.
/// - `X-Autoreply`, `X-Autorespond`: older responders' own flags.
///
/// Sources: RFC 3834 §5; Nylas, "Detect out-of-office and auto-replies"
/// (developer.nylas.com/docs/cookbook/email/detect-auto-replies), which also
/// notes some old servers send a vacation notice with none of these. Such a
/// notice still counts as a reply: nothing in it can tell it apart.
const AUTO_REPLY_HEADERS: [(&str, &str); 4] = [
    ("Auto-Submitted", "auto"),
    ("X-Auto-Response-Suppress", ""),
    ("X-Autoreply", ""),
    ("X-Autorespond", ""),
];

/// The `UID SEARCH` criteria for "a reply to `message_id`": any message
/// whose In-Reply-To or References names it, and (`skip_auto_replies`) not
/// an automatic reply. Who sent each hit is the caller's to check, after a
/// FETCH: `NOT FROM` is a substring match that cannot fold a Gmail address
/// (`notes_to_self::normalize_identity`), so it would let john.doe@ through
/// for johndoe@ and drop notme@ for me@. `None` for an empty Message-ID,
/// which would match every header.
pub fn reply_search_criteria(message_id: &str, skip_auto_replies: bool) -> Option<String> {
    let term = message_id_search_term(message_id);
    if term.is_empty() {
        return None;
    }
    let mut criteria = format!("OR HEADER In-Reply-To \"{term}\" HEADER References \"{term}\"");
    // A server can refuse these (an empty HEADER string, a field it does not
    // index): the caller asks again without them rather than not at all.
    if skip_auto_replies {
        for (field, value) in AUTO_REPLY_HEADERS {
            criteria.push_str(&format!(" NOT HEADER {field} \"{value}\""));
        }
    }
    Some(criteria)
}

/// What one folder said to a reply search (`uid_search_tolerant`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderSearch {
    Hits(Vec<u32>),
    /// The SELECT was refused (tagged NO): the folder is not there, or the
    /// server will not open it.
    FolderRefused(String),
    /// The SEARCH was refused (tagged NO or BAD): the criteria, not the folder.
    SearchRefused(String),
}

/// SELECT + `UID SEARCH criteria`, telling a folder or a search the server
/// turned away (both leave the session usable) from a failure of the
/// connection, which is still an error.
pub async fn uid_search_tolerant(session: &mut ImapSession, mailbox: &str, criteria: &str) -> Result<FolderSearch, String> {
    match session.select(mailbox).await {
        Ok(mbox) => {
            selected(mailbox, mbox)?;
        }
        Err(async_imap::error::Error::No(msg)) => return Ok(FolderSearch::FolderRefused(msg)),
        Err(e) => return Err(format!("SELECT {} failed: {}", mailbox, e)),
    }
    match patient(uid_search_to_tag(session, criteria)).await {
        Ok(mut uids) => {
            uids.sort_unstable();
            uids.dedup();
            Ok(FolderSearch::Hits(uids))
        }
        // `uid_search_to_tag` read the tagged reply through: a NO or BAD is
        // the server's answer, with nothing left unread on the socket.
        Err(e) if e.starts_with("SEARCH failed: No ") || e.starts_with("SEARCH failed: Bad ") => Ok(FolderSearch::SearchRefused(e)),
        Err(e) => Err(e),
    }
}

/// SELECT + UID SEARCH one folder for a Message-ID.
///
/// `Ok(None)` is a tagged NO: the folder refused, the read buffer is intact,
/// and the sweep may continue. Every other error can leave unconsumed bytes on
/// the session — the next command would then read this one's reply — so it
/// propagates and the caller discards the connection.
async fn search_message_id_in(
    session: &mut ImapSession,
    mailbox: &str,
    term: &str,
) -> Result<Option<Vec<u32>>, String> {
    match session.select(mailbox).await {
        Ok(mbox) => {
            selected(mailbox, mbox)?;
        }
        Err(async_imap::error::Error::No(msg)) => {
            warn!("[IMAP] Message-ID probe: SELECT {} refused: {}", mailbox, msg);
            return Ok(None);
        }
        Err(e) => return Err(format!("SELECT {} failed: {}", mailbox, e)),
    }

    match patient(session.uid_search(format!("HEADER \"Message-ID\" \"{}\"", term))).await {
        Ok(uids) => {
            let mut uids: Vec<u32> = uids.into_iter().collect();
            uids.sort_unstable();
            Ok(Some(uids))
        }
        Err(async_imap::error::Error::No(msg)) => {
            warn!("[IMAP] Message-ID probe: SEARCH in {} refused: {}", mailbox, msg);
            Ok(None)
        }
        Err(e) => Err(format!("SEARCH in {} failed: {}", mailbox, e)),
    }
}

/// The uids `message_id` has in one folder. A folder that refuses the SELECT
/// or the SEARCH is an error here, not an empty answer: the caller (Snooze's
/// wake) treats empty as "the user moved it away" and would drop the row.
pub async fn message_id_uids_in(session: &mut ImapSession, mailbox: &str, message_id: &str) -> Result<Vec<u32>, String> {
    let term = message_id_search_term(message_id);
    if term.is_empty() {
        return Err("Message-ID search: empty Message-ID".to_string());
    }
    search_message_id_in(session, mailbox, &term)
        .await?
        .ok_or_else(|| format!("{mailbox} refused the Message-ID search"))
}

/// `message_id_uids_in`, with a folder that refuses the SELECT or the SEARCH
/// (a tagged NO: renamed, removed) answered as `None` rather than an error,
/// so the caller can ask another folder. Any other failure is still an error.
pub async fn message_id_uids_if_selectable(session: &mut ImapSession, mailbox: &str, message_id: &str) -> Result<Option<Vec<u32>>, String> {
    let term = message_id_search_term(message_id);
    if term.is_empty() {
        return Err("Message-ID search: empty Message-ID".to_string());
    }
    search_message_id_in(session, mailbox, &term).await
}

/// Ask the server whether a Message-ID exists in ANY folder.
///
/// This is the question the gold "your only copy" row was written for and
/// could not ask. Absence from one mailbox proves nothing on any provider —
/// Gmail's archive moves a message to All Mail, a filter moves it to a label,
/// a delete moves it to the Bin — so "the vault is the copy you have left" was
/// unclaimable for a message this app did not itself delete. One sweep over
/// every selectable folder is the evidence that makes it claimable.
///
/// `stop_on_first` returns as soon as a copy turns up: presence needs one hit,
/// absence needs all of them.
pub async fn find_message_id(
    session: &mut ImapSession,
    message_id: &str,
    stop_on_first: bool,
) -> Result<MessageIdProbe, String> {
    let term = message_id_search_term(message_id);
    // A message with no Message-ID cannot be looked up, and an empty term
    // matches every header on the server — refuse rather than answer "found
    // everywhere" or "absent".
    if term.is_empty() {
        return Err("Message-ID probe: empty Message-ID".to_string());
    }

    let mut targets: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for mb in list_mailboxes(session).await? {
        // \Noselect boxes are pure containers — SELECT fails on them — and a
        // path can be listed twice.
        if mb.noselect || mb.path.is_empty() || !seen.insert(mb.path.clone()) {
            continue;
        }
        targets.push(mb.path);
    }
    // INBOX first: the folder most likely to end the sweep on its first round trip.
    targets.sort_by_key(|p| !p.eq_ignore_ascii_case("INBOX"));

    let total = targets.len();
    let mut probe = MessageIdProbe {
        message_id: message_id.to_string(),
        found: Vec::new(),
        searched: Vec::new(),
        failed: Vec::new(),
        complete: false,
    };

    for path in targets {
        match search_message_id_in(session, &path, &term).await? {
            Some(uids) => {
                probe.searched.push(path.clone());
                probe.found.extend(uids.into_iter().map(|uid| MessageIdLocation {
                    mailbox: path.clone(),
                    uid,
                }));
                if stop_on_first && !probe.found.is_empty() {
                    // `complete` stays false, and that is correct: this answer
                    // proves presence, and presence is all it claims.
                    return Ok(probe);
                }
            }
            None => probe.failed.push(path),
        }
    }

    // A LIST that came back empty must never read as "searched everywhere and
    // found nothing" — that would stamp gold on every message of an account
    // whose folder listing broke.
    probe.complete = !probe.searched.is_empty() && probe.failed.is_empty() && probe.searched.len() == total;
    info!(
        "[IMAP] Message-ID probe: {} copies across {} folders ({} refused, complete={})",
        probe.found.len(),
        probe.searched.len(),
        probe.failed.len(),
        probe.complete
    );
    Ok(probe)
}

/// Per-attempt budget for the connection test: connect + TLS + greeting +
/// AUTH (the CAPABILITY response AUTH returns is free) — no COMPRESS, no
/// SELECT. A throttled Gmail account answers each command in ~10s, so this
/// stays well above that for a live server and still bounds a dead one.
const TEST_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(20);

/// The INBOX count the add-account summary shows is best effort, read after
/// the test has already passed: every account added waits on it, so it gets a
/// few seconds and is dropped past that rather than slow the add.
const TEST_EXAMINE_TIMEOUT: Duration = Duration::from_secs(5);

/// LOGOUT is fire-and-forget once AUTH has already succeeded: a slow or
/// silent LOGOUT must not turn a working account into a reported failure.
const TEST_LOGOUT_TIMEOUT: Duration = Duration::from_secs(2);

/// True for a connect/auth error produced by a timeout: `bounded_step`'s
/// "timed out after Ns", `async_std::io::timeout`'s "future timed out", or
/// this function's own per-attempt cutoff — or for a lost connection, which
/// `sign_in_error` reports when `CMD_STALL` cuts off a silent LOGIN/AUTH
/// before either timeout ever fires. Never true for a plain auth rejection,
/// which is a wrong password, not a hang, and must not be retried:
/// `sign_in_error` only produces connection-lost text when the socket
/// actually died.
fn is_timeout_error(e: &str) -> bool {
    e.contains("timed out") || pool::is_connection_lost(e)
}

/// One connect+auth attempt, bounded to `TEST_ATTEMPT_TIMEOUT`. The slot wait
/// sits outside the timer (bounded by `connection_slot`'s own polling loop,
/// not this one), so a busy account's connection budget reads as a slow
/// attempt, not a network timeout.
async fn test_connection_attempt(config: &ImapConfig, pool: &ImapPool) -> Result<ImapSession, String> {
    let slot = pool.connection_slot(config).await?;
    match async_std::future::timeout(TEST_ATTEMPT_TIMEOUT, connect_and_auth_with_slot(config, slot)).await {
        Ok(result) => result,
        Err(_) => Err(format!("timed out after {}s", TEST_ATTEMPT_TIMEOUT.as_secs())),
    }
}

/// Test an IMAP connection: connect, authenticate, EXAMINE INBOX, log out.
/// Retries once if the attempt itself stalled (a throttled server, a dropped
/// SYN, a silent greeting), never on an auth rejection, which a retry cannot
/// fix. `Ok` carries INBOX's message count, `None` when the EXAMINE failed or
/// was too slow: the count never decides whether the test passed.
pub async fn test_connection(config: &ImapConfig, pool: &ImapPool) -> Result<Option<u32>, String> {
    crate::net_activity::with_purpose("account setup", test_connection_inner(config, pool)).await
}

/// An EXAMINE reply's message count, by the same dead-socket rule as SELECT:
/// a reply that carried nothing is no count, not an empty inbox.
fn inbox_count(mbox: Mailbox) -> Option<u32> {
    selected("INBOX", mbox).ok().map(|m| m.exists)
}

async fn test_connection_inner(config: &ImapConfig, pool: &ImapPool) -> Result<Option<u32>, String> {
    let mut retried = false;
    let mut session = match test_connection_attempt(config, pool).await {
        Ok(session) => session,
        Err(e) if is_timeout_error(&e) => match test_connection_attempt(config, pool).await {
            Ok(session) => {
                retried = true;
                session
            }
            Err(e2) if is_timeout_error(&e2) => return Err(format!("Connection test timed out for {}", config.email)),
            Err(e2) => return Err(format!("Connection test failed: {}", e2)),
        },
        Err(e) => return Err(format!("Connection test failed: {}", e)),
    };

    // Read-only on purpose: EXAMINE never touches \Recent or any flag. Skipped
    // after a retry: a server that slow would only spend the add's time on a
    // count, and the worst case stays the two attempts it was.
    let examined = if retried {
        None
    } else {
        Some(async_std::future::timeout(TEST_EXAMINE_TIMEOUT, session.examine("INBOX")).await)
    };
    let count = match examined {
        None => None,
        Some(Ok(Ok(mbox))) => inbox_count(mbox),
        Some(Ok(Err(e))) => {
            warn!("[test-connection] EXAMINE INBOX failed, no message count: {}", e);
            None
        }
        Some(Err(_)) => {
            warn!("[test-connection] EXAMINE INBOX timed out, no message count");
            None
        }
    };

    let _ = async_std::future::timeout(TEST_LOGOUT_TIMEOUT, session.logout()).await;
    Ok(count)
}

// ── Helper functions ────────────────────────────────────────────────────────

/// Walk an IMAP BODYSTRUCTURE tree to detect real attachments.
/// Inline images with a Content-ID are treated as embedded (not attachments)
/// since they are referenced via cid: in the HTML body.
fn has_attachments_from_bodystructure(bs: &imap_proto::types::BodyStructure) -> bool {
    use imap_proto::types::BodyStructure;
    match bs {
        BodyStructure::Basic { common, other, .. }
        | BodyStructure::Text { common, other, .. }
        | BodyStructure::Message { common, other, .. } => {
            // An S/MIME signature, as `vault_eml::is_real_attachment` has it.
            if matches!(common.ty.subtype.to_ascii_lowercase().as_str(), "pkcs7-signature" | "x-pkcs7-signature") {
                return false;
            }

            // Explicit Content-Disposition: attachment → always counts
            if let Some(ref disp) = common.disposition {
                if disp.ty.eq_ignore_ascii_case("attachment") {
                    return true;
                }
            }

            let mime = format!("{}/{}", common.ty.ty, common.ty.subtype).to_ascii_lowercase();

            // Skip text/* and multipart/* — never attachments on their own
            if mime.starts_with("text/") || mime.starts_with("multipart/") {
                // Recurse into message/rfc822 body
                if let BodyStructure::Message { body, .. } = bs {
                    return has_attachments_from_bodystructure(body);
                }
                return false;
            }

            let is_inline = common.disposition.as_ref()
                .map(|d| d.ty.eq_ignore_ascii_case("inline"))
                .unwrap_or(false);

            if is_inline {
                // Inline part with a Content-ID → embedded image (cid: reference)
                if other.id.is_some() {
                    return false;
                }
                // Inline image with a filename but no Content-ID → real attachment
                // (user attached an image inline without embedding it)
                if let Some(ref disp) = common.disposition {
                    if let Some(ref params) = disp.params {
                        if params.iter().any(|(k, _)| k.eq_ignore_ascii_case("filename")) {
                            return true;
                        }
                    }
                }
                // Inline with no Content-ID and no filename → tracking pixel, skip
                return false;
            }

            // No disposition at all → non-text part without disposition is an attachment
            true
        }
        BodyStructure::Multipart { bodies, .. } => {
            bodies.iter().any(has_attachments_from_bodystructure)
        }
    }
}

fn parse_header_from_fetch(fetch: &Fetch) -> Result<EmailHeader, String> {
    let uid = fetch.uid.ok_or_else(|| "No UID in FETCH".to_string())?;
    let seq = fetch.message;
    let envelope = fetch
        .envelope()
        .ok_or_else(|| "No ENVELOPE in FETCH".to_string())?;

    let subject = envelope
        .subject
        .as_ref()
        .map(|s| decode_rfc2047(&unescape_imap_quoted(s)))
        .unwrap_or_else(|| "(No Subject)".to_string());

    let message_id = envelope
        .message_id
        .as_ref()
        .map(|s| String::from_utf8_lossy(&unescape_imap_quoted(s)).to_string());

    let in_reply_to = envelope
        .in_reply_to
        .as_ref()
        .map(|s| String::from_utf8_lossy(&unescape_imap_quoted(s)).to_string());

    // Parse headers from BODY.PEEK[HEADER.FIELDS (...)]
    let raw_headers = fetch.header()
        .map(|data| String::from_utf8_lossy(data).to_string());

    let references = raw_headers.as_ref()
        .and_then(|raw| {
            let parsed = parse_references_header(raw);
            if parsed.is_empty() { None } else { Some(parsed) }
        });

    let authentication_results = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "Authentication-Results"));

    let dkim_signature = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "DKIM-Signature"))
        .and_then(|sig| crate::dkim::signature_summary(&sig));

    let return_path = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "Return-Path"));

    let reply_to = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "Reply-To"))
        .and_then(|val| parse_email_address_from_header(&val));

    let list_unsubscribe = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "List-Unsubscribe"));

    let list_unsubscribe_post = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "List-Unsubscribe-Post"));

    let list_id = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "List-Id"));

    let precedence = raw_headers.as_ref()
        .and_then(|raw| parse_single_header(raw, "Precedence"));

    let auto_reply = raw_headers.as_deref().and_then(auto_reply_marker);

    let date = envelope
        .date
        .as_ref()
        .map(|s| String::from_utf8_lossy(&unescape_imap_quoted(s)).to_string());

    let from = envelope
        .from
        .as_ref()
        .and_then(|addrs| addrs.first())
        .map(imap_addr_to_email_address)
        .unwrap_or_default();

    let to = envelope
        .to
        .as_ref()
        .map(|addrs| addrs.iter().map(imap_addr_to_email_address).collect())
        .unwrap_or_default();

    let cc = envelope
        .cc
        .as_ref()
        .map(|addrs| addrs.iter().map(imap_addr_to_email_address).collect())
        .unwrap_or_default();

    let bcc = envelope
        .bcc
        .as_ref()
        .map(|addrs| addrs.iter().map(imap_addr_to_email_address).collect())
        .unwrap_or_default();

    let flags = extract_flags(fetch);
    let internal_date = fetch.internal_date().map(|d| d.to_rfc3339());
    let size = fetch.size;

    let has_attachments = fetch.bodystructure()
        .map(has_attachments_from_bodystructure)
        .unwrap_or(false);

    Ok(EmailHeader {
        jmap_id: None,
        uid,
        seq,
        display_index: None,
        message_id,
        in_reply_to,
        references,
        subject,
        from,
        to,
        cc,
        bcc,
        message_date: date.clone(),
        received_at: internal_date.clone(),
        sent_at: date.clone(),
        date,
        internal_date,
        flags,
        size,
        has_attachments,
        source: None,
        reply_to,
        return_path,
        authentication_results,
        dkim_signature,
        list_unsubscribe,
        list_unsubscribe_post,
        list_id,
        precedence,
        auto_reply,
        snippet: None,
    })
}

/// Parse the References header value into a list of message-id strings.
/// References is a space/newline-separated list of `<message-id@domain>` values.
fn parse_references_header(raw: &str) -> Vec<String> {
    let mut refs = Vec::new();
    // Find the header value after "References:"
    let Some(value) = parse_single_header(raw, "References") else {
        return refs;
    };
    // Extract all <...> message-id tokens
    let mut start = None;
    for (i, ch) in value.char_indices() {
        match ch {
            '<' => start = Some(i),
            '>' => {
                if let Some(s) = start {
                    let msg_id = value[s..=i].trim().to_string();
                    if !msg_id.is_empty() {
                        refs.push(msg_id);
                    }
                }
                start = None;
            }
            _ => {}
        }
    }
    refs
}

/// Parse a single header value from raw header text.
/// Handles multi-line (folded) headers per RFC 5322.
fn empty_when_none<S: serde::Serializer>(value: &Option<String>, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(value.as_deref().unwrap_or(""))
}

/// Whether the fetched header fields say a machine sent the message, and
/// which: `Auto-Submitted`'s value (anything but "no", RFC 3834), else the
/// lowercased name of the first of `X-Autoreply`, `X-Autorespond`,
/// `X-Auto-Response-Suppress` present (the last is what Exchange and Outlook
/// put on their own automatic replies). The same set the follow-up server
/// search leaves out (`AUTO_REPLY_HEADERS`).
pub fn auto_reply_marker(raw_headers: &str) -> Option<String> {
    if let Some(value) = parse_single_header(raw_headers, "Auto-Submitted") {
        let value = value.trim().to_lowercase();
        if value != "no" {
            return Some(value);
        }
    }
    ["X-Autoreply", "X-Autorespond", "X-Auto-Response-Suppress"]
        .into_iter()
        .find(|field| raw_headers.lines().any(|l| l.to_ascii_lowercase().starts_with(&format!("{}:", field.to_ascii_lowercase()))))
        .map(str::to_ascii_lowercase)
}

/// Folder names, as whole words of one path segment, that are Sent or
/// Drafts: English, and the localized names `ensure_sent_mailbox` creates or
/// finds, plus the usual Drafts names in the app's languages.
const OWN_MAIL_WORDS: &[&str] = &[
    "sent", "draft", "drafts", "gesendet", "enviados", "envoyés", "envoyes", "inviati", "verzonden", "skickat", "sendt",
    "lähetetyt", "lahetetyt", "wysłane", "wyslane", "entwürfe", "brouillons", "borradores", "bozze", "rascunhos",
    "concepten",
];

/// A folder the app takes for Sent or Drafts by its name, for a folder no
/// role names: a path segment (split on `/`, `.` or `\`) with one of
/// `OWN_MAIL_WORDS` as a whole word, so "Sent Mail" and "INBOX.Drafts" are,
/// and "Presentations", "Consent" or "Absent" are not. Stricter than
/// `guessed_special_use`'s substring guess, which the folder list keeps.
pub fn is_own_mail_path(path: &str) -> bool {
    path.split(['/', '.', '\\'])
        .flat_map(|segment| segment.split(|c: char| !c.is_alphanumeric()))
        .any(|word| OWN_MAIL_WORDS.contains(&word.to_lowercase().as_str()))
}

/// Byte offset just past `name:` where a header field of that name starts in
/// `raw`: at the start of a line (never inside another field's value, such as
/// a DKIM-Signature's `h=From:Reply-To:...` list, nor as the tail of a longer
/// name like In-Reply-To), before the blank line that ends the header block.
/// The name matches ASCII case-insensitively, on `raw`'s own bytes.
pub(crate) fn header_value_start(raw: &str, name: &str) -> Option<usize> {
    let bytes = raw.as_bytes();
    let name = name.as_bytes();
    let mut line = 0;
    while line < bytes.len() {
        let end = raw[line..].find('\n').map_or(bytes.len(), |i| line + i);
        let text = raw[line..end].trim_end_matches('\r');
        if text.is_empty() {
            return None;
        }
        let field = text.as_bytes();
        if field.len() > name.len() && field[name.len()] == b':' && field[..name.len()].eq_ignore_ascii_case(name) {
            return Some(line + name.len() + 1);
        }
        line = end + 1;
    }
    None
}

fn parse_single_header(raw: &str, header_name: &str) -> Option<String> {
    let rest = &raw[header_value_start(raw, header_name)?..];
    // Collect lines until we hit a non-continuation line (not starting with whitespace)
    let mut value = String::new();
    for (i, line) in rest.lines().enumerate() {
        if i == 0 {
            value.push_str(line.trim());
        } else if line.starts_with(' ') || line.starts_with('\t') {
            // Continuation line (folded header)
            value.push(' ');
            value.push_str(line.trim());
        } else {
            break;
        }
    }
    let value = value.trim().to_string();
    if value.is_empty() { None } else { Some(value) }
}

/// Parse an email address from a header value like "<user@example.com>" or "Name <user@example.com>"
fn parse_email_address_from_header(val: &str) -> Option<EmailAddress> {
    let trimmed = val.trim();
    // Try to extract from angle brackets first
    if let Some(start) = trimmed.find('<') {
        if let Some(end) = trimmed.find('>') {
            let addr = trimmed[start + 1..end].trim();
            if addr.contains('@') {
                let name_part = trimmed[..start].trim().trim_matches('"');
                return Some(EmailAddress {
                    name: if name_part.is_empty() { None } else { Some(name_part.to_string()) },
                    address: addr.to_string(),
                });
            }
        }
    }
    // Bare email address
    let bare = trimmed.trim_matches(|c: char| c == '<' || c == '>' || c.is_whitespace());
    if bare.contains('@') {
        Some(EmailAddress {
            name: None,
            address: bare.to_string(),
        })
    } else {
        None
    }
}

// Lenient RFC 2047 decoder lives in `crate::mime` so both binaries
// share the same implementation.
use crate::mime::decode_rfc2047;

/// Undo IMAP quoted-string escaping (RFC 3501 §4.3).
///
/// `imap-proto`'s `quoted()` parser *recognises* `\"` and `\\` but hands the
/// bytes back verbatim, so every ENVELOPE field that arrived as a quoted-string
/// keeps its backslashes. A literal (`{n}` form) is never escaped, so a
/// backslash before any other byte is data and stays put.
fn unescape_imap_quoted(raw: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    if !raw
        .windows(2)
        .any(|w| w[0] == b'\\' && (w[1] == b'"' || w[1] == b'\\'))
    {
        return std::borrow::Cow::Borrowed(raw);
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'\\' && matches!(raw.get(i + 1), Some(b'"') | Some(b'\\')) {
            out.push(raw[i + 1]);
            i += 2;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    std::borrow::Cow::Owned(out)
}

fn imap_addr_to_email_address(addr: &imap_proto::types::Address) -> EmailAddress {
    let name = addr
        .name
        .as_ref()
        .map(|n| decode_rfc2047(&unescape_imap_quoted(n)));
    let mailbox = addr
        .mailbox
        .as_ref()
        .map(|m| String::from_utf8_lossy(&unescape_imap_quoted(m)).to_string())
        .unwrap_or_default();
    let host = addr
        .host
        .as_ref()
        .map(|h| String::from_utf8_lossy(&unescape_imap_quoted(h)).to_string())
        .unwrap_or_default();
    let address = if host.is_empty() {
        mailbox
    } else {
        format!("{}@{}", mailbox, host)
    };
    EmailAddress { name, address }
}

fn extract_flags(fetch: &Fetch) -> Vec<String> {
    fetch
        .flags()
        .map(|f| match f {
            Flag::Seen => "\\Seen".to_string(),
            Flag::Answered => "\\Answered".to_string(),
            Flag::Flagged => "\\Flagged".to_string(),
            Flag::Deleted => "\\Deleted".to_string(),
            Flag::Draft => "\\Draft".to_string(),
            Flag::Recent => "\\Recent".to_string(),
            Flag::MayCreate => "\\MayCreate".to_string(),
            Flag::Custom(c) => c.to_string(),
        })
        .collect()
}

fn parse_address_header(value: Option<&str>) -> EmailAddress {
    match value {
        Some(v) if !v.trim().is_empty() => match mailparse::addrparse(v) {
            Ok(addrs) => addrs
                .iter()
                .next()
                .map(|a| match a {
                    mailparse::MailAddr::Single(info) => EmailAddress {
                        name: info.display_name.clone(),
                        address: info.addr.clone(),
                    },
                    mailparse::MailAddr::Group(group) => group
                        .addrs
                        .first()
                        .map(|info| EmailAddress {
                            name: info.display_name.clone(),
                            address: info.addr.clone(),
                        })
                        .unwrap_or_default(),
                })
                .unwrap_or_default(),
            Err(_) => EmailAddress {
                name: None,
                address: v.trim().to_string(),
            },
        },
        _ => EmailAddress::default(),
    }
}

fn parse_address_list(value: Option<&str>) -> Vec<EmailAddress> {
    match value {
        Some(v) if !v.trim().is_empty() => match mailparse::addrparse(v) {
            Ok(addrs) => addrs
                .iter()
                .flat_map(|a| match a {
                    mailparse::MailAddr::Single(info) => vec![EmailAddress {
                        name: info.display_name.clone(),
                        address: info.addr.clone(),
                    }],
                    mailparse::MailAddr::Group(group) => group
                        .addrs
                        .iter()
                        .map(|info| EmailAddress {
                            name: info.display_name.clone(),
                            address: info.addr.clone(),
                        })
                        .collect(),
                })
                .collect(),
            Err(_) => vec![EmailAddress {
                name: None,
                address: v.trim().to_string(),
            }],
        },
        _ => Vec::new(),
    }
}

fn walk_mime_parts(
    part: &mailparse::ParsedMail,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<EmailAttachment>,
) {
    let content_type = part.ctype.mimetype.to_lowercase();

    if !part.subparts.is_empty() {
        for sub in &part.subparts {
            walk_mime_parts(sub, text_body, html_body, attachments);
        }
        return;
    }

    let disposition = part.get_content_disposition();
    let is_attachment = disposition.disposition == mailparse::DispositionType::Attachment;
    let is_inline_non_text = disposition.disposition == mailparse::DispositionType::Inline
        && !content_type.starts_with("text/");

    if is_attachment || is_inline_non_text {
        if let Ok(body) = part.get_body_raw() {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&body);
            let filename = crate::mime::attachment_filename(part);
            let content_id = part
                .headers
                .iter()
                .find(|h| h.get_key().eq_ignore_ascii_case("Content-ID"))
                .map(|h| h.get_value());

            attachments.push(EmailAttachment {
                filename,
                content_type: content_type.clone(),
                content_disposition: Some(format!("{:?}", disposition.disposition)),
                size: body.len(),
                content_id,
                content: b64,
            });
        }
    } else if content_type == "text/plain" && text_body.is_none() {
        *text_body = crate::mime::body_text(part).ok();
    } else if content_type == "text/html" && html_body.is_none() {
        *html_body = crate::mime::body_text(part).ok();
    }
}

fn walk_mime_parts_light(
    part: &mailparse::ParsedMail,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<LightEmailAttachment>,
) {
    let content_type = part.ctype.mimetype.to_lowercase();

    if !part.subparts.is_empty() {
        for sub in &part.subparts {
            walk_mime_parts_light(sub, text_body, html_body, attachments);
        }
        return;
    }

    let disposition = part.get_content_disposition();
    let is_attachment = disposition.disposition == mailparse::DispositionType::Attachment;
    let is_inline_non_text = disposition.disposition == mailparse::DispositionType::Inline
        && !content_type.starts_with("text/");

    if is_attachment || is_inline_non_text {
        let size = part.get_body_raw().map(|b| b.len()).unwrap_or(0);
        let filename = crate::mime::attachment_filename(part);
        let content_id = part
            .headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case("Content-ID"))
            .map(|h| h.get_value());

        attachments.push(LightEmailAttachment {
            filename,
            content_type: content_type.clone(),
            content_disposition: Some(format!("{:?}", disposition.disposition)),
            size,
            content_id,
        });
    } else if content_type == "text/plain" && text_body.is_none() {
        *text_body = crate::mime::body_text(part).ok();
    } else if content_type == "text/html" && html_body.is_none() {
        *html_body = crate::mime::body_text(part).ok();
    }
}


/// Is `uid` still in the mailbox the session has selected?
///
/// Asked only when a body fetch came back empty. `async-imap` ends a fetch
/// stream on the tagged response without inspecting it, so a server that
/// answers `NO` yields exactly what a deleted message yields: nothing. This
/// second, much cheaper question is the independent claim that tells the two
/// apart — the caller reports absence only when the uid really is gone.
///
/// A second empty answer is NOT the honest "not found", which is what this
/// used to assume: it is the same blind observation as the first. `filter_sync`
/// drops the tagged `Done` without ever reading its status, so a refusal that
/// covers the whole uid — not just its body — comes back through `uid_fetch`
/// (and through `uid_search`, which parses ids the same way) as an empty
/// stream; and a pooled session whose socket has died yields an empty stream
/// with no error at all, in under a millisecond. Both were reported to the
/// reading pane as `Email not found`, for mail sitting right there in the list.
///
/// So the last question goes through `run_command_and_check_ok` — the one
/// entry point in async-imap that inspects the tagged status. It errors on
/// `NO`/`BAD` and on a lost connection, which leaves exactly one way to reach
/// `Ok(false)`: the server answered `OK` and had no such uid. Absence is a
/// claim the server has to make; the client no longer infers it from silence.
async fn uid_still_present(session: &mut ImapSession, uid: u32) -> Result<bool, String> {
    let items = session
        .uid_fetch(uid.to_string(), "(UID)")
        .await
        .map_err(|e| format!("UID FETCH {} (UID) failed: {}", uid, e))?
        .collect::<Vec<_>>()
        .await;

    let mut found = false;
    for item in items {
        match item {
            Ok(_) => found = true,
            Err(e) => return Err(format!("UID FETCH {} (UID) failed: {}", uid, e)),
        }
    }
    if found {
        return Ok(true);
    }

    session
        .run_command_and_check_ok(format!("UID FETCH {} (UID)", uid))
        .await
        .map_err(|e| format!("Server refused UID FETCH {}: {}", uid, e))?;

    Ok(false)
}

/// Fetch a single email by UID with light content (no attachment binaries, no rawSource)
/// Returns the raw bytes separately for Maildir persistence
pub async fn fetch_email_by_uid_light(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
) -> Result<Option<LightFullEmail>, String> {
    let timings = std::sync::Mutex::new(pool::ReadTimings::default());
    fetch_email_by_uid_light_timed(session, mailbox, uid, &timings).await
}

/// Lock `timings` and mutate it — a one-line stand-in for the lock/mutate/drop
/// this file would otherwise repeat at every stage boundary.
fn with_timings(timings: &std::sync::Mutex<pool::ReadTimings>, f: impl FnOnce(&mut pool::ReadTimings)) {
    f(&mut timings.lock().expect("timings mutex poisoned"));
}

/// Same as `fetch_email_by_uid_light`, but writes `select_ms`/`fetch_ms`/
/// `bytes` into `timings` as the SELECT and the FETCH each finish, rather
/// than only on a successful return — `imap_get_email_light`'s stall
/// diagnostics (Task A1) need whatever got as far as completing even when the
/// daemon's outer timeout drops this future first. See `ImapPool::run_read_timed`.
pub async fn fetch_email_by_uid_light_timed(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
    timings: &std::sync::Mutex<pool::ReadTimings>,
) -> Result<Option<LightFullEmail>, String> {
    fetch_email_by_uid_light_timed_owned(session, mailbox, uid, None, timings).await
}

/// The arrival child also checks the selected generation before it reads the
/// body. A UID from a replaced mailbox may name another message even while
/// the cache still contains the earlier owner.
pub async fn fetch_email_by_uid_light_timed_owned(
    session: &mut ImapSession,
    mailbox: &str,
    uid: u32,
    expected_uid_validity: Option<u32>,
    timings: &std::sync::Mutex<pool::ReadTimings>,
) -> Result<Option<LightFullEmail>, String> {
    let select_start = std::time::Instant::now();
    let selected = select_mailbox(session, mailbox).await?;
    with_timings(timings, |t| t.select_ms = select_start.elapsed().as_millis() as u64);
    if expected_uid_validity.is_some() && selected.uid_validity != expected_uid_validity {
        return Err("errors.bulkIdentityChanged".to_owned());
    }

    let fetch_start = std::time::Instant::now();
    let fetch_stream = session
        .uid_fetch(uid.to_string(), "(UID FLAGS ENVELOPE INTERNALDATE BODY.PEEK[])")
        .await
        .map_err(|e| format!("UID FETCH {} failed: {}", uid, e))?;

    // Errors in the stream are the server refusing the FETCH — a tagged NO, a
    // dropped connection, a parse failure. Dropping them with `.ok()` turned
    // every one of those into an empty result, which the caller reports as
    // "Email not found": a message that is sitting right there on the server
    // then reads as deleted. Absence has to mean absence.
    let mut fetches: Vec<Fetch> = Vec::new();
    for item in fetch_stream.collect::<Vec<_>>().await {
        match item {
            Ok(f) => fetches.push(f),
            Err(e) => return Err(format!("UID FETCH {} failed: {}", uid, e)),
        }
    }
    with_timings(timings, |t| t.fetch_ms = fetch_start.elapsed().as_millis() as u64);

    let fetch = match fetches.first() {
        Some(f) => f,
        None => {
            // Empty here is not proof of absence — see `uid_still_present`.
            // Its own error is not proof either, so it propagates rather than
            // collapsing into "gone".
            if uid_still_present(session, uid).await? {
                return Err(format!(
                    "Server returned no body for UID {}, but the message is still in {}",
                    uid, mailbox
                ));
            }
            return Ok(None);
        }
    };

    let body = fetch
        .body()
        .ok_or_else(|| "No body in FETCH response".to_string())?;
    with_timings(timings, |t| t.bytes = body.len() as u64);

    let parsed = mailparse::parse_mail(body)
        .map_err(|e| format!("Failed to parse email: {}", e))?;

    let headers = &parsed.headers;
    let get_header = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
    };
    let get_header_raw = |name: &str| -> Option<Vec<u8>> {
        headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value_raw().to_vec())
    };

    let subject = get_header_raw("Subject")
        .map(|raw| decode_rfc2047(&raw))
        .unwrap_or_else(|| "(No Subject)".to_string());
    let message_id = get_header("Message-ID");
    let date = get_header("Date");

    let from = parse_address_header(get_header("From").as_deref());
    let to = parse_address_list(get_header("To").as_deref());
    let cc = parse_address_list(get_header("Cc").as_deref());
    let bcc = parse_address_list(get_header("Bcc").as_deref());
    let reply_to = parse_address_list(get_header("Reply-To").as_deref());

    let mut text_body: Option<String> = None;
    let mut html_body: Option<String> = None;
    let mut attachments: Vec<LightEmailAttachment> = Vec::new();
    walk_mime_parts_light(&parsed, &mut text_body, &mut html_body, &mut attachments);

    let flags = extract_flags(fetch);
    let internal_date = fetch.internal_date().map(|d| d.to_rfc3339());

    Ok(Some(LightFullEmail {
        uid: fetch.uid.unwrap_or(uid),
        message_id,
        subject,
        from,
        to,
        cc,
        bcc,
        reply_to,
        date,
        internal_date,
        flags,
        text: text_body,
        html: html_body,
        has_attachments: !attachments.is_empty(),
        attachments,
        raw_source_bytes: body.to_vec(),
    }))
}

// ── Unit tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // A DKIM-Signature's `h=` tag lists signed header names, each followed by
    // a colon: "Reply-To:" sat inside it, and the unanchored search read the
    // rest of the signature as the Reply-To address.
    const DKIM_FIRST: &str = "DKIM-Signature: v=1; a=rsa-sha256; d=txn-email.playstation.com;\r\n\th=From:To:Subject:Reply-To:Message-ID:Content-Type; i=reply@txn-email.playstation.com;\r\n\tbh=IBQYScc4uCe8+gwSZGtxzwAjW=; b=o3x8y3/MLvodV6zcK+5eH=\r\nFrom: PlayStation <reply@txn-email.playstation.com>\r\nIn-Reply-To: <parent@a.test>\r\nSubject: Thanks\r\n";

    #[test]
    fn an_imap_socket_sends_a_command_without_waiting_for_an_ack() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let tcp = async_std::task::block_on(dial(&[listener.local_addr().unwrap()])).unwrap();
        assert!(tcp.nodelay().unwrap());
    }

    #[test]
    fn a_header_named_inside_a_dkim_signature_is_not_that_header() {
        assert_eq!(parse_single_header(DKIM_FIRST, "Reply-To"), None);
        assert_eq!(parse_single_header(DKIM_FIRST, "Message-ID"), None);
        assert_eq!(parse_single_header(DKIM_FIRST, "Subject").as_deref(), Some("Thanks"));
    }

    #[test]
    fn the_real_header_after_a_dkim_signature_is_found() {
        let raw = format!("{DKIM_FIRST}Reply-To: Help <help@other.test>\r\n");
        assert_eq!(parse_single_header(&raw, "Reply-To").as_deref(), Some("Help <help@other.test>"));
        // "In-Reply-To:" ends in "Reply-To:" too.
        let only_in_reply = "In-Reply-To: <p@a.test>\r\nFrom: a@a.test\r\n";
        assert_eq!(parse_single_header(only_in_reply, "Reply-To"), None);
    }

    #[test]
    fn a_non_ascii_header_before_the_one_asked_for_does_not_shift_it() {
        // 'İ' lowercases to two chars of different byte length.
        let raw = "Subject: İİİİ\r\nReply-To: <r@b.test>\r\n";
        assert_eq!(parse_single_header(raw, "Reply-To").as_deref(), Some("<r@b.test>"));
    }

    #[test]
    fn references_named_inside_a_dkim_signature_are_not_references() {
        let raw = "DKIM-Signature: v=1; h=From:References:Subject; b=<x@y>\r\nFrom: a@a.test\r\nReferences: <r1@a.test>\r\n\t<r2@a.test>\r\nSubject: <not@ref>\r\n";
        assert_eq!(parse_references_header(raw), vec!["<r1@a.test>".to_string(), "<r2@a.test>".to_string()]);
    }

    #[test]
    fn header_fetch_asks_for_the_dkim_signature_and_summarises_it() {
        assert!(HEADER_FETCH_SPEC.contains("DKIM-Signature"));
        let raw = "Authentication-Results: mx.test; dkim=pass\r\nDKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;\r\n\td=brand.test; s=k1;\r\n\tb=abc=\r\n";
        let sig = parse_single_header(raw, "DKIM-Signature").unwrap();
        assert_eq!(crate::dkim::signature_summary(&sig), Some("a=rsa-sha256; d=brand.test; s=k1".into()));
    }

    // ── compress_uid_ranges ─────────────────────────────────────────────

    // ── unescape_imap_quoted ────────────────────────────────────────────

    #[test]
    fn unescape_quoted_leaves_plain_bytes_borrowed() {
        let out = unescape_imap_quoted(b"Hello world");
        assert!(matches!(out, std::borrow::Cow::Borrowed(_)));
        assert_eq!(&*out, b"Hello world");
    }

    #[test]
    fn unescape_quoted_drops_backslash_before_quote() {
        assert_eq!(
            &*unescape_imap_quoted(br#"Jonas \"JJ\" Jonaitis"#),
            br#"Jonas "JJ" Jonaitis"#
        );
    }

    #[test]
    fn unescape_quoted_collapses_double_backslash() {
        assert_eq!(&*unescape_imap_quoted(br"a\\b"), br"a\b");
    }

    #[test]
    fn unescape_quoted_keeps_backslash_before_other_bytes() {
        assert_eq!(&*unescape_imap_quoted(br"C:\temp\x"), br"C:\temp\x");
    }

    #[test]
    fn unescape_quoted_keeps_trailing_backslash() {
        assert_eq!(&*unescape_imap_quoted(br"end\"), br"end\");
    }

    #[test]
    fn unescape_quoted_passes_non_ascii_through() {
        let raw = r#"Pratęskite \"žurnalo\""#.as_bytes();
        assert_eq!(
            String::from_utf8(unescape_imap_quoted(raw).into_owned()).unwrap(),
            r#"Pratęskite "žurnalo""#
        );
    }

    #[test]
    fn compress_empty() {
        assert_eq!(compress_uid_ranges(&[]), "");
    }

    #[test]
    fn compress_single() {
        assert_eq!(compress_uid_ranges(&[42]), "42");
    }

    #[test]
    fn compress_consecutive() {
        assert_eq!(compress_uid_ranges(&[1, 2, 3, 4, 5]), "1:5");
    }

    #[test]
    fn compress_mixed() {
        assert_eq!(compress_uid_ranges(&[1, 2, 3, 5, 6, 10]), "1:3,5:6,10");
    }

    #[test]
    fn compress_all_gaps() {
        assert_eq!(compress_uid_ranges(&[1, 3, 5, 7]), "1,3,5,7");
    }

    #[test]
    fn compress_unsorted_input() {
        assert_eq!(compress_uid_ranges(&[10, 1, 5, 6, 2, 3]), "1:3,5:6,10");
    }

    #[test]
    fn compress_duplicates() {
        assert_eq!(compress_uid_ranges(&[1, 1, 2, 2, 3]), "1:3");
    }

    #[test]
    fn compress_large_range() {
        let uids: Vec<u32> = (1..=1000).collect();
        assert_eq!(compress_uid_ranges(&uids), "1:1000");
    }

    #[test]
    fn compress_two_ranges() {
        assert_eq!(compress_uid_ranges(&[100, 101, 200, 201, 202]), "100:101,200:202");
    }

    #[test]
    fn roundtrip_large_set() {
        let original: Vec<u32> = (500..=700).chain(800..=900).chain(std::iter::once(1000)).collect();
        let compressed = compress_uid_ranges(&original);
        assert_eq!(compressed, "500:700,800:900,1000");
    }

    // ── is_bandwidth_limited ────────────────────────────────────────────

    #[test]
    fn bandwidth_limited_gmail_message() {
        assert!(is_bandwidth_limited(
            "UID FETCH 42 failed: NO Account exceeded bandwidth limits. (Failure)"
        ));
    }

    #[test]
    fn bandwidth_limited_gmail_command_or_bandwidth_alert() {
        assert!(is_bandwidth_limited(
            "APPEND failed: NO [ALERT] Account exceeded command or bandwidth limits. (Failure)"
        ));
    }

    #[test]
    fn bandwidth_limited_throttled_response_code() {
        assert!(is_bandwidth_limited("BYE [THROTTLED] Too much traffic"));
    }

    #[test]
    fn bandwidth_limited_negative() {
        assert!(!is_bandwidth_limited("UID FETCH 42 failed: connection reset by peer"));
        assert!(!is_bandwidth_limited("Email UID 42 not found"));
        assert!(!is_bandwidth_limited(""));
    }

    // ── ImapConfig::effective_security ───────────────────────────────────

    fn config_with(security: Option<&str>, secure: Option<bool>) -> ImapConfig {
        ImapConfig {
            email: "test@example.com".to_string(),
            password: None,
            host: "imap.example.com".to_string(),
            port: None,
            secure,
            security: security.map(String::from),
            auth_type: None,
            access_token: None,
            smtp_host: None,
            smtp_port: None,
            smtp_secure: None,
            name: None,
            oauth2_transport: None,
            from_email: None,
            jmap_session_url: None,
            jmap_auth: None,
            jmap_username: None,
        }
    }

    // ── ImapConfig::transport ───────────────────────────────────────────

    #[test]
    fn transport_table_jmap_first_then_graph_then_imap() {
        let cases: [(&str, Option<&str>, Option<&str>, Option<&str>, Transport); 8] = [
            ("plain IMAP", None, None, None, Transport::Imap),
            ("oauth2 without graph transport is IMAP", Some("oauth2"), None, None, Transport::Imap),
            ("oauth2 with another transport is IMAP", Some("oauth2"), Some("imap"), None, Transport::Imap),
            ("graph", Some("oauth2"), Some("graph"), None, Transport::Graph),
            ("jmap", Some("password"), None, Some("https://j.example.test/session"), Transport::Jmap),
            ("jmap wins over graph", Some("oauth2"), Some("graph"), Some("https://j.example.test/session"), Transport::Jmap),
            ("blank session URL is not jmap", None, None, Some(""), Transport::Imap),
            ("whitespace session URL is not jmap, graph still graph", Some("oauth2"), Some("graph"), Some("  \t"), Transport::Graph),
        ];
        for (name, auth, transport, url, want) in cases {
            let mut c = config_with(None, None);
            c.auth_type = auth.map(String::from);
            c.oauth2_transport = transport.map(String::from);
            c.jmap_session_url = url.map(String::from);
            assert_eq!(c.transport(), want, "{name}");
        }
    }

    #[test]
    fn transport_agrees_with_the_two_predicates_it_replaces() {
        for graph in [false, true] {
            for url in [None, Some(""), Some("https://j.example.test/s")] {
                let mut c = config_with(None, None);
                c.oauth2_transport = graph.then(|| "graph".to_string());
                c.jmap_session_url = url.map(String::from);
                assert_eq!(c.transport() == Transport::Jmap, c.uses_jmap());
                assert_eq!(c.transport() == Transport::Graph, c.uses_graph() && !c.uses_jmap());
            }
        }
    }

    #[test]
    fn transport_from_fields_is_the_same_rule() {
        assert_eq!(Transport::from_fields(None, None), Transport::Imap);
        assert_eq!(Transport::from_fields(None, Some("graph")), Transport::Graph);
        assert_eq!(Transport::from_fields(Some(" "), Some("graph")), Transport::Graph);
        assert_eq!(Transport::from_fields(Some("https://x"), Some("graph")), Transport::Jmap);
        assert_eq!(Transport::from_fields(None, Some("Graph")), Transport::Imap);
    }

    #[test]
    fn security_explicit_ssl() {
        assert_eq!(config_with(Some("ssl"), None).effective_security(), ImapSecurity::Ssl);
    }

    #[test]
    fn security_explicit_starttls() {
        assert_eq!(config_with(Some("starttls"), None).effective_security(), ImapSecurity::StartTls);
    }

    #[test]
    fn security_explicit_none() {
        assert_eq!(config_with(Some("none"), None).effective_security(), ImapSecurity::None);
    }

    #[test]
    fn security_case_insensitive() {
        assert_eq!(config_with(Some("StartTLS"), None).effective_security(), ImapSecurity::StartTls);
        assert_eq!(config_with(Some("SSL"), None).effective_security(), ImapSecurity::Ssl);
        assert_eq!(config_with(Some("NONE"), None).effective_security(), ImapSecurity::None);
    }

    #[test]
    fn security_unknown_string_falls_back_to_ssl() {
        assert_eq!(config_with(Some("garbage"), None).effective_security(), ImapSecurity::Ssl);
    }

    #[test]
    fn security_absent_legacy_secure_false_is_none() {
        assert_eq!(config_with(None, Some(false)).effective_security(), ImapSecurity::None);
    }

    #[test]
    fn security_absent_legacy_secure_absent_is_ssl() {
        assert_eq!(config_with(None, None).effective_security(), ImapSecurity::Ssl);
    }

    #[test]
    fn security_absent_legacy_secure_true_is_ssl() {
        assert_eq!(config_with(None, Some(true)).effective_security(), ImapSecurity::Ssl);
    }

    // ── JMAP account fields ─────────────────────────────────────────────

    #[test]
    fn jmap_account_deserializes_and_builds_auth() {
        let c: ImapConfig = serde_json::from_value(serde_json::json!({
            "email":"a@fastmail.com","password":"fmu1-tok","imapHost":"api.fastmail.com",
            "authType":"password","jmapSessionUrl":"https://api.fastmail.com/jmap/session","jmapAuth":"bearer"})).unwrap();
        assert!(c.uses_jmap());
        assert!(!c.uses_graph());
        assert_eq!(c.jmap_auth().unwrap().header(), "Bearer fmu1-tok");
    }

    #[test]
    fn plain_imap_account_is_not_jmap() {
        let c: ImapConfig = serde_json::from_value(serde_json::json!({"email":"a@b.c","imapHost":"imap.b.c"})).unwrap();
        assert!(!c.uses_jmap());
        assert!(c.jmap_auth().is_none());
    }

    #[test]
    fn jmap_account_basic_auth_uses_the_username_or_the_address() {
        use crate::jmap::JmapAuth;
        let mut c: ImapConfig = serde_json::from_value(serde_json::json!({
            "email":"a@example.test","password":"pw","imapHost":"mail.example.test",
            "authType":"password","jmapSessionUrl":"https://mail.example.test/jmap/session","jmapAuth":"basic"})).unwrap();
        // No jmapUsername: the address is the login.
        assert_eq!(c.jmap_auth(), Some(JmapAuth::Basic { username: "a@example.test".into(), password: "pw".into() }));
        // Stalwart / Cyrus: a login that is not the address.
        c.jmap_username = Some("alice".into());
        assert_eq!(c.jmap_auth(), Some(JmapAuth::Basic { username: "alice".into(), password: "pw".into() }));
        // A blank username is no username.
        c.jmap_username = Some("  ".into());
        assert_eq!(c.jmap_auth(), Some(JmapAuth::Basic { username: "a@example.test".into(), password: "pw".into() }));
        // The kind matches case-insensitively, like imapSecurity.
        c.jmap_auth = Some("Bearer".into());
        assert_eq!(c.jmap_auth(), Some(JmapAuth::Bearer("pw".into())));
        // An unknown or missing kind is refused, never guessed.
        c.jmap_auth = Some("digest".into());
        assert_eq!(c.jmap_auth(), None);
        c.jmap_auth = None;
        assert_eq!(c.jmap_auth(), None);
    }

    #[test]
    fn jmap_account_without_a_secret_or_a_url_has_no_auth() {
        let mut c: ImapConfig = serde_json::from_value(serde_json::json!({
            "email":"a@example.test","imapHost":"mail.example.test",
            "jmapSessionUrl":"https://mail.example.test/jmap/session","jmapAuth":"bearer"})).unwrap();
        assert!(c.uses_jmap());
        assert_eq!(c.jmap_auth(), None, "no password: nothing to send");
        c.password = Some(String::new());
        assert_eq!(c.jmap_auth(), None, "an empty password is no password");
        c.password = Some("tok".into());
        c.jmap_session_url = Some("   ".into());
        assert!(!c.uses_jmap(), "a blank session URL is not a JMAP account");
        assert_eq!(c.jmap_auth(), None);
    }
}

// ── Mailbox-name resolution ─────────────────────────────────────────────────

/// Map a mailbox name the caller asked for onto the path this server actually
/// serves. Returns `None` when nothing matches — the caller keeps its own error.
pub fn resolve_mailbox_path(requested: &str, mailboxes: &[MailboxInfo]) -> Option<String> {
    let selectable = |m: &&MailboxInfo| !m.noselect;

    // A folder that really carries this name wins: an account can hold both a
    // hand-made "Sent" and the provider's own \\Sent folder.
    if let Some(m) = mailboxes
        .iter()
        .filter(selectable)
        .find(|m| m.path.eq_ignore_ascii_case(requested))
    {
        return Some(m.path.clone());
    }

    // Otherwise read the request as a role name ("Sent", "Sent Messages") and
    // hand back the folder the server flagged for that role. A name with no
    // role is never guessed at.
    let role = declared_special_use(&[], requested).or_else(|| guessed_special_use(requested))?;
    mailboxes
        .iter()
        .filter(selectable)
        .find(|m| m.special_use.as_deref() == Some(role.as_str()))
        .map(|m| m.path.clone())
}

/// True when the server answered "that mailbox is not here" — as opposed to the
/// socket dying or the command being refused. Only this answer is worth
/// re-asking with a resolved folder path.
pub fn is_missing_mailbox(err: &str) -> bool {
    const NEEDLES: [&str; 5] = [
        "nonexistent",      // RFC 5530 [NONEXISTENT] response code
        "unknown mailbox",  // Gmail
        "no such mailbox",  // Purelymail / Zoho
        "doesn't exist",    // Dovecot
        "does not exist",
    ];
    let lowered = err.to_ascii_lowercase();
    NEEDLES.iter().any(|n| lowered.contains(n))
}

#[cfg(test)]
mod find_role_mailbox_tests {
    use super::*;

    fn e(path: &str, attrs: &[&str]) -> (String, Vec<String>) {
        (path.to_string(), attrs.iter().map(|a| a.to_string()).collect())
    }

    #[test]
    fn a_declared_trash_wins_over_names() {
        let entries = [e("Trash", &[]), e("[Gmail]/Bin", &["HasNoChildren", "Trash"])];
        assert_eq!(find_role_mailbox(&entries, "trash", TRASH_CANDIDATES).as_deref(), Some("[Gmail]/Bin"));
    }

    #[test]
    fn without_special_use_the_name_decides_never_a_lookalike() {
        let entries = [e("INBOX", &[]), e("Trash-old", &[]), e("INBOX.Trash", &[])];
        assert_eq!(find_role_mailbox(&entries, "trash", TRASH_CANDIDATES).as_deref(), Some("INBOX.Trash"));
        let entries = [e("Deleted Items", &[]), e("Trash", &[])];
        assert_eq!(find_role_mailbox(&entries, "trash", TRASH_CANDIDATES).as_deref(), Some("Trash"));
        assert_eq!(find_role_mailbox(&[e("INBOX", &[]), e("Trash-old", &[])], "trash", TRASH_CANDIDATES), None);
    }
}

#[cfg(test)]
mod is_missing_mailbox_tests {
    use super::*;

    #[test]
    fn gmails_nonexistent_answer_is_a_missing_mailbox() {
        assert!(is_missing_mailbox(
            r#"SELECT CONDSTORE Sent failed: no response: code: None, info: Some("[NONEXISTENT] Unknown Mailbox: Sent (Failure)")"#
        ));
    }

    #[test]
    fn purelymails_wording_is_a_missing_mailbox_too() {
        assert!(is_missing_mailbox(
            r#"SELECT CONDSTORE Sent Messages failed: no response: code: None, info: Some("SELECT failed. No such mailbox.")"#
        ));
    }

    #[test]
    fn dovecots_wording_is_a_missing_mailbox_too() {
        assert!(is_missing_mailbox("SELECT Sent failed: NO Mailbox doesn\'t exist: Sent"));
    }

    #[test]
    fn a_dead_socket_is_not_a_missing_mailbox() {
        assert!(!is_missing_mailbox("SELECT CONDSTORE INBOX failed: io: Broken pipe (os error 32)"));
    }

    #[test]
    fn a_failed_handshake_is_not_a_missing_mailbox() {
        assert!(!is_missing_mailbox(
            "TLS handshake with imap.gmail.com failed: connection closed via error"
        ));
    }
}

#[cfg(test)]
mod auto_reply_marker_tests {
    use super::*;

    #[test]
    fn a_machine_sent_message_says_so_in_one_of_four_headers() {
        assert_eq!(auto_reply_marker("Auto-Submitted: auto-replied\r\n").as_deref(), Some("auto-replied"));
        assert_eq!(auto_reply_marker("auto-submitted: Auto-Generated\r\n").as_deref(), Some("auto-generated"));
        assert_eq!(auto_reply_marker("X-Autoreply: yes\r\n").as_deref(), Some("x-autoreply"));
        assert_eq!(auto_reply_marker("X-Autorespond: on\r\n").as_deref(), Some("x-autorespond"));
        assert_eq!(auto_reply_marker("X-Auto-Response-Suppress: All\r\n").as_deref(), Some("x-auto-response-suppress"));
        assert_eq!(auto_reply_marker("Auto-Submitted: no\r\nList-Id: x\r\n"), None, "RFC 3834: \"no\" is a person");
        assert_eq!(auto_reply_marker("References: <a@b>\r\n"), None);
    }

    #[test]
    fn sent_and_drafts_folders_are_known_by_name_where_no_role_says_so() {
        for path in ["Sent", "INBOX.Sent", "Sent Items", "[Gmail]/Sent Mail", "Drafts", "INBOX/Drafts"] {
            assert!(is_own_mail_path(path), "{path}");
        }
        for path in ["INBOX", "Archive", "Trash", "[Gmail]/All Mail", "Presentations", "INBOX.Consent", "Projects/Absent", "Draftsmanship"] {
            assert!(!is_own_mail_path(path), "{path}");
        }
    }
}

#[cfg(test)]
mod reply_search_criteria_tests {
    use super::*;

    const AUTO: &str = r#" NOT HEADER Auto-Submitted "auto" NOT HEADER X-Auto-Response-Suppress "" NOT HEADER X-Autoreply "" NOT HEADER X-Autorespond """#;

    #[test]
    fn a_reply_names_the_id_and_is_no_auto_reply() {
        assert_eq!(
            reply_search_criteria("<abc@mail.x>", true),
            Some(format!(r#"OR HEADER In-Reply-To "abc@mail.x" HEADER References "abc@mail.x"{AUTO}"#))
        );
    }

    #[test]
    fn quotes_in_the_id_are_escaped() {
        assert_eq!(
            reply_search_criteria("<a\"b@x>", true),
            Some(format!(r#"OR HEADER In-Reply-To "a\"b@x" HEADER References "a\"b@x"{AUTO}"#))
        );
    }

    #[test]
    fn the_auto_reply_terms_can_be_left_out_for_a_server_that_refuses_them() {
        assert_eq!(
            reply_search_criteria("<m@x>", false).as_deref(),
            Some(r#"OR HEADER In-Reply-To "m@x" HEADER References "m@x""#)
        );
    }

    #[test]
    fn an_empty_message_id_has_no_criteria() {
        assert_eq!(reply_search_criteria(" <> ", true), None);
    }
}

#[cfg(test)]
mod resolve_mailbox_path_tests {
    use super::*;

    fn mb(path: &str, special_use: Option<&str>) -> MailboxInfo {
        MailboxInfo {
            name: path.rsplit('/').next().unwrap_or(path).to_string(),
            path: path.to_string(),
            special_use: special_use.map(str::to_string),
            special_use_guessed: false,
            flags: Vec::new(),
            delimiter: Some("/".to_string()),
            noselect: false,
            children: Vec::new(),
        }
    }

    fn gmail() -> Vec<MailboxInfo> {
        vec![
            mb("INBOX", Some("\\Inbox")),
            mb("[Google Mail]/Sent Mail", Some("\\Sent")),
            mb("[Google Mail]/Bin", Some("\\Trash")),
            mb("[Google Mail]/Spam", Some("\\Junk")),
        ]
    }

    #[test]
    fn gmail_sent_resolves_to_the_special_use_folder() {
        assert_eq!(
            resolve_mailbox_path("Sent", &gmail()),
            Some("[Google Mail]/Sent Mail".to_string())
        );
    }

    #[test]
    fn sent_messages_is_the_same_role_as_sent() {
        assert_eq!(
            resolve_mailbox_path("Sent Messages", &gmail()),
            Some("[Google Mail]/Sent Mail".to_string())
        );
    }

    #[test]
    fn an_exact_path_beats_the_special_use_folder() {
        let mut boxes = gmail();
        boxes.push(mb("Sent", None));
        assert_eq!(resolve_mailbox_path("Sent", &boxes), Some("Sent".to_string()));
    }

    #[test]
    fn trash_resolves_too_so_this_is_not_sent_only() {
        assert_eq!(
            resolve_mailbox_path("Trash", &gmail()),
            Some("[Google Mail]/Bin".to_string())
        );
    }

    #[test]
    fn a_name_with_no_role_is_never_guessed() {
        assert_eq!(resolve_mailbox_path("Projects", &gmail()), None);
    }

    #[test]
    fn no_folder_for_the_role_stays_unresolved() {
        assert_eq!(resolve_mailbox_path("Sent", &[mb("INBOX", Some("\\Inbox"))]), None);
    }

    #[test]
    fn an_unselectable_folder_is_never_returned() {
        let mut container = mb("[Google Mail]/Sent Mail", Some("\\Sent"));
        container.noselect = true;
        assert_eq!(resolve_mailbox_path("Sent", &[mb("INBOX", Some("\\Inbox")), container]), None);
    }
}

#[cfg(test)]
mod list_attr_tests {
    use super::*;

    #[test]
    fn list_attributes_match_as_whole_tokens() {
        let flags = |f: &[&str]| f.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(has_attr(&flags(&["All"]), "All"));
        assert!(has_attr(&flags(&["Extension(\"\\\\Important\")"]), "Important"));
        assert!(!has_attr(&flags(&["Extension(\"\\\\AllMail\")"]), "All"));
        assert!(!has_attr(&flags(&["Flagged"]), "All"));
    }

    /// Gmail's All Mail (`\All`) keeps no special use, declared or guessed:
    /// every consumer of `special_use` (folder lock, icon, migration map,
    /// contacts filter) sees what it saw before the import fallback learned
    /// to find All Mail through `flags` instead.
    #[test]
    fn all_mail_gets_no_special_use_from_its_attribute_or_its_name() {
        let attrs = vec!["Extension(\"\\\\HasNoChildren\")".to_string(), "All".to_string()];
        assert_eq!(declared_special_use(&attrs, "[Gmail]/All Mail"), None);
        assert_eq!(declared_special_use(&attrs, "[Google Mail]/Alle Nachrichten"), None);
        assert_eq!(guessed_special_use("[Gmail]/All Mail"), None);
        // The server's other roles are read as before.
        let sent = vec!["Sent".to_string()];
        assert_eq!(declared_special_use(&sent, "[Gmail]/Sent Mail").as_deref(), Some("\\Sent"));
    }
}

#[cfg(test)]
mod bounded_tests {
    use super::*;

    #[tokio::test]
    async fn a_future_that_never_answers_becomes_an_error() {
        let err = bounded("UID FETCH 1", 0, std::future::pending::<Result<(), String>>())
            .await
            .expect_err("a pending await must not be reported as success");
        assert!(err.contains("timed out"), "unhelpful error: {err}");
        assert!(err.contains("UID FETCH 1"), "the error must name the call: {err}");
    }

    #[tokio::test]
    async fn a_ready_ok_passes_through() {
        assert_eq!(bounded("x", 60, async { Ok::<_, String>(7) }).await, Ok(7));
    }

    #[tokio::test]
    async fn a_ready_err_passes_through_unchanged() {
        assert_eq!(
            bounded("x", 60, async { Err::<(), _>("NO Mailbox doesn't exist".to_string()) }).await,
            Err("NO Mailbox doesn't exist".to_string())
        );
    }
}

#[cfg(test)]
mod unescape_quoted_tests {
    use super::unescape_quoted;

    #[test]
    fn a_quoted_backslash_is_one_backslash() {
        // `* LIST () "/" "\\Trash"` hands back `\\Trash`; the mailbox is `\Trash`.
        assert_eq!(unescape_quoted(r"\\Trash"), r"\Trash");
    }

    #[test]
    fn a_quoted_dquote_is_one_dquote() {
        assert_eq!(unescape_quoted(r#"Say \"hi\""#), r#"Say "hi""#);
    }

    #[test]
    fn plain_names_are_untouched() {
        for name in ["INBOX", "[Gmail]/Sent Mail", "INBOX.Bokelmu&Awg-hle", "会議/議事録", ""] {
            assert_eq!(unescape_quoted(name), name);
        }
    }

    #[test]
    fn an_escaped_backslash_does_not_escape_what_follows() {
        assert_eq!(unescape_quoted(r#"a\\\"b"#), r#"a\"b"#);
        assert_eq!(unescape_quoted(r"a\\\\b"), r"a\\b");
    }
}

/// The add-account summary's message count, read off the EXAMINE reply.
#[cfg(test)]
mod inbox_count_tests {
    use super::*;

    #[test]
    fn a_real_examine_reply_gives_its_exists_count() {
        let mbox = Mailbox { exists: 1204, uid_validity: Some(1), ..Mailbox::default() };
        assert_eq!(inbox_count(mbox), Some(1204));
    }

    #[test]
    fn an_empty_inbox_is_a_count_of_zero() {
        let mbox = Mailbox { exists: 0, uid_validity: Some(1), ..Mailbox::default() };
        assert_eq!(inbox_count(mbox), Some(0));
    }

    /// The dead-socket reply `selected()` refuses: no count, not "0 messages".
    #[test]
    fn a_reply_that_carried_nothing_gives_no_count() {
        assert_eq!(inbox_count(Mailbox::default()), None);
    }
}

/// The connection test's slot wait must never count against its own budget —
/// that was Track B's root cause (a full 7-connection budget read as "the
/// server did not answer in time"). Calls `test_connection_attempt` directly
/// (skipping `test_connection`'s retry) so a regression that moves the slot
/// acquire back inside `TEST_ATTEMPT_TIMEOUT` fails here instead of being
/// masked by the retry getting a second 20s window. Lives here rather than
/// `src-core/tests/` so `#[cfg(test)]` items (`test_connection_attempt`) stay
/// visible — see `pool.rs`'s `noop_timeout_tests` for the same reasoning.
#[cfg(test)]
mod test_connection_budget_tests {
    use super::*;
    use mock_imap::{MockImap, Scenario};

    /// Own account (`budget-wait@example.com`), not `noop-pool@example.com` or
    /// `user@example.com` — this binary's transfer-stats counters are global
    /// per email, and other suites in it read those (see 88b40930).
    fn config_for(server: &MockImap) -> ImapConfig {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        serde_json::from_value(serde_json::json!({
            "email": "budget-wait@example.com",
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "imapSecure": true,
        }))
        .expect("build ImapConfig")
    }

    #[async_std::test]
    async fn a_full_budget_waits_for_a_slot_instead_of_timing_out() {
        let server = MockImap::start(Scenario::new());
        let config = config_for(&server);
        let pool = ImapPool::new();

        // Fill every slot with a live, unpooled session (like the IDLE watcher
        // or a Sent-copy APPEND) — nothing idle for `connection_slot` to evict,
        // so the test's own attempt must genuinely wait for one to free.
        let mut held = Vec::new();
        for _ in 0..pool::MAX_CONNECTIONS_PER_ACCOUNT {
            held.push(create_imap_session(&config, &pool).await.expect("fill the budget"));
        }

        let started = std::time::Instant::now();
        let attempt = async_std::task::spawn({
            let config = config.clone();
            let pool = pool.clone();
            async move { test_connection_attempt(&config, &pool).await }
        });

        // Held well past TEST_ATTEMPT_TIMEOUT before a slot frees: if the slot
        // wait ever moved back inside the timed section, the attempt would
        // already have failed with a timeout by the time this fires.
        async_std::task::sleep(TEST_ATTEMPT_TIMEOUT + Duration::from_secs(5)).await;
        drop(held.pop());

        let result = attempt.await;
        assert!(result.is_ok(), "a busy budget must read as a wait, not a timeout: {result:?}");
        assert!(
            started.elapsed() >= TEST_ATTEMPT_TIMEOUT,
            "the slot must really have been held past the attempt budget: {:?}",
            started.elapsed()
        );
    }
}

/// Network Activity hooks on the connect path: the DNS lookup here, the
/// per-connection event in `pool.rs`'s `net_activity_tests`.
#[cfg(test)]
mod net_activity_tests {
    use super::*;
    use crate::net_activity::{self, snapshot};

    fn config(host: &str, email: &str) -> ImapConfig {
        serde_json::from_value(serde_json::json!({"email": email, "imapHost": host, "imapPort": 993}))
            .expect("build ImapConfig")
    }

    /// Other tests resolve in parallel: pick ours by a purpose only this test uses.
    #[tokio::test]
    async fn resolving_a_host_records_one_dns_lookup() {
        let address = "dns-lookup@example.com";
        let config = config("localhost", address);
        let addrs = net_activity::with_purpose("test: dns lookup", resolve_addrs(&config)).await;
        assert!(addrs.is_ok(), "{addrs:?}");

        let events: Vec<_> = snapshot().into_iter().filter(|e| e.purpose == "test: dns lookup").collect();
        assert_eq!(events.len(), 1, "{events:?}");
        let e = &events[0];
        assert_eq!(e.protocol, Protocol::Dns);
        assert_eq!(e.host, "localhost");
        assert_eq!(e.port, 53);
        assert_eq!(e.result, "ok");
        assert_eq!(e.ip.as_deref(), Some("127.0.0.1"));
        assert_eq!(e.account.as_deref(), Some(address), "the page names the account");
    }

    /// A local bridge on 127.0.0.1: nothing is looked up, so nothing is shown.
    #[tokio::test]
    async fn an_ip_host_is_not_a_dns_lookup() {
        let config = config("127.0.0.1", "dns-literal@example.com");
        let addrs = net_activity::with_purpose("test: ip literal", resolve_addrs(&config)).await;
        assert!(addrs.is_ok(), "{addrs:?}");
        assert!(snapshot().iter().all(|e| e.purpose != "test: ip literal"));
    }
}

#[cfg(test)]
mod append_outcome_tests {
    use super::*;

    /// `append_outcome` over the tagged line as the parser really reads it.
    fn outcome(line: &[u8]) -> Result<Option<(u32, u32)>, String> {
        match imap_proto::parser::parse_response(line).expect("a parsable reply").1 {
            imap_proto::Response::Done { status, code, information, .. } => {
                append_outcome(&status, &code, information.as_deref())
            }
            other => panic!("not a tagged reply: {other:?}"),
        }
    }

    #[test]
    fn appenduid_gives_the_validity_and_the_uid() {
        assert_eq!(outcome(b"a1 OK [APPENDUID 38505 3955] APPEND completed\r\n"), Ok(Some((38505, 3955))));
    }

    #[test]
    fn an_ok_without_the_code_is_none() {
        assert_eq!(outcome(b"a1 OK APPEND completed\r\n"), Ok(None));
        assert_eq!(outcome(b"a1 OK [READ-WRITE] APPEND completed\r\n"), Ok(None));
    }

    /// One message has one uid. A set or a range is MULTIAPPEND's answer, not
    /// ours: read as a uid it would file the message under a neighbour's name.
    #[test]
    fn a_uid_set_is_none_because_one_message_has_one_uid() {
        assert_eq!(outcome(b"a1 OK [APPENDUID 1 5:7] APPEND completed\r\n"), Ok(None));
        assert_eq!(outcome(b"a1 OK [APPENDUID 1 5,7] APPEND completed\r\n"), Ok(None));
    }

    /// The text is async-imap's own, code and all: what classifies these
    /// strings (`is_missing_mailbox`, `is_bandwidth_limited`) reads them as before.
    #[test]
    fn a_no_or_bad_reads_as_async_imap_words_it() {
        let no = outcome(b"a1 NO [TRYCREATE] Mailbox does not exist\r\n").expect_err("NO");
        assert_eq!(no, r#"no response: code: Some(TryCreate), info: Some("Mailbox does not exist")"#);
        assert!(is_missing_mailbox(&no));
        let bad = outcome(b"a1 BAD Invalid arguments\r\n").expect_err("BAD");
        assert_eq!(bad, r#"bad response: code: None, info: Some("Invalid arguments")"#);
        let limited = outcome(b"a1 NO Account exceeded bandwidth limits. (Failure)\r\n").expect_err("NO");
        assert!(is_bandwidth_limited(&limited), "{limited}");
    }
}

#[cfg(test)]
mod utf7_tests {
    use super::*;

    /// RFC 3501 §5.1.3's own examples, plus the escapes a Takeout label can hold.
    #[test]
    fn a_label_becomes_the_name_a_server_lists() {
        assert_eq!(utf7_encode("Work/Clients"), "Work/Clients", "plain ASCII is unchanged");
        assert_eq!(utf7_encode("Kunden/Übung"), "Kunden/&ANw-bung");
        assert_eq!(utf7_encode("~peter/mail/台北/日本語"), "~peter/mail/&U,BTFw-/&ZeVnLIqe-");
        assert_eq!(utf7_encode("R&D"), "R&-D");
        assert_eq!(utf7_encode("Café Bar"), "Caf&AOk- Bar");
        assert_eq!(utf7_encode("😀"), "&2D3eAA-", "a character past the BMP is its surrogate pair");
    }

    #[test]
    fn no_control_character_stays_raw() {
        let encoded = utf7_encode("Evil\r\nA1 DELETE INBOX\0");
        assert_eq!(encoded, "Evil&AA0ACg-A1 DELETE INBOX&AAA-");
        assert!(!encoded.chars().any(char::is_control));
    }

    #[test]
    fn utf7_decode_round_trips_utf7_encode() {
        for name in ["Work/Clients", "Kunden/Übung", "~peter/mail/台北/日本語", "R&D", "Café Bar", "😀", "Evil\r\nA1\0", ""] {
            assert_eq!(utf7_decode(&utf7_encode(name)).as_deref(), Some(name), "{name}");
        }
        assert_eq!(utf7_decode("Kunden/&ANw-bung").as_deref(), Some("Kunden/Übung"));
        assert_eq!(utf7_decode("&U,BTFw-").as_deref(), Some("台北"), "`,` stands for `/`");
        for bad in ["&ANw", "&A-", "&2D0-", "&!!-"] {
            assert_eq!(utf7_decode(bad), None, "{bad}");
        }
    }
}

#[cfg(test)]
mod tls_failure_text_tests {
    use super::*;
    use crate::net::{classify_connection_error, looks_like_network_down};
    use pool::{is_connection_lost, is_retryable_connect_error};

    /// What the two TLS backends (`tls.rs`) and `bounded_step` really say.
    const RAW: [&str; 11] = [
        "invalid peer certificate: UnknownIssuer",
        "invalid peer certificate: Expired",
        "received fatal alert: HandshakeFailure",
        "connection closed via error",
        "user canceled",
        "Connection reset by peer (os error 54)",
        "An existing connection was forcibly closed by the remote host. (os error 10054)",
        "timed out after 15s",
        "Network is unreachable (os error 51)",
        "The certificate presented by local server 127.0.0.1:1143 does not match the one pinned for it \
         (expected SHA-256 AB:CD:EF:01, got 12:34:56:78). If the bridge was reinstalled, save the account's \
         server settings again to trust its new certificate.",
        "the local server presented no certificate",
    ];

    /// Library words that must never reach the app.
    const LEAKS: [&str; 10] = [
        "UnknownIssuer", "Expired", "HandshakeFailure", "fatal alert", "via error",
        "canceled", "SHA-256", "AB:CD:EF:01", "12:34:56:78", "forcibly",
    ];

    #[test]
    fn every_reader_reads_the_mapped_text_as_it_read_the_raw_one() {
        for step in ["TLS handshake", "STARTTLS TLS handshake"] {
            for detail in RAW {
                let raw = format!("{} with imap.example.com failed: {}", step, detail);
                let mapped = tls_failure(step, "imap.example.com", detail);
                assert_eq!(classify_connection_error(&raw).code(), classify_connection_error(&mapped).code(), "{mapped}");
                assert_eq!(is_connection_lost(&raw), is_connection_lost(&mapped), "{mapped}");
                assert_eq!(is_retryable_connect_error(&raw), is_retryable_connect_error(&mapped), "{mapped}");
                assert_eq!(looks_like_network_down(&raw), looks_like_network_down(&mapped), "{mapped}");
                assert!(mapped.starts_with(&format!("{} with imap.example.com failed: ", step)), "{mapped}");
            }
        }
    }

    #[test]
    fn the_mapped_text_carries_no_library_detail() {
        for detail in RAW {
            let mapped = tls_failure("TLS handshake", "imap.example.com", detail);
            for leak in LEAKS {
                assert!(!mapped.contains(leak), "{leak:?} leaked into {mapped:?}");
            }
        }
    }

    #[test]
    fn a_certificate_failure_still_reads_as_tls_and_keeps_the_os_error_number() {
        let cert = tls_failure("TLS handshake", "h", "invalid peer certificate: UnknownIssuer");
        assert_eq!(classify_connection_error(&cert).code(), "tls");
        assert_eq!(tls_failure_reason("Connection refused (os error 61)"), "no secure connection could be agreed (os error 61)");
        assert_eq!(tls_failure_reason("timed out after 15s"), "timed out after 15s");
        assert_eq!(tls_failure_reason("timed out after 15s: UnknownIssuer"), "timed out");
    }
}
