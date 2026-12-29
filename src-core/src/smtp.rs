use base64::Engine;
use lettre::message::header::MessageId;
use lettre::message::{header::ContentType, Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::{Credentials, Mechanism};
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, Message, Tokio1Executor};
use serde::Deserialize;
use std::time::Duration;
use tracing::{debug, info, warn};

use crate::graph::{GraphClient, SendMailError};
use crate::imap::ImapConfig;
use crate::jmap::{Identity, ImportResult, Imported, JmapClient, JmapError};
use crate::smime::bcc_sent;
use crate::smime::contacts::{self, Keys, Protect};
use crate::net_activity::{with_purpose, NetEvent, Pending, Protocol};

#[derive(Debug, Deserialize)]
pub struct OutgoingAttachment {
    pub filename: String,
    /// Base64-encoded file content.
    pub content: String,
    #[serde(rename = "contentType")]
    pub content_type: Option<String>,
    /// Bare Content-ID for an inline image the HTML references as `cid:<value>`.
    /// Absent (or blank) means a regular attachment.
    #[serde(default)]
    pub cid: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct OutgoingEmail {
    pub to: String,
    pub subject: String,
    pub text: Option<String>,
    pub html: Option<String>,
    pub cc: Option<String>,
    pub bcc: Option<String>,
    #[serde(rename = "inReplyTo")]
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    #[serde(default)]
    pub attachments: Option<Vec<OutgoingAttachment>>,
    /// The Message-ID to send under, brackets included: the id compose staged
    /// its local Sent copy with (`smtp_build_mime`). Without it the send built
    /// a second id, and the local copy never matched the server's. Used only
    /// when `safe_message_id` accepts it; otherwise one is generated.
    #[serde(default, rename = "messageId")]
    pub message_id: Option<String>,
    /// S/MIME: sign it, encrypt it. A build that is asked to and has no
    /// `smime_keys` fails; it never answers unprotected bytes. The editable
    /// local draft ignores both.
    #[serde(default)]
    pub smime: Protect,
    /// Never from the caller's JSON: the owner of the certificates sets it.
    #[serde(skip)]
    pub smime_keys: Option<Keys>,
}

impl OutgoingEmail {
    /// The recipients, To, Cc and Bcc alike.
    pub fn recipients(&self) -> Vec<String> {
        [Some(&self.to), self.cc.as_ref(), self.bcc.as_ref()].into_iter().flatten().flat_map(|l| addresses(l)).collect()
    }

    fn protected(&self, raw: Vec<u8>, from: &str) -> Result<Vec<u8>, String> {
        if !self.smime.any() {
            return Ok(raw);
        }
        let keys = self.smime_keys.as_ref().ok_or(contacts::E_NO_IDENTITY)?;
        let list = |l: Option<&String>| l.map(|l| addresses(l)).unwrap_or_default();
        let seen = [list(Some(&self.to)), list(self.cc.as_ref())].concat();
        contacts::protect(&raw, self.smime, keys, from, &seen, &list(self.bcc.as_ref()), crate::clock::now_secs())
    }
}

fn addresses(line: &str) -> Vec<String> {
    split_address_line(line).into_iter().filter(|a| !a.trim().is_empty()).collect()
}

/// A caller-supplied Message-ID goes into a header verbatim (lettre does not
/// check it), so only a plain `<left@right>` of printable ASCII is taken: no
/// whitespace or control bytes (a CRLF would inject a header), no brackets
/// inside, exactly one `@` with text on both sides, and RFC 5322's 998-byte
/// line limit well clear.
fn safe_message_id(id: &str) -> bool {
    let Some(inner) = id.strip_prefix('<').and_then(|s| s.strip_suffix('>')) else { return false };
    let Some((left, right)) = inner.split_once('@') else { return false };
    id.len() <= 255
        && !left.is_empty()
        && !right.is_empty()
        && !right.contains('@')
        && inner.bytes().all(|b| b.is_ascii_graphic() && b != b'<' && b != b'>')
}

/// Send result with message ID and raw RFC2822 bytes for Sent folder append.
pub struct SendResult {
    pub message_id: String,
    pub raw_rfc2822: Vec<u8>,
    /// The server filed its own Sent copy (Microsoft Graph does): there is
    /// nothing to APPEND, and no IMAP to APPEND over.
    pub server_saved_sent: bool,
}

/// Built but not-yet-sent MIME — lets callers stage the raw bytes in Drafts
/// before handing the Message to `send_built`.
#[derive(Clone)]
pub struct BuiltMime {
    pub message: lettre::Message,
    pub raw_rfc2822: Vec<u8>,
}

/// Split a recipient line into its addresses: core's one recipient
/// tokenizer (`compose_prep::split_recipients`), so the builder splits a
/// list exactly where the recipient check does (`,` `;` and line breaks,
/// never inside a quoted display name like `"Doe, John" <j@d.com>` or inside
/// angle brackets). A list the check accepts is a list this builds.
pub(crate) fn split_address_line(raw: &str) -> Vec<String> {
    crate::recipient_split::split_recipients(raw)
}

/// Parse a recipient string (`split_address_line`) into a list of mailboxes.
/// Empty entries (e.g. trailing commas, "a, ,b") are skipped so a stray
/// comma doesn't cause a send failure.
fn parse_address_list(raw: &str) -> Result<Vec<Mailbox>, String> {
    let mut out = Vec::new();
    for trimmed in split_address_line(raw) {
        let mb: Mailbox = trimmed
            .parse()
            .map_err(|e| format!("{} ({})", e, trimmed))?;
        out.push(mb);
    }
    Ok(out)
}

/// Build the MIME message without sending. Lets callers stage raw bytes in
/// Drafts via IMAP APPEND before the SMTP submission.
pub fn build_mime(account: &ImapConfig, email: &OutgoingEmail) -> Result<BuiltMime, String> {
    build_mime_opts(account, email, false, false)
}

/// Same bytes, for a message that is not going anywhere yet.
///
/// A draft is usually recipient-less for a while — most people write the body
/// before the address — and `build_mime` refuses that, both here and inside
/// lettre, which derives an SMTP envelope at build time and rejects an empty
/// one. Autosave passes `allow_no_recipients: true`: the envelope is forced to
/// the sender (it is never submitted, and it is not part of the bytes), and
/// with no recipients there is simply no `To:` header — an honest draft rather
/// than one addressed to a placeholder.
pub fn build_draft_mime(account: &ImapConfig, email: &OutgoingEmail) -> Result<BuiltMime, String> {
    build_mime_opts(account, email, true, false)
}

/// Editable local drafts reopen their envelope from these bytes. Unlike a
/// frozen scheduled/send message, this local-only copy retains Bcc. Callers
/// must prepare a fresh outgoing message through the existing send owner.
///
/// It is also the one builder that never refuses recipient text. Autosave runs
/// on every typing pause, so To holds `prime@` for a moment and the save must
/// not fail on it; and the draft is reopened from these bytes, so whatever was
/// typed has to come back. To, Cc and Bcc are therefore written as header text
/// after the build (see `recipient_header_line`), never as typed mailboxes.
/// Nothing here is ever submitted: a reopened draft goes through `build_mime`
/// like any other message, and that still refuses a bad address.
pub fn build_local_draft_mime(account: &ImapConfig, email: &OutgoingEmail) -> Result<Vec<u8>, String> {
    // Same for the sender: an alias that is not an address yet still saves. The
    // draft's row keeps it as picked, and that is what a reopen reads From from.
    let is_address = |text: &str| text.parse::<lettre::Address>().is_ok();
    let sendable;
    let account = if is_address(account.from_address()) {
        account
    } else {
        sendable = ImapConfig {
            from_email: (!is_address(&account.email)).then(|| "draft@mailvault.local".to_string()),
            ..account.clone()
        };
        &sendable
    };
    let built = build_mime_opts(account, email, true, true)?;
    let mut raw = built.raw_rfc2822;
    for (name, text) in [
        ("To", Some(email.to.as_str())),
        ("Cc", email.cc.as_deref()),
        ("Bcc", email.bcc.as_deref()),
    ] {
        if let Some(line) = text.and_then(|text| recipient_header_line(name, text)) {
            raw = insert_header_line(raw, name, line);
        }
    }
    // The text exactly as typed, for reopening (see `DRAFT_TYPED_HEADERS`).
    for (header, text) in [
        (DRAFT_TYPED_HEADERS[0].1, Some(email.to.as_str())),
        (DRAFT_TYPED_HEADERS[1].1, email.cc.as_deref()),
        (DRAFT_TYPED_HEADERS[2].1, email.bcc.as_deref()),
    ] {
        if let Some(line) = text.and_then(|text| typed_header_line(header, text)) {
            raw = insert_header_line(raw, header, line);
        }
    }
    Ok(raw)
}

/// The private headers a LOCAL draft keeps the recipient text in, as the user
/// typed it, keyed by the field they restore. The To/Cc/Bcc headers beside
/// them are parsed back into addresses, which loses a trailing comma and, when
/// one entry has no `@`, splits nothing at all; these give the text back
/// whole. Only `build_local_draft_mime` writes them, and `build_mime` and
/// `build_draft_mime` build their headers from scratch, so no sent or
/// scheduled message carries them. A reader (`local_draft_recipients`) prefers
/// them and falls back to the parsed headers when they are absent.
pub const DRAFT_TYPED_HEADERS: [(&str, &str); 3] = [
    ("to", "X-MailVault-Draft-To"),
    ("cc", "X-MailVault-Draft-Cc"),
    ("bcc", "X-MailVault-Draft-Bcc"),
];

/// `Name: value\r\n` with `raw` as the value, or None when it is blank.
/// Control characters, CR and LF among them, become spaces, so the value cannot
/// end its header line or start another; lettre folds it and encodes non-ASCII
/// as RFC 2047, the way it does a Subject.
fn typed_header_line(name: &'static str, raw: &str) -> Option<String> {
    use lettre::message::header::{HeaderName, HeaderValue, Headers};
    let typed: String = raw.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    if typed.trim().is_empty() {
        return None;
    }
    let mut headers = Headers::new();
    headers.insert_raw(HeaderValue::new(HeaderName::new_from_ascii_str(name), typed));
    Some(headers.to_string())
}

/// The recipient text a local draft was saved with: `{"to": ..., "cc": ...,
/// "bcc": ...}`, each key present only when its private header is, decoded
/// from the header. None for bytes that carry none (a draft saved before these
/// headers existed, or made elsewhere).
pub fn local_draft_recipients(raw: &[u8]) -> Option<serde_json::Value> {
    let (headers, _) = mailparse::parse_headers(raw).ok()?;
    let mut out = serde_json::Map::new();
    for (field, header) in DRAFT_TYPED_HEADERS {
        let value = headers.iter().find(|h| h.get_key().eq_ignore_ascii_case(header)).map(|h| h.get_value());
        if let Some(value) = value.filter(|v| !v.trim().is_empty()) {
            out.insert(field.to_string(), serde_json::Value::String(value));
        }
    }
    if out.is_empty() { None } else { Some(serde_json::Value::Object(out)) }
}

fn build_mime_opts(
    account: &ImapConfig,
    email: &OutgoingEmail,
    allow_no_recipients: bool,
    // The editable local draft (`build_local_draft_mime`) and nothing else:
    // attachments keep their exact bytes, and the recipients are not built
    // here at all (the caller writes them as header text).
    local_draft: bool,
) -> Result<BuiltMime, String> {
    // Identity, not credentials: `from_address()` honours the per-account
    // send-as override. Authentication still uses `account.email`.
    let from_address = account.from_address();
    let from_mailbox: Mailbox = {
        let addr: lettre::Address = from_address.parse()
            .map_err(|e| format!("Invalid from email: {}", e))?;
        // Compose falls back to the address as the display name when none is
        // set. lettre RFC 2047-encodes such a name (`@` is not atom-safe) and
        // Purelymail rejects that header ("501 5.1.7 Invalid or unparseable
        // From address"). A name that is just an address says nothing: drop
        // it, and never let it name the login under a send-as override.
        // A control character in the name makes lettre panic while it writes
        // the header (its Display impl errors), so none reach it.
        let name = account.name.as_deref().map(|n| n.replace(char::is_control, " "));
        let name = name.as_deref().map(str::trim).filter(|n| {
            !n.is_empty() && !n.eq_ignore_ascii_case(from_address) && !n.eq_ignore_ascii_case(&account.email)
        });
        Mailbox::new(name.map(String::from), addr)
    };

    let to_mailboxes = if local_draft {
        Vec::new()
    } else {
        parse_address_list(&email.to).map_err(|e| format!("Invalid to address: {}", e))?
    };
    let no_recipients = local_draft
        || (to_mailboxes.is_empty() && email.cc.as_deref().unwrap_or("").trim().is_empty()
            && email.bcc.as_deref().unwrap_or("").trim().is_empty());
    if to_mailboxes.is_empty() && !allow_no_recipients {
        return Err("Invalid to address: no recipients".to_string());
    }

    // Generate a stable Message-ID header. lettre does NOT auto-add one; without
    // it, recipient servers may flag the mail, and we cannot dedupe the
    // optimistic local Sent entry against the server copy by Message-ID header.
    // Message-ID domain follows the From address, not the login — receivers'
    // DMARC/spam heuristics read the From domain.
    //
    // The angle brackets are ours to add: `Message::builder().message_id(Some(v))`
    // is a raw passthrough (lettre only wraps on the `None` branch, where it
    // generates its own id), and RFC 5322 §3.6.4 requires `msg-id = "<" ... ">"`.
    let domain = from_address.splitn(2, '@').nth(1).unwrap_or("mailvault.local");
    let requested = email.message_id.as_deref().filter(|id| {
        let ok = safe_message_id(id);
        if !ok {
            warn!("[smtp] ignoring an unsafe caller Message-ID ({} bytes); generating one", id.len());
        }
        ok
    });
    let msg_id_value = match requested {
        Some(id) => id.to_string(),
        None => format!(
            "<{}.{}@{}>",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            rand::random::<u32>(),
            domain
        ),
    };

    let mut builder = Message::builder()
        .from(from_mailbox.clone())
        .subject(&email.subject)
        .message_id(Some(msg_id_value.clone()));
    if no_recipients {
        // lettre derives the envelope from the headers and refuses an empty
        // one. Force it to the sender: a draft is never submitted, and the
        // envelope never reaches the bytes we write to the vault.
        builder = builder.envelope(
            lettre::address::Envelope::new(Some(from_mailbox.email.clone()), vec![from_mailbox.email.clone()])
                .map_err(|e| format!("Failed to build draft envelope: {}", e))?,
        );
    }
    for mb in to_mailboxes {
        builder = builder.to(mb);
    }
    // Silence unused-import warning for MessageId — we depend on it only to
    // prove at compile time that the header type exists in the current lettre.
    let _phantom_header: Option<MessageId> = None;

    if !local_draft {
        if let Some(ref cc) = email.cc {
            if let Ok(list) = parse_address_list(cc) {
                for mb in list {
                    builder = builder.cc(mb);
                }
            }
        }

        if let Some(ref bcc) = email.bcc {
            if let Ok(list) = parse_address_list(bcc) {
                for mb in list {
                    builder = builder.bcc(mb);
                }
            }
        }
    }

    if let Some(ref reply_to) = email.in_reply_to {
        if !reply_to.is_empty() {
            builder = builder.in_reply_to(reply_to.clone());
        }
    }

    if let Some(ref refs) = email.references {
        if !refs.is_empty() {
            builder = builder.references(refs.clone());
        }
    }

    // Inline images (cid set) nest with the body inside multipart/related;
    // everything else hangs off multipart/mixed. A blank cid is a regular
    // attachment — the HTML has nothing to reference it by.
    let all_attachments: &[OutgoingAttachment] = email.attachments.as_deref().unwrap_or(&[]);
    let (inline, regular): (Vec<&OutgoingAttachment>, Vec<&OutgoingAttachment>) = all_attachments
        .iter()
        .partition(|a| a.cid.as_deref().map_or(false, |c| !c.trim().is_empty()));

    let decoded = |att: &OutgoingAttachment| -> Result<(Vec<u8>, ContentType), String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(att.content.as_bytes())
            .map_err(|e| format!("Invalid base64 for attachment '{}': {}", att.filename, e))?;
        let ct = att
            .content_type
            .as_deref()
            .and_then(|s| ContentType::parse(s).ok())
            .unwrap_or_else(|| ContentType::parse("application/octet-stream").unwrap());
        Ok((bytes, ct))
    };

    let attachment_body = |bytes: Vec<u8>| -> Result<lettre::message::Body, String> {
        if local_draft {
            lettre::message::Body::new_with_encoding(bytes, lettre::message::header::ContentTransferEncoding::Base64)
                .map_err(|_| "local draft attachment encoding failed".into())
        } else { Ok(lettre::message::Body::new(bytes)) }
    };

    // Helper: assemble the body-only section (what the reader sees as the message).
    let body_multipart = if email.html.is_some() && email.text.is_some() {
        Some(
            MultiPart::alternative()
                .singlepart(
                    SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(email.text.clone().unwrap_or_default()),
                )
                .singlepart(
                    SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(email.html.clone().unwrap_or_default()),
                ),
        )
    } else {
        None
    };

    // The body as it gets wrapped: related() and mixed() need `.multipart()` for
    // one and `.singlepart()` for the other.
    enum Body {
        Single(SinglePart),
        Multi(MultiPart),
    }

    let message = if inline.is_empty() && regular.is_empty() {
        // No attachments: unchanged top-level shape.
        if let Some(body) = body_multipart {
            builder
                .multipart(body)
                .map_err(|e| format!("Failed to build multipart message: {}", e))?
        } else if let Some(ref html) = email.html {
            builder
                .header(ContentType::TEXT_HTML)
                .body(html.clone())
                .map_err(|e| format!("Failed to build HTML message: {}", e))?
        } else {
            builder
                .header(ContentType::TEXT_PLAIN)
                .body(email.text.clone().unwrap_or_default())
                .map_err(|e| format!("Failed to build text message: {}", e))?
        }
    } else {
        let mut body = match body_multipart {
            Some(m) => Body::Multi(m),
            None => Body::Single(match email.html {
                Some(ref html) => SinglePart::builder()
                    .header(ContentType::TEXT_HTML)
                    .body(html.clone()),
                None => SinglePart::builder()
                    .header(ContentType::TEXT_PLAIN)
                    .body(email.text.clone().unwrap_or_default()),
            }),
        };

        if !inline.is_empty() {
            // multipart/related: body + each inline image, so the HTML's
            // `cid:` references resolve against siblings, not attachments.
            let mut related = MultiPart::related().build();
            related = match body {
                Body::Multi(m) => related.multipart(m),
                Body::Single(s) => related.singlepart(s),
            };
            for att in &inline {
                let (bytes, ct) = decoded(att)?;
                let cid = att.cid.as_deref().unwrap_or_default().trim().to_string();
                related = related.singlepart(
                    Attachment::new_inline_with_name(cid, att.filename.clone()).body(attachment_body(bytes)?, ct),
                );
            }
            body = Body::Multi(related);
        }

        if !regular.is_empty() {
            // multipart/mixed: body (possibly the related part) + each attachment.
            let mut mixed = MultiPart::mixed().build();
            mixed = match body {
                Body::Multi(m) => mixed.multipart(m),
                Body::Single(s) => mixed.singlepart(s),
            };
            for att in &regular {
                let (bytes, ct) = decoded(att)?;
                mixed = mixed.singlepart(Attachment::new(att.filename.clone()).body(attachment_body(bytes)?, ct));
            }
            body = Body::Multi(mixed);
        }

        match body {
            Body::Multi(m) => builder
                .multipart(m)
                .map_err(|e| format!("Failed to build multipart message: {}", e))?,
            // Unreachable — one of the two lists is non-empty in this branch.
            Body::Single(s) => builder
                .singlepart(s)
                .map_err(|e| format!("Failed to build message: {}", e))?,
        }
    };

    let raw_rfc2822 = match local_draft {
        true => message.formatted(),
        false => email.protected(message.formatted(), from_address)?,
    };
    Ok(BuiltMime { message, raw_rfc2822 })
}

/// Decide implicit-TLS (wrapper) vs STARTTLS. Port 465 is implicit TLS
/// (RFC 8314) whatever the flag says: the account form saves `smtpSecure:false`
/// without asking, so a stored false carries no choice. `Some(true)` forces the
/// wrapper on any other port.
pub(crate) fn use_implicit_tls(smtp_secure: Option<bool>, smtp_port: u16) -> bool {
    smtp_port == 465 || smtp_secure == Some(true)
}

/// The addresses an SMTP server's name resolved to, and whether every one of
/// them is loopback. The connection is then made to exactly these addresses,
/// so "loopback" describes the IP actually connected to, never the name typed
/// into the account: `localhost` reached over 127.0.0.1 is loopback, while a
/// name that resolves (by DNS or a hosts file) to any non-loopback address is
/// not, and keeps full certificate validation. Same rule as IMAP's
/// `all_loopback` in `imap::secure_transport`.
struct SmtpPeer {
    addrs: Vec<std::net::SocketAddr>,
    loopback: bool,
}

/// True only for a non-empty list of addresses that are all loopback.
fn all_loopback(addrs: &[std::net::SocketAddr]) -> bool {
    !addrs.is_empty() && addrs.iter().all(|a| a.ip().is_loopback())
}

/// Resolve `host:port` once, bounded by `timeout`. Callers connect to
/// `addrs` (never to the name again), so the trust decision and the socket
/// agree.
async fn resolve_peer(host: &str, port: u16, timeout: Duration) -> Result<SmtpPeer, String> {
    let lookup = tokio::time::timeout(timeout, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| format!("Resolving SMTP server {}:{} timed out", host, port))?
        .map_err(|e| format!("Could not resolve SMTP server {}:{}: {}", host, port, e))?;
    let addrs: Vec<std::net::SocketAddr> = lookup.collect();
    if addrs.is_empty() {
        return Err(format!("Could not resolve SMTP server {}:{}: no addresses", host, port));
    }
    Ok(SmtpPeer { loopback: all_loopback(&addrs), addrs })
}

/// `MAILVAULT_SMTP_PLAINTEXT=1` drops the TLS requirement so tests can point the
/// client at a plaintext mock SMTP server. Honored ONLY for loopback peers (the
/// caller pairs it with `SmtpPeer::loopback`) — otherwise the variable would be a
/// TLS-downgrade vector in a shipped binary. Same hatch, same rule, as
/// `MAILVAULT_IMAP_PLAINTEXT` on the IMAP side.
fn plaintext_requested() -> bool {
    std::env::var("MAILVAULT_SMTP_PLAINTEXT").as_deref() == Ok("1")
}

/// TLS for a loopback SMTP server (Proton Mail Bridge, self-signed): no chain
/// check, since no CA vouches for it, but the handshake signature is still
/// verified, and every caller must pass the connection to
/// `check_loopback_pin` before it authenticates. Never used for another host.
fn loopback_tls_params(host: &str, port: u16) -> Result<TlsParameters, String> {
    TlsParameters::builder(host.to_string())
        .dangerous_accept_invalid_certs(true)
        .build_rustls()
        .map_err(|e| smtp_tls_failure(host, port, &e.to_string()))
}

/// A failed SMTP TLS setup, handshake or pin check, worded as IMAP words its
/// own (`net::tls_failure_reason`): a fixed reason, which is all the app and
/// the warn line see. The TLS library's text (alert names, verifier state,
/// fingerprints) goes to a `debug!` line only, off by default (CASA 4.1.4 /
/// 6.2.1). "TLS handshake" and, for a certificate, "certificate" stay in the
/// text: `net::classify_connection_error` and the app's connection messages
/// key on them.
fn smtp_tls_failure(host: &str, port: u16, detail: &str) -> String {
    let reason = crate::net::tls_failure_reason(detail);
    warn!("[smtp] TLS handshake with {}:{} failed: {}", host, port, reason);
    debug!("[smtp] TLS handshake with {}:{} failed, library detail: {}", host, port, detail);
    // Not "TLS handshake with": that is IMAP's connect-step marker, which
    // `net::looks_like_network_down` reads as a possible outage.
    format!("SMTP server {}:{}: TLS handshake failed: {}", host, port, reason)
}

/// Whether a lettre error's text is a TLS failure. lettre words its own TLS
/// errors "tls error: ...", but a rustls handshake failure reaches it through
/// its connection step, as "Connection error: <rustls's words>", and a TLS 1.3
/// alert sent after the handshake through its first read, as "network error:
/// <rustls's words>". A server's
/// reply is "permanent error (...)" or "transient error (...)", never either.
fn is_smtp_tls_failure(lower: &str) -> bool {
    // rustls's `Error` and `CertificateError` texts, and the TLS layer's own.
    const NEEDLES: [&str; 11] = [
        "certificate",
        "fatal alert",
        "handshake",
        "peer is incompatible",
        "peer misbehaved",
        "corrupt message",
        "peer sent",
        "cannot decrypt peer",
        "server name type",
        "tls",
        "ssl",
    ];
    lower.starts_with("tls error")
        || ((lower.starts_with("connection error") || lower.starts_with("network error"))
            && NEEDLES.iter().any(|n| lower.contains(n)))
}

/// The leaf certificate a loopback SMTP server presented on `conn` must be the
/// one pinned for `host:port` (`tls_pin`; the first connection pins it).
/// Runs after the TLS handshake and before AUTH, so a mismatch sends nothing.
fn check_loopback_pin(
    conn: &lettre::transport::smtp::client::AsyncSmtpConnection,
    host: &str,
    port: u16,
) -> Result<(), String> {
    let leaf = conn
        .peer_certificate()
        .map_err(|e| smtp_tls_failure(host, port, &format!("the local server's certificate could not be read: {}", e)))?;
    crate::tls_pin::PinStore::global()
        .verify(&crate::tls_pin::endpoint(host, port), &leaf)
        .map_err(|e| smtp_tls_failure(host, port, &e))
}

/// Login credentials and mechanisms: XOAUTH2 with the access token, else the
/// password with lettre's defaults. Always the login address, never the
/// send-as override.
fn smtp_credentials(account: &ImapConfig) -> Result<(Credentials, Vec<Mechanism>), String> {
    if account.is_oauth2() {
        let token = account.oauth_token_for(account.smtp_host.as_deref().unwrap_or_default())?;
        Ok((Credentials::new(account.email.clone(), token.to_string()), vec![Mechanism::Xoauth2]))
    } else {
        let password = account
            .password
            .as_deref()
            .ok_or_else(|| "Password missing for SMTP".to_string())?;
        Ok((
            Credentials::new(account.email.clone(), password.to_string()),
            lettre::transport::smtp::authentication::DEFAULT_MECHANISMS.to_vec(),
        ))
    }
}

/// True when the server refused the *sender* identity rather than the login or
/// the recipient. Providers word this differently (Postfix "Sender address
/// rejected", Fastmail "not owned by", Microsoft "SendAsDenied", Gmail "not
/// allowed to send as"), so match on the phrases rather than the status code —
/// bare 550 is also "recipient mailbox unavailable" and must not be caught.
fn is_send_as_rejection(lower: &str) -> bool {
    const MARKERS: [&str; 7] = [
        "sender address rejected",
        "not owned by",
        "sendasdenied",
        "not allowed to send as",
        "sender not allowed",
        "sender address is not",
        "553",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// Map a raw lettre SMTP error string to a human-readable message. Kept pure
/// (takes the stringified error) so the classification is unit-testable.
/// `from_addr` is the identity we tried to send as — the send-as branch names
/// it, because "which address was refused" is the whole question there.
fn friendly_smtp_error(host: &str, port: u16, from_addr: &str, err_str: &str) -> String {
    let lower = err_str.to_lowercase();
    // Ordered before the auth branch: a send-as refusal often carries "5.7.1
    // ... authorized", which would otherwise read as a password problem.
    if is_send_as_rejection(&lower) {
        format!(
            "{} refused to send as {} — the address must be an alias this login is authorized to send from.",
            host, from_addr
        )
    } else if is_smtp_tls_failure(&lower) {
        // Before the auth and DNS branches: a certificate's text can name its
        // DNS names, and rustls's words are not the user's.
        smtp_tls_failure(host, port, err_str)
    } else if lower.contains("auth") || lower.contains("535") || lower.contains("credential") {
        format!(
            "Authentication failed for {}:{} — check your email and password.",
            host, port
        )
    } else if lower.contains("timed out") || lower.contains("timeout") {
        format!("Connection to {}:{} timed out.", host, port)
    } else if lower.contains("dns") || lower.contains("resolve") || lower.contains("lookup") {
        format!("Could not resolve SMTP host {}.", host)
    } else {
        format!("SMTP connection to {}:{} failed: {}", host, port, err_str)
    }
}

/// The code a refused recipient's message starts with: the app has words for it
/// (`errors.E_RECIPIENT_REFUSED`), and the phone's outbox keeps its own code for it.
pub const RECIPIENT_REFUSED: &str = "E_RECIPIENT_REFUSED";

/// A 5xx at RCPT TO is about that address, not the connection: its words name the address and
/// carry the server's reply. What reads as a sign-in or send-as problem keeps its own.
fn recipient_error(friendly: String, to: &lettre::Address, e: &lettre::transport::smtp::Error) -> String {
    match e.status() {
        Some(code) if e.is_permanent() && friendly.starts_with("SMTP connection to ") => {
            let said = std::error::Error::source(e).map(|s| s.to_string()).unwrap_or_default();
            format!("{RECIPIENT_REFUSED}: The server refused the recipient {to}: {code} {said}").trim_end().to_string()
        }
        _ => friendly,
    }
}

/// What a send says when only a new sign-in can help (a Graph token Microsoft
/// refused, a scheduled send's expired token that could not be renewed). Also
/// the marker `is_terminal_send_error` reads, so the two never drift.
pub const SIGN_IN_AGAIN: &str = "Sign in to this account again under Settings, Accounts, then try again.";

/// The size refusal's marker, likewise.
const GRAPH_SIZE_LIMIT: &str = "the limit is 4 MB";

/// The marker of a Graph send that got no answer after the request left: the
/// message may have gone out, so it is never sent again on its own.
const MAY_HAVE_GONE_OUT: &str = "the message may have gone out";

/// Map a Graph `sendMail` failure to what the user reads. Never the SMTP
/// "Authentication failed for smtp.office365.com" wording: no SMTP server was
/// involved. `from_addr` is the identity sent as, `login` the account.
fn friendly_graph_send_error(login: &str, from_addr: &str, err: &SendMailError) -> String {
    match err {
        SendMailError::TooLarge { encoded_bytes } => format!(
            "This message is too large to send through Microsoft: {:.1} MB once encoded, and {}. Remove some attachments and try again.",
            *encoded_bytes as f64 / (1024.0 * 1024.0),
            GRAPH_SIZE_LIMIT
        ),
        // The request left, and no answer came: Graph may have taken it, and
        // a second try would send it twice. Only Sent can tell.
        SendMailError::Transport { maybe_sent: true, timed_out, .. } => format!(
            "{}. Check Sent before trying again: {}.",
            if *timed_out {
                "Microsoft did not answer the send in time (timed out)"
            } else {
                "The connection to Microsoft broke before it confirmed the send"
            },
            MAY_HAVE_GONE_OUT
        ),
        SendMailError::Transport { detail, .. } => format!("Could not reach Microsoft to send the message: {}", detail),
        SendMailError::Refused { status, code, message, retry_after } => {
            let said = format!("{} {}", code.as_deref().unwrap_or(""), message.as_deref().unwrap_or("")).to_lowercase();
            // Ordered before the 403 branch: Graph refuses a sender with 403 too.
            if said.contains("sendasdenied") {
                format!(
                    "Microsoft refused to send as {}. The address must be one this account is allowed to send from.",
                    from_addr
                )
            } else if matches!(status, 401 | 403) {
                format!("Microsoft did not accept the sign-in for {} when sending. {}", login, SIGN_IN_AGAIN)
            } else if *status == 413 {
                format!("This message is too large to send through Microsoft: {}. Remove some attachments and try again.", GRAPH_SIZE_LIMIT)
            } else if *status == 429 {
                match retry_after {
                    Some(secs) => format!(
                        "Microsoft is limiting how much this account can send right now (HTTP 429). Try again in {} seconds.",
                        secs
                    ),
                    None => "Microsoft is limiting how much this account can send right now (HTTP 429). Try again in a few minutes."
                        .to_string(),
                }
            } else if *status >= 500 {
                format!("Microsoft could not send the message right now (HTTP {}). Try again in a moment.", status)
            } else {
                let detail = [code.as_deref(), message.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(": ");
                if detail.is_empty() {
                    format!("Microsoft did not accept the message (HTTP {}).", status)
                } else {
                    format!("Microsoft did not accept the message (HTTP {}: {}).", status, detail)
                }
            }
        }
    }
}

/// A send failure no retry may follow: a login the server refused, a sender
/// it will not send as, a message over Graph's or a JMAP server's size limit,
/// a JMAP account that cannot send at all or refused this message, and a
/// Graph or JMAP send that may already have gone out (a retry would send it
/// twice). Everything else (a connection that never opened, a throttle, a
/// server fault) is worth another try. Scheduled Send's retry ladder reads this.
pub fn is_terminal_send_error(msg: &str) -> bool {
    msg.contains("Authentication failed for")
        || msg.contains("refused to send as")
        || msg.contains(SIGN_IN_AGAIN)
        || msg.contains(GRAPH_SIZE_LIMIT)
        || msg.contains(MAY_HAVE_GONE_OUT)
        || is_terminal_jmap_send_error(msg)
}

/// The JMAP codes `is_terminal_send_error` ends a send on: credentials the
/// server refused or that are missing, no identity for the From address, no
/// submission right, a message over `maxSizeUpload`, and a submission the
/// server refused for the message itself (`E_JMAP_SUBMIT:<SetError type>`,
/// RFC 8621 §7.5). A submission refused for any other reason (`serverFail`)
/// is worth another try.
fn is_terminal_jmap_send_error(msg: &str) -> bool {
    const REFUSALS: [&str; 8] = [
        "forbiddenFrom",
        "forbiddenMailFrom",
        "forbiddenToSend",
        "tooManyRecipients",
        "noRecipients",
        "invalidRecipients",
        "invalidEmail",
        "tooLarge",
    ];
    if ["E_JMAP_AUTH:", "E_JMAP_NO_IDENTITY:", "E_JMAP_NO_SUBMISSION:", "E_JMAP_TOO_LARGE:"].iter().any(|code| msg.starts_with(code)) {
        return true;
    }
    msg.strip_prefix("E_JMAP_SUBMIT:")
        .map(|rest| rest.split(':').next().unwrap_or_default())
        .is_some_and(|kind| REFUSALS.contains(&kind))
}

/// `raw` with a `Bcc:` header naming `bcc`, unless it already has one (then it
/// is the message's own and is left alone) or there is no one to name.
///
/// Graph has no envelope: it reads recipients off the headers, so a Bcc kept
/// out of the bytes (lettre's default, and what a frozen scheduled message
/// holds) is a recipient who gets nothing. The header is lettre's own
/// encoding (RFC 2047 names, folded lines), placed at the end of the header
/// block.
fn with_bcc_header(raw: Vec<u8>, bcc: &[Mailbox]) -> Vec<u8> {
    if bcc.is_empty() {
        return raw;
    }
    let mut headers = lettre::message::header::Headers::new();
    headers.set(lettre::message::header::Bcc::from(bcc.iter().cloned().collect::<lettre::message::Mailboxes>()));
    insert_header_line(raw, "Bcc", headers.to_string())
}

/// `Name: value\r\n` for the recipient text of a LOCAL draft, or None when
/// there is none. A valid entry is rendered by lettre exactly as a typed
/// mailbox would be (a non-ASCII display name becomes an RFC 2047 encoded
/// word, quoted where needed). An entry that does not parse (`prime@`, `bad`,
/// `Zoë <zoe@x`) is kept as typed, with control characters, CR and LF among
/// them, replaced by spaces and any non-ASCII encoded the way lettre encodes a
/// Subject. The value therefore cannot end its header line or start another.
/// Empty entries are skipped, as for a valid list.
fn recipient_header_line(name: &str, raw: &str) -> Option<String> {
    use lettre::message::header::{HeaderName, HeaderValue, Headers, To};
    // lettre writes `To: value\r\n`, the value already folded.
    let value_of = |headers: Headers| {
        let text = headers.to_string();
        text.strip_prefix("To: ").and_then(|t| t.strip_suffix("\r\n")).map(str::to_string)
    };
    let mut value = String::new();
    // Width of the line being written, to fold between entries near 76.
    let mut column = name.len() + 2;
    for token in split_address_line(raw) {
        let piece = match token.parse::<Mailbox>() {
            Ok(mailbox) => {
                let mut headers = Headers::new();
                headers.set(To::from(std::iter::once(mailbox).collect::<lettre::message::Mailboxes>()));
                value_of(headers)
            }
            Err(_) => {
                let typed: String = token.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
                let mut headers = Headers::new();
                headers.insert_raw(HeaderValue::new(HeaderName::new_from_ascii_str("To"), typed));
                value_of(headers)
            }
        };
        let Some(piece) = piece else { continue };
        if !value.is_empty() {
            value.push(',');
            let first_line = piece.split("\r\n").next().unwrap_or("").len();
            if column + 1 + first_line > 76 {
                value.push_str("\r\n ");
                column = 1;
            } else {
                value.push(' ');
                column += 2;
            }
        }
        value.push_str(&piece);
        column = match piece.rfind("\r\n") {
            Some(at) => piece.len() - at - 2,
            None => column + piece.len(),
        };
    }
    if value.is_empty() { None } else { Some(format!("{name}: {value}\r\n")) }
}

/// Put one CRLF-terminated header line at the end of `raw`'s header block, in
/// the block's own line ending, unless a header of that name is already there
/// (the message's own wins).
fn insert_header_line(raw: Vec<u8>, name: &str, line: String) -> Vec<u8> {
    // The first blank line ends the header block, whichever line ending it
    // has: a CRLF one further down a bare-LF message is in its body.
    let crlf_end = raw.windows(4).position(|w| w == b"\r\n\r\n");
    let lf_end = raw.windows(2).position(|w| w == b"\n\n");
    let (block_end, crlf) = match (crlf_end, lf_end) {
        (Some(c), Some(l)) if l < c => (Some(l + 1), false),
        (Some(c), _) => (Some(c + 2), true),
        (None, Some(l)) => (Some(l + 1), false),
        (None, None) => (None, true),
    };
    let block = &raw[..block_end.unwrap_or(0)];
    let prefix = format!("{name}:");
    let present = block
        .split(|b| *b == b'\n')
        .any(|l| l.len() >= prefix.len() && l[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes()));
    if present {
        return raw;
    }
    let line = if crlf { line } else { line.replace("\r\n", "\n") };
    let at = block_end.unwrap_or(0);
    let mut out = Vec::with_capacity(raw.len() + line.len());
    out.extend_from_slice(&raw[..at]);
    out.extend_from_slice(line.as_bytes());
    out.extend_from_slice(&raw[at..]);
    out
}

/// The Message-ID header's value as written (brackets kept), if any.
fn message_id_of(raw: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    text.lines()
        .take_while(|l| !l.is_empty())
        .find(|l| l.to_ascii_lowercase().starts_with("message-id:"))
        .map(|l| l.splitn(2, ':').nth(1).unwrap_or("").trim().to_string())
        .filter(|v| !v.is_empty())
}

/// The display name in the From header of `raw`, as the message was built:
/// what a draft's `from` must carry to match it. Read from the bytes, not
/// the account, because a frozen message was built under the name of the
/// address it was written for (an alias has its own).
fn from_name_of(raw: &[u8]) -> Option<String> {
    let (headers, _) = mailparse::parse_headers(raw).ok()?;
    let from = headers.iter().find(|h| h.get_key().eq_ignore_ascii_case("From"))?;
    match mailparse::addrparse_header(from).ok()?.first()? {
        mailparse::MailAddr::Single(info) => info.display_name.clone().filter(|n| !n.trim().is_empty()),
        _ => None,
    }
}

/// Send through Microsoft Graph instead of SMTP. An Outlook.com account signed
/// in with Microsoft holds a Graph token that SMTP refuses (discussion #22),
/// so `send_built` and `send_raw` both branch here for it, before anything
/// asks for an SMTP host it does not need.
async fn send_via_graph(account: &ImapConfig, raw: Vec<u8>, bcc: &[Mailbox], keep: bool) -> Result<SendResult, String> {
    let raw = with_bcc_header(raw, bcc);
    let Some(token) = account.access_token.as_deref().filter(|t| !t.is_empty()) else {
        return Err(format!("There is no Microsoft sign-in for {} to send with. {}", account.email, SIGN_IN_AGAIN));
    };
    // The SMTP path's budget: a minute, plus a second per 50 KB, capped.
    let timeout = Duration::from_secs(60 + (raw.len() / 50_000) as u64).min(Duration::from_secs(600));
    let client = GraphClient::for_send(token).for_account(&account.email);
    // `sendMail` sends as the mailbox whatever the MIME's From says: an
    // address other than the login goes out as a draft with that `from`.
    let from = account.from_address();
    let as_login = from.eq_ignore_ascii_case(account.email.trim());
    info!(
        "[smtp] Sending {} bytes via Microsoft Graph ({})",
        raw.len(),
        if as_login && keep { "sendMail" } else { "draft" }
    );
    let name = from_name_of(&raw);
    let message_id = message_id_of(&raw).unwrap_or_default();
    let mut waits = LOST_WAITS.iter();
    loop {
        let sent = if as_login && keep {
            client.send_mime(&raw, timeout).await
        } else {
            client.send_mime_as(&raw, (!as_login).then_some((from, name.as_deref())), keep, timeout).await
        };
        let Err(e) = sent else { break };
        match &e {
            SendMailError::Transport { maybe_sent: false, timed_out: false, detail } => {
                if let Some(wait) = waits.next() {
                    warn!("[send] the connection to Microsoft was lost before the message went out, trying again: {detail}");
                    tokio::time::sleep(*wait).await;
                    continue;
                }
            }
            SendMailError::Transport { maybe_sent: true, .. } if !message_id.is_empty() => {
                let look = || async { Ok(!client.find_by_internet_message_id("sentitems", &message_id).await?.is_empty()) };
                if in_sent(look).await {
                    break;
                }
            }
            _ => {}
        }
        return Err(friendly_graph_send_error(&account.email, from, &e));
    }
    info!("Email sent via Microsoft Graph: {}", message_id);
    Ok(SendResult { message_id, raw_rfc2822: raw, server_saved_sent: true })
}

// ── JMAP (RFC 8621 §7: Identity, EmailSubmission) ───────────────────────────

/// The budget for a JMAP `EmailSubmission/set`: a minute, plus a second per
/// 50 KB, capped (the SMTP and Graph send sizing).
fn jmap_send_timeout(bytes: usize) -> Duration {
    Duration::from_secs(60 + (bytes / 50_000) as u64).min(Duration::from_secs(600))
}

/// A JMAP session of its own for `account` (ruling R2: core cannot reach the
/// daemon's `JmapSessions`), every request shown in Network Activity under
/// `purpose`. A JMAP account with no usable credentials (`jmap_auth()` is
/// `None`) is `E_JMAP_AUTH` before any request leaves.
async fn jmap_connect(account: &ImapConfig, purpose: &'static str) -> Result<JmapClient, String> {
    let Some(auth) = account.jmap_auth() else {
        return Err(format!("E_JMAP_AUTH: there is no password or API token for {} to send with", account.email));
    };
    let url = account.jmap_session_url.as_deref().unwrap_or_default().trim().to_string();
    with_purpose(purpose, JmapClient::connect(&url, auth, &account.email)).await.map_err(|e| e.to_string())
}

fn jmap_no_submission(account: &ImapConfig) -> String {
    format!(
        "E_JMAP_NO_SUBMISSION: the server does not let {} send with these credentials (an API token needs the Submission scope)",
        account.email
    )
}

/// The identities `account` may send as (`Identity/get`), for the alias list.
/// Needs the submission capability, as sending does.
pub async fn jmap_identities(account: &ImapConfig) -> Result<Vec<Identity>, String> {
    let client = jmap_connect(account, crate::net_activity::ALIAS_LOOKUP_PURPOSE).await?;
    if !client.has_submission() {
        return Err(jmap_no_submission(account));
    }
    client.identities().await.map_err(|e| e.to_string())
}

/// The identity to send `from` as: the one with exactly that address
/// (case-insensitive), else a wildcard `*@<from's domain>`. `None` when the
/// server lists neither: it would refuse the submission.
///
/// The brief's third rule (the login's identity when From is the login) is
/// the first rule for that address, so it needs no branch of its own.
fn pick_identity<'a>(identities: &'a [Identity], from: &str) -> Option<&'a Identity> {
    let from = from.trim();
    if let Some(exact) = identities.iter().find(|i| i.email.trim().eq_ignore_ascii_case(from)) {
        return Some(exact);
    }
    let (_, domain) = from.rsplit_once('@')?;
    identities
        .iter()
        .find(|i| i.email.trim().strip_prefix("*@").is_some_and(|d| d.eq_ignore_ascii_case(domain)))
}

/// What a failed `EmailSubmission/set` means: the error, and whether the
/// imported copy may be destroyed. `None` is the send's own clock running out.
///
/// Only an answer is a refusal: a method error or SetError
/// (`E_JMAP_SUBMIT:<type>`), a 401/403 or 429/503 the server answered
/// instead, or another 3xx or 4xx status (`Protocol("HTTP 3xx/4xx")`): the
/// request was turned away before any method ran (RFC 8620 §3.6.1), so
/// nothing was sent (`E_JMAP_SUBMIT:serverFail`). No answer (a transport
/// failure or the clock), a 5xx, and an answer that does not read
/// (`Protocol`) mean the request may have reached the server and the message
/// may be out, `onSuccessUpdateEmail` may already have filed it in Sent:
/// worded `MAY_HAVE_GONE_OUT` (terminal, never retried) and kept.
fn jmap_submit_failure(err: Option<&JmapError>) -> (String, bool) {
    match err {
        None => (
            format!("The mail server did not confirm the send in time (timed out). Check Sent before trying again: {MAY_HAVE_GONE_OUT}."),
            false,
        ),
        Some(JmapError::Protocol(m)) if http_refusal(m) => {
            (format!("E_JMAP_SUBMIT:serverFail: the server turned the request away ({m})"), true)
        }
        Some(e @ (JmapError::Transport(_) | JmapError::Protocol(_))) => (
            format!("The mail server did not confirm the send ({e}). Check Sent before trying again: {MAY_HAVE_GONE_OUT}."),
            false,
        ),
        Some(JmapError::Method { kind, description }) => (
            format!("E_JMAP_SUBMIT:{kind}: {}", description.as_deref().unwrap_or("the server refused the message")),
            true,
        ),
        Some(e) => (e.to_string(), true),
    }
}

/// `Protocol("HTTP <status>")` for a 3xx or 4xx status: the client's own
/// wording of a status line with no JMAP problem body (`check_status`).
fn http_refusal(m: &str) -> bool {
    m.strip_prefix("HTTP ").and_then(|s| s.trim().parse::<u16>().ok()).is_some_and(|s| (300..500).contains(&s))
}

/// JSON Pointer escaping for a patch path segment (RFC 6901).
fn jmap_pointer(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

/// Send through JMAP instead of SMTP (RFC 8621 §7.5): a JMAP account has no
/// SMTP server. `send_built` and `send_raw` both branch here for it.
///
/// 1. The identity for `account.from_address()` (`pick_identity`), else
///    `E_JMAP_NO_IDENTITY` before anything is uploaded.
/// 2. `bcc` written into the bytes (`with_bcc_header`, as for Graph) and no
///    `envelope`: the server takes the recipients from To, Cc and Bcc and
///    strips Bcc on delivery. The Sent copy keeps the Bcc line.
/// 3. Upload, then `Email/import` into the role=drafts mailbox with `$seen`
///    and `$draft`; with no drafts mailbox, straight into Sent with `$seen`.
/// 4. `EmailSubmission/set` for that email, its `onSuccessUpdateEmail` moving
///    it from Drafts to Sent and dropping `$draft`. Sent is the role=sent
///    mailbox, else the inbox (a server with no Sent mailbox still keeps a
///    copy); an account with neither is refused before the upload.
///
/// A refused submission destroys the imported copy, so a retry does not leave
/// a second one; a submission with no answer within `timeout` may have gone
/// out (`jmap_submit_failure`). The imported id is not recorded as the
/// daemon's own (ruling R2): it ends in Sent, which never counts as arrival.
pub async fn send_via_jmap(
    account: &ImapConfig,
    raw: Vec<u8>,
    bcc: &[Mailbox],
    timeout: Duration,
) -> Result<SendResult, String> {
    jmap_send(account, with_bcc_header(raw, bcc), None, true, timeout).await
}

/// `only`: the one address `raw` goes to, whoever its headers name (a Bcc person's own copy of an
/// encrypted mail). `keep`: file it in Sent, else nothing of it stays on the server.
async fn jmap_send(account: &ImapConfig, raw: Vec<u8>, only: Option<&Mailbox>, keep: bool, timeout: Duration) -> Result<SendResult, String> {
    let client = jmap_connect(account, "send").await?;
    if !client.has_submission() {
        return Err(jmap_no_submission(account));
    }
    let from = account.from_address();
    let identities = client.identities().await.map_err(|e| e.to_string())?;
    let Some(identity) = pick_identity(&identities, from) else {
        return Err(format!("E_JMAP_NO_IDENTITY: the server lists no identity for {from}, so it will not send as that address"));
    };

    let (boxes, _) = client.mailboxes().await.map_err(|e| e.to_string())?;
    let role = |r: &str| {
        boxes.iter().find(|m| m.role.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(r))).map(|m| m.id.clone())
    };
    let drafts = role("drafts");
    let Some(sent) = role("sent").or_else(|| role("inbox")) else {
        return Err("E_JMAP_PROTOCOL: the account has no Sent mailbox and no Inbox to keep the sent copy in".to_string());
    };

    let max_upload = client.limits().max_size_upload;
    if raw.len() as u64 > max_upload {
        return Err(format!(
            "E_JMAP_TOO_LARGE: this message is {} bytes and the server takes at most {} bytes",
            raw.len(),
            max_upload
        ));
    }
    info!("[smtp] Sending {} bytes via JMAP (EmailSubmission) as identity {}", raw.len(), identity.id);
    let blob_id = client.upload(&raw).await.map_err(|e| e.to_string())?;
    let (target, keywords) = match &drafts {
        Some(d) => (d.clone(), vec!["$seen".to_string(), "$draft".to_string()]),
        None => (sent.clone(), vec!["$seen".to_string()]),
    };
    let mut imported = client.import(&blob_id, &[target.clone()], &keywords, None).await;
    if matches!(imported, Err(JmapError::Transport(_))) {
        // The lost request may have filed it: a second copy would stay in Drafts.
        tokio::time::sleep(LOST_WAITS[0]).await;
        let filed = match client.find_message_id_in(&target, &raw).await.map_err(|e| e.to_string())? {
            Some(id) => {
                // Not a draft of the user's that shares the Message-ID.
                let got = client.get_emails(std::slice::from_ref(&id), &["id", "blobId"]).await.map_err(|e| e.to_string())?;
                got.list.iter().any(|m| m["blobId"] == blob_id.as_str()).then_some(id)
            }
            None => None,
        };
        imported = match filed {
            Some(id) => Ok(ImportResult::Created(Imported { id, blob_id: blob_id.clone(), size: raw.len() as u64 })),
            None => client.import(&blob_id, &[target], &keywords, None).await,
        };
    }
    let (email_id, ours) = match imported.map_err(|e| e.to_string())? {
        ImportResult::Created(imported) => (imported.id, true),
        // The server already holds this message (a Message-ID dedupe): send
        // that one, and never destroy it, it is not this send's.
        ImportResult::AlreadyExists { existing_id } => (existing_id, false),
    };
    let on_success = match &drafts {
        Some(d) if *d != sent => {
            let mut patch = serde_json::Map::new();
            patch.insert(format!("mailboxIds/{}", jmap_pointer(d)), serde_json::Value::Null);
            patch.insert(format!("mailboxIds/{}", jmap_pointer(&sent)), serde_json::Value::Bool(true));
            patch.insert("keywords/$draft".to_string(), serde_json::Value::Null);
            serde_json::Value::Object(patch)
        }
        Some(_) => serde_json::json!({"keywords/$draft": null}),
        None => serde_json::Value::Null,
    };

    let envelope = only.map(|to| serde_json::json!({"mailFrom": {"email": from}, "rcptTo": [{"email": to.email.to_string()}]}));
    let on_success = if keep { on_success } else { serde_json::Value::Null };
    let failure = match tokio::time::timeout(timeout, client.submit(&email_id, &identity.id, envelope, on_success, keep)).await {
        Ok(Ok(submission_id)) => {
            info!("[smtp] JMAP submission {} created for email {}", submission_id, email_id);
            None
        }
        Ok(Err(e)) => Some(jmap_submit_failure(Some(&e))),
        Err(_) => Some(jmap_submit_failure(None)),
    };
    if let Some((msg, refused)) = failure {
        // Only the submission takes the copy out of Drafts (or, not kept, off the server).
        let moved = drafts.as_ref().filter(|d| **d != sent);
        if let (false, Some(drafts)) = (refused, moved) {
            let look = || async {
                let got = client.get_emails(std::slice::from_ref(&email_id), &["id", "mailboxIds"]).await.map_err(|e| e.to_string())?;
                Ok(match got.list.first() {
                    Some(email) => email["mailboxIds"][drafts].is_null() && !email["mailboxIds"][&sent].is_null(),
                    None => !keep,
                })
            };
            if in_sent(look).await {
                let message_id = message_id_of(&raw).unwrap_or_default();
                return Ok(SendResult { message_id, raw_rfc2822: raw, server_saved_sent: true });
            }
        }
        if refused && ours {
            match client.destroy(std::slice::from_ref(&email_id)).await {
                Ok(outcome) if outcome.failed.is_empty() => {}
                Ok(outcome) => warn!("[smtp] could not destroy the unsent JMAP copy {}: {:?}", email_id, outcome.failed),
                Err(e) => warn!("[smtp] could not destroy the unsent JMAP copy {}: {}", email_id, e),
            }
        }
        return Err(msg);
    }

    let message_id = message_id_of(&raw).unwrap_or_default();
    info!("Email sent via JMAP: {}", message_id);
    Ok(SendResult { message_id, raw_rfc2822: raw, server_saved_sent: true })
}

/// Build the lettre async SMTP transport (TLS mode by flag/port + credentials).
/// Shared by send and the connectivity test so the two never drift.
/// `plaintext_to`: the loopback address the plaintext test hatch dials (the
/// resolved one, never the name), `None` for TLS with full validation.
fn build_transport(
    account: &ImapConfig,
    io_timeout: Duration,
    plaintext_to: Option<std::net::SocketAddr>,
) -> Result<AsyncSmtpTransport<Tokio1Executor>, String> {
    let smtp_host = account
        .smtp_host
        .as_deref()
        .ok_or_else(|| "SMTP host not configured".to_string())?;
    let smtp_port = account.smtp_port.unwrap_or(587);

    let transport = if let Some(addr) = plaintext_to.filter(|a| a.ip().is_loopback()) {
        warn!(
            "[smtp] MAILVAULT_SMTP_PLAINTEXT=1 — TLS DISABLED for loopback {}:{} ({})",
            smtp_host, smtp_port, addr
        );
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(addr.ip().to_string())
            .port(addr.port())
            .timeout(Some(io_timeout))
    } else {
        if plaintext_requested() {
            warn!("[smtp] MAILVAULT_SMTP_PLAINTEXT=1 ignored — {} is not loopback", smtp_host);
        }
        // Full validation, loopback included: `test_connection` sends a loopback
        // server through `loopback_test_connection`, which checks its pin.
        let tls_params = TlsParameters::builder(smtp_host.to_string())
            .build_rustls()
            .map_err(|e| smtp_tls_failure(smtp_host, smtp_port, &e.to_string()))?;

        if use_implicit_tls(account.smtp_secure, smtp_port) {
            AsyncSmtpTransport::<Tokio1Executor>::relay(smtp_host)
                .map_err(|e| format!("SMTP relay error: {}", e))?
                .port(smtp_port)
                .tls(Tls::Wrapper(tls_params))
                .timeout(Some(io_timeout))
        } else {
            AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(smtp_host)
                .map_err(|e| format!("SMTP STARTTLS relay error: {}", e))?
                .port(smtp_port)
                .tls(Tls::Required(tls_params))
                .timeout(Some(io_timeout))
        }
    };

    let transport = if account.is_oauth2() {
        let token = account.oauth_token_for(account.smtp_host.as_deref().unwrap_or_default())?;
        // Login address, deliberately NOT from_address() — a send-as override
        // changes the identity on the envelope, never who we authenticate as.
        transport
            .credentials(Credentials::new(account.email.clone(), token.to_string()))
            .authentication(vec![Mechanism::Xoauth2])
            .build()
    } else {
        let password = account
            .password
            .as_deref()
            .ok_or_else(|| "Password missing for SMTP".to_string())?;
        // Login address, deliberately NOT from_address() — see above.
        transport
            .credentials(Credentials::new(account.email.clone(), password.to_string()))
            .build()
    };

    Ok(transport)
}

/// One Network Activity event for one SMTP conversation (lettre connects
/// per send), recorded when dropped: set its result once the send settles.
fn smtp_event(account: &ImapConfig, host: &str, port: u16, purpose: &str, bytes_up: u64) -> Pending {
    let mut ev = NetEvent::out(Protocol::Smtp, host, port, purpose);
    ev.account = Some(account.email.clone());
    ev.bytes_up = bytes_up;
    Pending::new(ev)
}

fn settle<T, E: std::fmt::Display>(mut conn: Pending, out: &Result<T, E>) {
    conn.ev.result = match out {
        Ok(_) => "ok".into(),
        Err(e) => e.to_string(),
    };
}

/// Verify SMTP connectivity + auth handshake without sending mail. Uses
/// lettre's `test_connection` (EHLO + handshake) on the built transport.
pub async fn test_connection(account: &ImapConfig) -> Result<(), String> {
    let smtp_host = account
        .smtp_host
        .as_deref()
        .ok_or_else(|| "SMTP host not configured".to_string())?
        .to_string();
    let smtp_port = account.smtp_port.unwrap_or(587);

    // Loopback is decided from the resolved addresses, not the name. A name
    // that does not resolve goes the strict way, where lettre reports it.
    let peer = resolve_peer(&smtp_host, smtp_port, Duration::from_secs(15)).await.ok();
    let loopback_addrs = peer.filter(|p| p.loopback).map(|p| p.addrs);
    if let (Some(addrs), false) = (&loopback_addrs, plaintext_requested()) {
        let conn = smtp_event(account, &smtp_host, smtp_port, "account setup", 0);
        let tested = loopback_test_connection(account, &smtp_host, smtp_port, addrs).await;
        settle(conn, &tested);
        return tested;
    }
    let plaintext_to = if plaintext_requested() {
        loopback_addrs.as_ref().and_then(|a| a.first().copied())
    } else {
        None
    };

    let transport = build_transport(account, Duration::from_secs(15), plaintext_to)?;

    let conn = smtp_event(account, &smtp_host, smtp_port, "account setup", 0);
    let tested = test_outcome(transport.test_connection().await, account, &smtp_host, smtp_port);
    settle(conn, &tested);
    tested
}

/// `test_connection` for a loopback server, step by step so its pinned
/// certificate is checked between the TLS handshake and AUTH (lettre's pooled
/// transport authenticates inside its connect, before a caller could look).
/// `addrs`: the loopback addresses `host` resolved to; only these are dialled.
async fn loopback_test_connection(
    account: &ImapConfig,
    host: &str,
    port: u16,
    addrs: &[std::net::SocketAddr],
) -> Result<(), String> {
    if !all_loopback(addrs) {
        return Err(format!("{}:{} is not a local server", host, port));
    }
    use lettre::transport::smtp::client::AsyncSmtpConnection;
    use lettre::transport::smtp::extension::ClientId;

    let io_timeout = Duration::from_secs(15);
    let hello = ClientId::default();
    let friendly = |e: lettre::transport::smtp::Error| friendly_smtp_error(host, port, account.from_address(), &e.to_string());
    let (credentials, mechanisms) = smtp_credentials(account)?;
    let tls = loopback_tls_params(host, port)?;
    let mut conn = if use_implicit_tls(account.smtp_secure, port) {
        AsyncSmtpConnection::connect_tokio1(addrs, Some(io_timeout), &hello, Some(tls), None)
            .await
            .map_err(friendly)?
    } else {
        let mut c = AsyncSmtpConnection::connect_tokio1(addrs, Some(io_timeout), &hello, None, None)
            .await
            .map_err(friendly)?;
        c.starttls(tls, &hello).await.map_err(friendly)?;
        c
    };
    check_loopback_pin(&conn, host, port)?;
    conn.auth(&mechanisms, &credentials).await.map_err(friendly)?;
    let _ = conn.quit().await;
    Ok(())
}

/// lettre's `test_connection` answer as a result: `Ok(false)`, a server that
/// did not accept the connection, is a failure, on the page as for the caller.
fn test_outcome<E: std::fmt::Display>(
    tested: Result<bool, E>,
    account: &ImapConfig,
    host: &str,
    port: u16,
) -> Result<(), String> {
    match tested {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!("SMTP server {}:{} did not accept the connection.", host, port)),
        Err(e) => Err(friendly_smtp_error(host, port, account.from_address(), &e.to_string())),
    }
}

/// Send a pre-built MIME message via SMTP, or via Microsoft Graph for a Graph
/// account (`send_via_graph`), or JMAP. Returns the server response line as
/// `message_id` (existing behavior preserved) and echoes the raw bytes so the
/// caller can APPEND to Sent post-success. [`send_built_phased`] with the
/// failure's text only.
pub async fn send_built(
    account: &ImapConfig,
    email: &OutgoingEmail,
    built: BuiltMime,
) -> Result<SendResult, String> {
    send_built_phased(account, email, built).await.map_err(|e| e.message)
}

/// Which side of the point of no return a send failed on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendPhase {
    /// The server never had the whole message: the connection, TLS, the
    /// sign-in, MAIL/RCPT/DATA, or an explicit refusal of the message. A
    /// retry cannot send it twice.
    NotSent,
    /// The message may have been accepted: the connection broke or timed out
    /// after the payload started, or the reply to it never came (Graph's
    /// `MAY_HAVE_GONE_OUT`). Never sent again on its own.
    MayHaveSent,
}

/// A failed [`send_built_phased`]: where it failed, whether the server gave a
/// permanent (5xx) answer, and the same text `send_built` would give.
#[derive(Debug, Clone)]
pub struct PhasedSendError {
    pub phase: SendPhase,
    pub permanent: bool,
    /// The connection was lost with nothing sent yet: trying again at once can help.
    pub lost: bool,
    pub message: String,
}

impl PhasedSendError {
    fn not_sent(message: String) -> Self {
        PhasedSendError { phase: SendPhase::NotSent, permanent: false, lost: false, message }
    }

    /// A Graph or JMAP failure: only its "may have gone out" text is past the
    /// point of no return.
    fn from_http(message: String) -> Self {
        let phase = if message.contains(MAY_HAVE_GONE_OUT) { SendPhase::MayHaveSent } else { SendPhase::NotSent };
        PhasedSendError { phase, permanent: false, lost: false, message }
    }
}

/// [`send_built`], with the failure placed before or after the point of no
/// return. Over SMTP the session is driven step by step (connect, TLS,
/// AUTH, MAIL, RCPT, DATA, then the payload) so a failure before the payload
/// is `NotSent`, and an I/O error or timeout during the payload or while
/// waiting for its reply is `MayHaveSent`; a 4xx/5xx reply to the payload is
/// a refusal (`NotSent`). Graph and JMAP send over HTTP, and only their
/// "may have gone out" text is `MayHaveSent`. Every send, both apps, goes
/// through this step loop; the `String` forms are wrappers.
pub async fn send_built_phased(
    account: &ImapConfig,
    email: &OutgoingEmail,
    built: BuiltMime,
) -> Result<SendResult, PhasedSendError> {
    if crate::smime::is_encrypted(&built.raw_rfc2822) {
        // The Bcc people get copies of their own, as from finished bytes.
        return send_staged_phased(account, email, built.raw_rfc2822).await;
    }
    if account.uses_graph() || account.uses_jmap() {
        // The Bcc `build_mime` put on the envelope, which lettre left out of
        // the bytes. A list that does not parse it dropped, and so does this.
        // JMAP also reads recipients off the headers.
        let bcc = email.bcc.as_deref().and_then(|b| parse_address_list(b).ok()).unwrap_or_default();
        let raw = built.raw_rfc2822;
        let sent = if account.uses_graph() {
            send_via_graph(account, raw, &bcc, true).await
        } else {
            let timeout = jmap_send_timeout(raw.len());
            send_via_jmap(account, raw, &bcc, timeout).await
        };
        return sent.map_err(PhasedSendError::from_http);
    }
    let attachment_bytes: usize = email.attachments.as_ref().map(|v| v.iter().map(|a| a.content.len()).sum()).unwrap_or(0);
    let io_timeout = Duration::from_secs(60 + (attachment_bytes / 50_000) as u64).min(Duration::from_secs(600));
    let BuiltMime { message, raw_rfc2822 } = built;
    let envelope = message.envelope().clone();
    drop(message);
    smtp_phased(account, envelope, raw_rfc2822, io_timeout, false).await
}

/// [`send_staged`] with the failure placed before or after the point of no
/// return, as [`send_built_phased`] places it: over SMTP the session is
/// driven step by step, and Graph's or JMAP's "may have gone out" is
/// `MayHaveSent`. A bad address list fails before anything is sent.
pub async fn send_staged_phased(
    account: &ImapConfig,
    email: &OutgoingEmail,
    raw: Vec<u8>,
) -> Result<SendResult, PhasedSendError> {
    let lenient = |list: &Option<String>| list.as_deref().and_then(|l| parse_address_list(l).ok()).unwrap_or_default();
    let to = parse_address_list(&email.to).map_err(|e| PhasedSendError::not_sent(format!("Invalid to address: {}", e)))?;
    let seen = to.into_iter().chain(lenient(&email.cc)).collect();
    deliver(account, seen, lenient(&email.bcc), raw, email.smime_keys.as_ref()).await
}

/// [`send_raw`] with the failure placed before or after the point of no
/// return (see [`send_staged_phased`]).
pub async fn send_raw_phased(
    account: &ImapConfig,
    envelope: &FrozenEnvelope,
    raw_rfc2822: Vec<u8>,
) -> Result<SendResult, PhasedSendError> {
    let from: lettre::Address = envelope
        .from
        .parse()
        .map_err(|e| PhasedSendError::not_sent(format!("Invalid from address '{}': {}", envelope.from, e)))?;
    let parse_group = |group: &str| -> Result<Vec<Mailbox>, PhasedSendError> {
        if group.trim().is_empty() {
            return Ok(Vec::new());
        }
        parse_address_list(group).map_err(|e| PhasedSendError::not_sent(format!("Invalid recipient address: {}", e)))
    };
    let bcc = parse_group(&envelope.bcc)?;
    let seen = [parse_group(&envelope.to)?, parse_group(&envelope.cc)?].concat();
    // The identity is the frozen From's. Scheduled Send's account comes from
    // the keychain record, without the send-as override compose adds per
    // send, so `from_address()` alone would be the login.
    let mut account = account.clone();
    account.from_email = Some(from.to_string());
    deliver(&account, seen, bcc, raw_rfc2822, envelope.smime_keys.as_ref()).await
}

/// Sends finished bytes to `seen` (To and Cc) and `bcc`.
///
/// An S/MIME encrypted mail names its readers to each other, so it was
/// encrypted to `seen` only, and each Bcc person gets a copy of their own
/// (`contacts::for_bcc`). The copies go first: one that cannot go stops the
/// send while the people in To have nothing yet. Who has a copy is kept
/// (`smime::bcc_sent`), so the next try goes on from there; where it cannot be
/// kept, what fails after a copy went out is `MayHaveSent`, never tried again
/// on its own.
async fn deliver(
    account: &ImapConfig,
    seen: Vec<Mailbox>,
    bcc: Vec<Mailbox>,
    raw: Vec<u8>,
    keys: Option<&Keys>,
) -> Result<SendResult, PhasedSendError> {
    if bcc.is_empty() || !crate::smime::is_encrypted(&raw) {
        return deliver_one(account, seen, bcc, raw, true).await;
    }
    let keys = keys.ok_or_else(|| PhasedSendError::not_sent(contacts::E_NO_IDENTITY.to_string()))?;
    let message_id = message_id_of(&raw);
    let kept = keys.dir.as_deref().zip(message_id.as_deref());
    let now = crate::clock::now_secs();
    let copies = bcc
        .iter()
        .map(|person| match kept.is_some_and(|(dir, id)| bcc_sent::has(dir, id, person.email.as_ref())) {
            true => Ok(None),
            false => contacts::for_bcc(&raw, keys, account.from_address(), person.email.as_ref(), now).map(Some),
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(PhasedSendError::not_sent)?;
    let count = bcc.len();
    let partly = |sent: usize, all_kept: bool, e: PhasedSendError| match (sent, all_kept) {
        (0, _) => e,
        (_, true) => PhasedSendError { message: format!("{} ({sent} of {count} Bcc people already have the message and will not get it again.)", e.message), ..e },
        _ => PhasedSendError {
            phase: SendPhase::MayHaveSent,
            permanent: false,
            lost: false,
            message: format!("{sent} of {count} Bcc people got the message, then sending stopped: {} Check Sent before trying again: {MAY_HAVE_GONE_OUT}.", e.message),
        },
    };
    let (mut last, mut all_kept) = (None, true);
    for (sent, (person, copy)) in bcc.into_iter().zip(copies).enumerate() {
        let Some(copy) = copy else { continue };
        let address = person.email.to_string();
        // A mail to Bcc people alone has no other copy for Sent than the last of theirs.
        let keep = seen.is_empty() && sent + 1 == count;
        last = Some(deliver_copy(account, person, copy, keep).await.map_err(|e| partly(sent, all_kept, e))?);
        all_kept &= kept.is_some_and(|(dir, id)| bcc_sent::add(dir, id, &address, now));
    }
    let done = match (last, seen.is_empty()) {
        (Some(sent), true) => SendResult { raw_rfc2822: raw.clone(), ..sent },
        // Every copy went out on an earlier try.
        (None, true) => SendResult { message_id: message_id.clone().unwrap_or_default(), raw_rfc2822: raw.clone(), server_saved_sent: account.uses_graph() || account.uses_jmap() },
        _ => deliver_one(account, seen, vec![], raw, false).await.map_err(|e| partly(count, all_kept, e))?,
    };
    if let Some((dir, id)) = kept {
        bcc_sent::forget(dir, id);
    }
    Ok(done)
}

/// One Bcc person's copy. `keep`: Graph or JMAP files it in Sent.
async fn deliver_copy(account: &ImapConfig, person: Mailbox, copy: Vec<u8>, keep: bool) -> Result<SendResult, PhasedSendError> {
    if account.uses_graph() {
        // Graph sends to everybody the headers name, so here they name nobody else. The people in To
        // are named inside the encrypted part.
        let copy = as_own_message(&copy, account.from_address(), &["to:", "cc:"]);
        return send_via_graph(account, copy, &[person], keep).await.map_err(PhasedSendError::from_http);
    }
    if account.uses_jmap() {
        let copy = as_own_message(&copy, account.from_address(), &[]);
        let timeout = jmap_send_timeout(copy.len());
        return jmap_send(account, copy, Some(&person), keep, timeout).await.map_err(PhasedSendError::from_http);
    }
    deliver_one(account, vec![person], vec![], copy, false).await
}

/// `raw` without the headers in `drop`, and as a message of its own: a server
/// may take a second one with the same Message-ID for the first.
fn as_own_message(raw: &[u8], from: &str, drop: &[&str]) -> Vec<u8> {
    let (mut out, mut keep, mut in_head) = (Vec::with_capacity(raw.len()), true, true);
    for line in raw.split_inclusive(|b| *b == b'\n') {
        in_head &= !line.trim_ascii_end().is_empty();
        if !in_head {
            keep = true;
        } else if !matches!(line.first(), Some(b' ' | b'\t')) {
            keep = !drop.iter().chain(&["message-id:"]).any(|n| line.len() >= n.len() && line[..n.len()].eq_ignore_ascii_case(n.as_bytes()));
        }
        if keep {
            out.extend_from_slice(line);
        }
    }
    let domain = from.rsplit_once('@').map_or("localhost", |(_, d)| d);
    insert_header_line(out, "Message-ID", format!("Message-ID: <{}@{domain}>\r\n", uuid::Uuid::new_v4()))
}

/// The waits before a send whose connection was lost with nothing sent is tried again.
const LOST_WAITS: [Duration; 2] = [Duration::from_millis(500), Duration::from_secs(2)];

/// `own_id`: no other message of this send goes out under its Message-ID, so one in Sent is this one.
async fn deliver_one(account: &ImapConfig, seen: Vec<Mailbox>, bcc: Vec<Mailbox>, raw: Vec<u8>, own_id: bool) -> Result<SendResult, PhasedSendError> {
    let from: lettre::Address =
        account.from_address().parse().map_err(|e| PhasedSendError::not_sent(format!("Invalid from email: {}", e)))?;
    if seen.is_empty() && bcc.is_empty() {
        return Err(PhasedSendError::not_sent("Invalid to address: no recipients".to_string()));
    }
    // The bytes were built without the Bcc header, and Graph and JMAP only
    // read headers.
    if account.uses_graph() {
        return send_via_graph(account, raw, &bcc, true).await.map_err(PhasedSendError::from_http);
    } else if account.uses_jmap() {
        let timeout = jmap_send_timeout(raw.len());
        return send_via_jmap(account, raw, &bcc, timeout).await.map_err(PhasedSendError::from_http);
    }
    let rcpt: Vec<lettre::Address> = seen.into_iter().chain(bcc).map(|mb| mb.email).collect();
    let envelope = lettre::address::Envelope::new(Some(from), rcpt)
        .map_err(|e| PhasedSendError::not_sent(format!("Failed to build envelope: {}", e)))?;
    let io_timeout = raw_io_timeout(raw.len());
    let mut waits = LOST_WAITS.iter();
    loop {
        let e = match smtp_phased(account, envelope.clone(), raw.clone(), io_timeout, true).await {
            Err(e) => e,
            sent => return sent,
        };
        if let (true, Some(wait)) = (e.lost, waits.next()) {
            warn!("[smtp] the connection was lost before the message went out, trying again: {}", e.message);
            tokio::time::sleep(*wait).await;
            continue;
        }
        if e.phase == SendPhase::MayHaveSent && own_id {
            if let Some(message_id) = message_id_of(&raw) {
                if in_sent(|| in_imap_sent(account, &message_id)).await {
                    return Ok(SendResult { message_id, raw_rfc2822: raw, server_saved_sent: true });
                }
            }
        }
        return Err(e);
    }
}

/// Whether the server shows, in a few looks, that it took a message whose answer was lost. `false`
/// proves nothing: it may be slow, or keep no copy of what it sends.
async fn in_sent<F: std::future::Future<Output = Result<bool, String>>>(look: impl Fn() -> F) -> bool {
    let looks = async {
        for wait in [1, 2, 4] {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            match look().await {
                Ok(true) => return true,
                Ok(false) => {}
                Err(e) => warn!("[send] could not look for the message in Sent: {e}"),
            }
        }
        false
    };
    let found = tokio::time::timeout(Duration::from_secs(30), looks).await.unwrap_or(false);
    info!("[send] no answer to the send; the message is {}in Sent", if found { "" } else { "not " });
    found
}

/// Gmail and Outlook file what their SMTP server takes in Sent themselves.
async fn in_imap_sent(account: &ImapConfig, message_id: &str) -> Result<bool, String> {
    use crate::imap;
    let mut session = imap::create_imap_session_no_compress(account, &imap::ImapPool::new()).await?;
    let sent = imap::ensure_sent_mailbox(&mut session).await?;
    imap::select_mailbox(&mut session, &sent).await?;
    let found = imap::uid_of_message_id(&mut session, message_id.trim_matches(['<', '>'])).await?.is_some();
    let _ = session.logout().await;
    Ok(found)
}

/// The I/O timeout for bytes that are already final: a minute, and a second
/// more per 50 KB, at most ten minutes.
fn raw_io_timeout(len: usize) -> Duration {
    Duration::from_secs(60 + (len / 50_000) as u64).min(Duration::from_secs(600))
}

/// The SMTP step loop every send goes through: connect, TLS, AUTH, MAIL,
/// RCPT, DATA, then the payload, each failure placed on its side of the point
/// of no return (see [`send_built_phased`]). `frozen`: bytes that were
/// final before this call (a staged copy, a scheduled `.eml`), logged as the
/// desktop always logged them.
async fn smtp_phased(
    account: &ImapConfig,
    envelope: lettre::address::Envelope,
    raw_rfc2822: Vec<u8>,
    io_timeout: Duration,
    frozen: bool,
) -> Result<SendResult, PhasedSendError> {
    use lettre::transport::smtp::client::AsyncSmtpConnection;
    use lettre::transport::smtp::commands::{Data, Mail, Quit, Rcpt};
    use lettre::transport::smtp::extension::{ClientId, Extension, MailBodyParameter, MailParameter};

    let smtp_host = account
        .smtp_host
        .as_deref()
        .ok_or_else(|| PhasedSendError::not_sent("SMTP host not configured".to_string()))?;
    let smtp_port = account.smtp_port.unwrap_or(587);
    let from_addr = account.from_address().to_string();
    let friendly = |e: &lettre::transport::smtp::Error| friendly_smtp_error(smtp_host, smtp_port, &from_addr, &e.to_string());
    let credentials = smtp_credentials(account).map_err(PhasedSendError::not_sent)?;
    let hello = ClientId::default();
    if frozen {
        info!(
            "[smtp] Sending a frozen message ({} bytes) via {}:{} (implicit_tls={}, oauth2={})",
            raw_rfc2822.len(),
            smtp_host,
            smtp_port,
            use_implicit_tls(account.smtp_secure, smtp_port),
            account.is_oauth2()
        );
    } else {
        info!(
            "[smtp] Sending via {}:{} (implicit_tls={}, oauth2={})",
            smtp_host,
            smtp_port,
            use_implicit_tls(account.smtp_secure, smtp_port),
            account.is_oauth2()
        );
    }

    let conn_event = smtp_event(account, smtp_host, smtp_port, "send", raw_rfc2822.len() as u64);
    let out: Result<SendResult, PhasedSendError> = async {
        // Everything up to and including DATA: a failure here sent nothing.
        let before = |e: lettre::transport::smtp::Error| PhasedSendError {
            phase: SendPhase::NotSent,
            permanent: e.is_permanent(),
            // Not a silence: it took the whole time limit already.
            lost: !(e.is_transient() || e.is_permanent() || e.is_client() || e.is_tls() || e.is_timeout()),
            message: friendly(&e),
        };
        // Resolve once and dial only these addresses: whether the peer is a
        // loopback server is decided by the IP connected to, not the name.
        let peer = resolve_peer(smtp_host, smtp_port, io_timeout)
            .await
            .map_err(|e| PhasedSendError::not_sent(friendly_smtp_error(smtp_host, smtp_port, &from_addr, &e)))?;
        let addrs = peer.addrs.as_slice();
        let plaintext = plaintext_requested() && peer.loopback;
        if plaintext_requested() && !peer.loopback {
            warn!("[smtp] MAILVAULT_SMTP_PLAINTEXT=1 ignored — {} is not loopback", smtp_host);
        }
        let mut conn = if plaintext {
            warn!("[smtp] MAILVAULT_SMTP_PLAINTEXT=1 — TLS DISABLED for loopback {}:{}", smtp_host, smtp_port);
            AsyncSmtpConnection::connect_tokio1(addrs, Some(io_timeout), &hello, None, None).await.map_err(before)?
        } else {
            let loopback = peer.loopback;
            let tls = if loopback {
                loopback_tls_params(smtp_host, smtp_port).map_err(PhasedSendError::not_sent)?
            } else {
                TlsParameters::builder(smtp_host.to_string())
                    .build_rustls()
                    .map_err(|e| PhasedSendError::not_sent(smtp_tls_failure(smtp_host, smtp_port, &e.to_string())))?
            };
            let c = if use_implicit_tls(account.smtp_secure, smtp_port) {
                AsyncSmtpConnection::connect_tokio1(addrs, Some(io_timeout), &hello, Some(tls), None)
                    .await
                    .map_err(before)?
            } else {
                let mut c = AsyncSmtpConnection::connect_tokio1(addrs, Some(io_timeout), &hello, None, None)
                    .await
                    .map_err(before)?;
                c.starttls(tls, &hello).await.map_err(before)?;
                c
            };
            if loopback {
                // Before AUTH: a server whose leaf is not the pinned one gets no credentials.
                check_loopback_pin(&c, smtp_host, smtp_port).map_err(PhasedSendError::not_sent)?;
            }
            c
        };
        conn.auth(&credentials.1, &credentials.0).await.map_err(before)?;
        let mut options = Vec::new();
        let non_ascii = envelope.from().is_some_and(|a| !AsRef::<str>::as_ref(a).is_ascii())
            || envelope.to().iter().any(|a| !AsRef::<str>::as_ref(a).is_ascii());
        if non_ascii {
            if !conn.server_info().supports_feature(Extension::SmtpUtfEight) {
                return Err(PhasedSendError::not_sent(format!(
                    "SMTP server {}:{} does not accept non-ASCII addresses (no SMTPUTF8).",
                    smtp_host, smtp_port
                )));
            }
            options.push(MailParameter::SmtpUtfEight);
        }
        if !raw_rfc2822.is_ascii() {
            if !conn.server_info().supports_feature(Extension::EightBitMime) {
                return Err(PhasedSendError::not_sent(format!(
                    "SMTP server {}:{} does not accept 8-bit messages (no 8BITMIME).",
                    smtp_host, smtp_port
                )));
            }
            options.push(MailParameter::Body(MailBodyParameter::EightBitMime));
        }
        conn.command(Mail::new(envelope.from().cloned(), options)).await.map_err(before)?;
        for to in envelope.to() {
            conn.command(Rcpt::new(to.clone(), vec![])).await.map_err(|e| PhasedSendError {
                message: recipient_error(friendly(&e), to, &e),
                ..before(e)
            })?;
        }
        conn.command(Data).await.map_err(before)?;
        // The payload: from here a broken connection may follow an acceptance.
        let response = conn.message(&raw_rfc2822).await.map_err(|e| PhasedSendError {
            phase: if e.is_transient() || e.is_permanent() { SendPhase::NotSent } else { SendPhase::MayHaveSent },
            permanent: e.is_permanent(),
            lost: false,
            message: friendly(&e),
        })?;
        let _ = conn.command(Quit).await;
        let message_id = response.message().collect::<Vec<_>>().join("");
        if frozen {
            info!("Frozen email sent via SMTP: {}", message_id);
        } else {
            info!("Email sent via SMTP: {}", message_id);
        }
        Ok(SendResult { message_id, raw_rfc2822, server_saved_sent: false })
    }
    .await;
    settle(conn_event, &out.as_ref().map_err(|e| e.message.clone()));
    out
}

/// Convenience: build + send in one call. Preserved for callers that don't
/// need Drafts staging.
pub async fn send_email(account: &ImapConfig, email: &OutgoingEmail) -> Result<SendResult, String> {
    let built = build_mime(account, email)?;
    send_built(account, email, built).await
}

/// Send `raw`, the bytes `build_mime` made for `email` and compose staged in
/// the vault, as they are. Every attempt of one send is then the same
/// message, byte for byte the copy the user keeps: a rebuild re-stamps
/// `Date:` and draws a new MIME boundary (and costs seconds of base64 for a
/// large attachment). The envelope is the one `build_mime` gives lettre: the
/// sending address, and To, Cc and Bcc read the way the build reads them, so
/// a Cc or Bcc list the build dropped is dropped here too.
pub async fn send_staged(account: &ImapConfig, email: &OutgoingEmail, raw: Vec<u8>) -> Result<SendResult, String> {
    send_staged_phased(account, email, raw).await.map_err(|e| e.message)
}

/// The recipients a frozen `.eml` was addressed to, kept alongside it because
/// `send_raw` (below) has no `lettre::Message` to read them back out of.
/// Comma-separated, same shape as `OutgoingEmail`'s own `to`/`cc`/`bcc`.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenEnvelope {
    pub from: String,
    #[serde(default)]
    pub to: String,
    #[serde(default)]
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    /// For the Bcc copies of an S/MIME encrypted mail; set when it is sent.
    #[serde(skip)]
    pub smime_keys: Option<Keys>,
}

/// Send bytes that were built and frozen at an earlier time (Scheduled Send)
/// rather than just now, exactly as they are, on the envelope frozen with
/// them (`FrozenEnvelope`: a `lettre::Message` does not survive a restart and
/// cannot be parsed back out of `.eml` bytes). A Graph account sends the same
/// bytes through `send_via_graph`, and a JMAP account through `send_via_jmap`
/// as the envelope's From, the envelope's Bcc written into them either way.
/// [`send_raw_phased`] with the failure's text only.
pub async fn send_raw(account: &ImapConfig, envelope: &FrozenEnvelope, raw_rfc2822: Vec<u8>) -> Result<SendResult, String> {
    send_raw_phased(account, envelope, raw_rfc2822).await.map_err(|e| e.message)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Network Activity: a server that did not accept the connection test is
    /// recorded as a failure, not "ok".
    #[test]
    fn a_refused_connection_test_is_not_recorded_as_ok() {
        let acc = account("okfalse@mock.test", None);
        let tested = test_outcome(Ok::<bool, String>(false), &acc, "okfalse.test", 25);
        assert!(tested.is_err());
        settle(smtp_event(&acc, "okfalse.test", 25, "test: smtp refused", 0), &tested);
        let e = crate::net_activity::snapshot()
            .into_iter()
            .find(|e| e.purpose == "test: smtp refused")
            .expect("recorded");
        assert_ne!(e.result, "ok");
        assert!(e.result.contains("did not accept"), "{}", e.result);
        assert_eq!(test_outcome(Ok::<bool, String>(true), &acc, "okfalse.test", 25), Ok(()));
    }

    #[test]
    fn implicit_tls_explicit_true_forces_wrapper() {
        assert!(use_implicit_tls(Some(true), 587)); // explicit true overrides port
        assert!(!use_implicit_tls(Some(false), 587));
    }

    #[test]
    fn implicit_tls_on_465_even_when_flag_says_false() {
        // The account form saves smtpSecure:false for every account; STARTTLS on
        // 465 meets a TLS server and fails with "incomplete response" (discussion #21).
        assert!(use_implicit_tls(Some(false), 465));
    }

    #[test]
    fn implicit_tls_inferred_from_port_when_unset() {
        assert!(use_implicit_tls(None, 465)); // 465 = implicit TLS
        assert!(!use_implicit_tls(None, 587)); // 587 = STARTTLS
        assert!(!use_implicit_tls(None, 25));
    }

    #[test]
    fn loopback_is_decided_by_the_addresses_not_the_name() {
        let addr = |s: &str| s.parse::<std::net::SocketAddr>().unwrap();
        assert!(all_loopback(&[addr("127.0.0.1:1025")]));
        assert!(all_loopback(&[addr("[::1]:1025"), addr("127.0.0.1:1025")]));
        // Whatever the name was (even "localhost" in a tampered hosts file),
        // a non-loopback address among the results is not loopback.
        assert!(!all_loopback(&[addr("192.0.2.10:1025")]));
        assert!(!all_loopback(&[addr("127.0.0.1:1025"), addr("192.0.2.10:1025")]));
        assert!(!all_loopback(&[]));
    }

    #[tokio::test]
    async fn localhost_resolving_to_loopback_is_loopback() {
        let peer = resolve_peer("localhost", 1025, Duration::from_secs(5)).await.unwrap();
        assert!(peer.loopback, "localhost reached over {:?}", peer.addrs);
        assert!(peer.addrs.iter().all(|a| a.ip().is_loopback() && a.port() == 1025));
        let peer = resolve_peer("127.0.0.1", 1025, Duration::from_secs(5)).await.unwrap();
        assert!(peer.loopback);
    }

    #[tokio::test]
    async fn a_name_that_resolves_to_a_public_address_is_not_loopback() {
        // A literal resolves without DNS, so this stays hermetic; it is the
        // address the connection would dial that decides.
        let peer = resolve_peer("192.0.2.10", 1025, Duration::from_secs(5)).await.unwrap();
        assert!(!peer.loopback);
        assert_eq!(peer.addrs, vec!["192.0.2.10:1025".parse::<std::net::SocketAddr>().unwrap()]);
    }

    #[tokio::test]
    async fn loopback_test_connection_refuses_a_non_loopback_address() {
        let account = ImapConfig { smtp_host: Some("localhost".into()), ..account("a@example.test", None) };
        let addrs = ["192.0.2.10:1025".parse::<std::net::SocketAddr>().unwrap()];
        let err = loopback_test_connection(&account, "localhost", 1025, &addrs).await.unwrap_err();
        assert!(err.contains("not a local server"), "{err}");
    }

    #[test]
    fn error_mapping_classifies_auth_timeout_dns() {
        assert!(friendly_smtp_error("smtp.x.com", 587, "me@x.com", "535 Authentication failed")
            .contains("Authentication failed"));
        assert!(friendly_smtp_error("smtp.x.com", 587, "me@x.com", "operation timed out")
            .contains("timed out"));
        assert!(friendly_smtp_error("smtp.x.com", 587, "me@x.com", "failed to lookup address")
            .contains("resolve"));
    }

    #[test]
    fn error_mapping_falls_back_to_raw() {
        let msg = friendly_smtp_error("smtp.x.com", 465, "me@x.com", "some weird io error");
        assert!(msg.contains("smtp.x.com:465"));
        assert!(msg.contains("some weird io error"));
    }

    /// What lettre says for a TLS failure: its own Tls kind, or rustls's
    /// words behind its connection step.
    const TLS_RAW: [&str; 7] = [
        "Connection error: invalid peer certificate: UnknownIssuer",
        "Connection error: invalid peer certificate: certificate not valid for name \"smtp.x.com\"; certificate is only valid for DnsName(\"evil.test\")",
        "Connection error: received fatal alert: HandshakeFailure",
        "Connection error: peer is incompatible: Tls12NotOffered",
        "tls error: invalid peer certificate: Expired",
        "Connection error: peer misbehaved: IncorrectBinder",
        "network error: received fatal alert: CertificateRequired",
    ];
    const TLS_LEAKS: [&str; 10] = [
        "UnknownIssuer", "HandshakeFailure", "fatal alert", "DnsName", "evil.test", "Tls12NotOffered",
        "Expired", "IncorrectBinder", "misbehaved", "incompatible",
    ];

    #[test]
    fn a_tls_failure_carries_a_fixed_reason_not_the_librarys_text() {
        for raw in TLS_RAW {
            let msg = friendly_smtp_error("smtp.x.com", 465, "me@x.com", raw);
            assert!(msg.starts_with("SMTP server smtp.x.com:465: TLS handshake failed: "), "{msg}");
            assert!(!msg.contains("CertificateRequired"), "{msg}");
            assert!(!crate::net::looks_like_network_down(&msg), "a certificate is not an outage: {msg}");
            for leak in TLS_LEAKS {
                assert!(!msg.contains(leak), "{leak:?} leaked into {msg:?}");
            }
            assert_eq!(crate::net::classify_connection_error(&msg).code(), "tls", "{msg}");
        }
        let cert = friendly_smtp_error("smtp.x.com", 465, "me@x.com", TLS_RAW[0]);
        assert!(cert.contains("certificate"), "{cert}");
    }

    #[test]
    fn a_server_reply_that_names_starttls_is_not_read_as_a_tls_failure() {
        let msg = friendly_smtp_error("smtp.x.com", 587, "me@x.com", "permanent error (530): 5.7.0 Must issue a STARTTLS command first");
        assert!(!msg.contains("TLS handshake failed"), "{msg}");
    }

    #[test]
    fn a_pin_mismatch_reaches_the_app_without_fingerprints() {
        let store = crate::tls_pin::PinStore::in_memory();
        let ep = crate::tls_pin::endpoint("127.0.0.1", 1025);
        store.verify(&ep, b"leaf A").unwrap();
        let raw = store.verify(&ep, b"leaf B").unwrap_err();
        let msg = smtp_tls_failure("127.0.0.1", 1025, &raw);
        for fp in [crate::tls_pin::fingerprint(b"leaf A"), crate::tls_pin::fingerprint(b"leaf B")] {
            assert!(!raw.contains(&fp) && !msg.contains(&fp), "{msg}");
        }
        assert!(msg.contains("certificate"), "{msg}");
        assert_eq!(crate::net::classify_connection_error(&msg).code(), "tls", "{msg}");
    }

    // ── draft MIME ───────────────────────────────────────────────────────

    #[test]
    fn draft_mime_builds_without_a_recipient() {
        let mut email = outgoing();
        email.to = String::new();
        email.subject = "Half written".to_string();

        // The send-side builder refuses it — a message with nowhere to go must
        // never reach SMTP.
        assert!(build_mime(&account("me@x.com", None), &email).is_err());

        // The draft builder writes it anyway: most drafts are recipient-less
        // for a while. No `To:` header rather than a placeholder one.
        let built = build_draft_mime(&account("me@x.com", None), &email).expect("build_draft_mime");
        let raw = String::from_utf8_lossy(&built.raw_rfc2822);
        let headers = raw.split("\r\n\r\n").next().unwrap_or("");
        assert!(!headers.to_lowercase().contains("\nto:"));
        assert!(headers.contains("From: \"Test User\" <me@x.com>"));
        assert!(headers.contains("Subject: Half written"));
        assert!(raw.contains("body"));
    }

    #[test]
    fn draft_mime_keeps_the_recipients_it_has() {
        let built = build_draft_mime(&account("me@x.com", None), &outgoing()).expect("build_draft_mime");
        let raw = String::from_utf8_lossy(&built.raw_rfc2822);
        assert!(raw.contains("To: someone@example.com"));
    }

    #[test]
    fn local_draft_writes_valid_recipients_as_the_sending_builder_does() {
        let mut email = outgoing();
        email.to = "Jos\u{e9} <jose@x.com>, b@x.com".to_string();
        email.cc = Some("c@x.com".to_string());
        email.bcc = Some("d@x.com".to_string());
        let acct = account("me@x.com", None);
        let sent = String::from_utf8(build_mime(&acct, &email).unwrap().raw_rfc2822).unwrap();
        let local = String::from_utf8(build_local_draft_mime(&acct, &email).unwrap()).unwrap();
        let line = |raw: &str, name: &str| {
            raw.split("\r\n\r\n").next().unwrap().split("\r\n").find(|l| l.starts_with(name)).map(str::to_string)
        };
        for name in ["To:", "Cc:"] {
            assert!(line(&sent, name).is_some());
            assert_eq!(line(&local, name), line(&sent, name), "{name}");
        }
        assert_eq!(line(&local, "Bcc:").as_deref(), Some("Bcc: d@x.com"));
        assert!(line(&sent, "Bcc:").is_none(), "a sent message never carries Bcc");
    }

    #[test]
    fn local_draft_folds_a_long_recipient_list_on_entry_boundaries() {
        let mut email = outgoing();
        email.to = (0..30).map(|i| format!("person{i}@example.com")).collect::<Vec<_>>().join(", ") + ", prime@";
        let raw = String::from_utf8(build_local_draft_mime(&account("me@x.com", None), &email).unwrap()).unwrap();
        let headers = raw.split("\r\n\r\n").next().unwrap();
        assert!(headers.split("\r\n").all(|l| l.len() <= 78), "{headers}");
        let mail = mailparse::parse_mail(raw.as_bytes()).unwrap();
        use mailparse::MailHeaderMap;
        let to = mail.headers.get_first_value("To").unwrap();
        assert_eq!(to.split(',').count(), 31);
        assert!(to.ends_with("prime@"));
    }

    #[test]
    fn only_the_local_draft_builder_tolerates_an_unparseable_recipient() {
        let mut email = outgoing();
        email.to = "a@x.com, prime@".to_string();
        let acct = account("me@x.com", None);
        assert!(build_mime(&acct, &email).is_err());
        assert!(build_draft_mime(&acct, &email).is_err());
        assert!(build_local_draft_mime(&acct, &email).is_ok());
    }

    #[test]
    fn local_draft_keeps_the_typed_text_in_private_headers_only_for_non_empty_fields() {
        let acct = account("me@x.com", None);
        let mut email = outgoing();
        email.to = "a@x.com, prime@".to_string();
        email.cc = Some("bad,".to_string());
        email.bcc = Some("   ".to_string());
        let raw = build_local_draft_mime(&acct, &email).unwrap();
        let typed = local_draft_recipients(&raw).unwrap();
        assert_eq!(typed, serde_json::json!({"to": "a@x.com, prime@", "cc": "bad,"}));
        let head = String::from_utf8(raw).unwrap().to_lowercase();
        assert!(!head.contains("x-mailvault-draft-bcc"));
        email.to = String::new();
        email.cc = None;
        email.bcc = None;
        assert!(local_draft_recipients(&build_local_draft_mime(&acct, &email).unwrap()).is_none());
    }

    #[test]
    fn typed_headers_fold_long_text_on_word_boundaries() {
        let acct = account("me@x.com", None);
        let mut email = outgoing();
        email.to = (0..40).map(|i| format!("person{i}@example.com")).collect::<Vec<_>>().join(", ") + ", prime@";
        email.cc = Some((0..40).map(|i| format!("Zo\u{eb} {i} <z{i}@example.com>")).collect::<Vec<_>>().join(", "));
        let raw = build_local_draft_mime(&acct, &email).unwrap();
        let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = std::str::from_utf8(&raw[..end]).unwrap();
        assert!(head.split("\r\n").all(|l| l.len() <= 78), "{head}");
        let typed = local_draft_recipients(&raw).unwrap();
        assert_eq!(typed["to"], email.to.as_str());
        assert_eq!(typed["cc"], email.cc.as_deref().unwrap());
    }

    #[test]
    fn typed_text_with_one_word_longer_than_a_line_still_round_trips() {
        // lettre cannot break a single ASCII word, so such a line stays long;
        // the text must still come back whole.
        let acct = account("me@x.com", None);
        let mut email = outgoing();
        email.to = format!("a@x.com, {}", "x".repeat(2500));
        let raw = build_local_draft_mime(&acct, &email).unwrap();
        assert_eq!(local_draft_recipients(&raw).unwrap()["to"], email.to.as_str());
    }

    #[test]
    fn typed_headers_cannot_be_ended_by_the_text_they_hold() {
        let acct = account("me@x.com", None);
        let mut email = outgoing();
        email.to = "a@x.com\r\nX-Injected: 1\u{85}\u{0}\tz".to_string();
        let raw = build_local_draft_mime(&acct, &email).unwrap();
        let mail = mailparse::parse_mail(&raw).unwrap();
        use mailparse::MailHeaderMap;
        assert!(mail.headers.get_first_value("X-Injected").is_none());
        assert_eq!(local_draft_recipients(&raw).unwrap()["to"], "a@x.com  X-Injected: 1   z");
    }

    /// An OAuth token opens the whole mailbox: the account's own host field must
    /// not be able to send it anywhere but Google, Microsoft or this machine.
    #[test]
    fn an_oauth_token_goes_only_to_google_microsoft_or_loopback() {
        let mut acct = account("me@gmail.com", None);
        acct.auth_type = Some("oauth2".to_string());
        acct.access_token = Some("ya29.token".to_string());
        for (host, allowed) in [
            ("smtp.gmail.com", true),
            ("SMTP.office365.com.", true),
            ("127.0.0.1", true),
            ("::1", true),
            ("localhost", true),
            ("smtp.gmail.com.evil.example", false),
            ("127.0.0.1.evil.example", false),
            ("smtp.fastmail.com", false),
            ("", false),
        ] {
            acct.smtp_host = Some(host.to_string());
            assert_eq!(smtp_credentials(&acct).is_ok(), allowed, "{host}");
            assert_eq!(acct.oauth_token_for(host).is_ok(), allowed, "{host}");
            if !host.is_empty() {
                assert_eq!(build_transport(&acct, Duration::from_secs(1), None).is_ok(), allowed, "{host}");
            }
        }
        // A password is the account's own for that server: not restricted.
        assert!(smtp_credentials(&account("me@x.com", None)).is_ok());
    }

    #[test]
    fn sending_builders_never_write_the_typed_headers() {
        let acct = account("me@x.com", None);
        let mut email = outgoing();
        email.to = "a@x.com".to_string();
        email.cc = Some("c@x.com".to_string());
        email.bcc = Some("d@x.com".to_string());
        for raw in [build_mime(&acct, &email).unwrap().raw_rfc2822, build_draft_mime(&acct, &email).unwrap().raw_rfc2822] {
            assert!(!String::from_utf8(raw).unwrap().to_lowercase().contains("x-mailvault-draft"));
        }
        assert!(local_draft_recipients(&build_local_draft_mime(&acct, &email).unwrap()).is_some());
    }

    // ── send-as identity ─────────────────────────────────────────────────

    fn account(email: &str, from_email: Option<&str>) -> ImapConfig {
        ImapConfig {
            email: email.to_string(),
            password: Some("pw".to_string()),
            host: "imap.fastmail.com".to_string(),
            port: None,
            secure: None,
            security: None,
            auth_type: None,
            access_token: None,
            smtp_host: Some("smtp.fastmail.com".to_string()),
            smtp_port: Some(587),
            smtp_secure: Some(false),
            name: Some("Test User".to_string()),
            oauth2_transport: None,
            from_email: from_email.map(String::from),
            jmap_session_url: None,
            jmap_auth: None,
            jmap_username: None,
        }
    }

    fn outgoing() -> OutgoingEmail {
        OutgoingEmail {
            to: "someone@example.com".to_string(),
            subject: "Hi".to_string(),
            text: Some("body".to_string()),
            html: None,
            cc: None,
            bcc: None,
            in_reply_to: None,
            references: None,
            attachments: None,
            message_id: None,
            smime: Default::default(),
            smime_keys: None,
        }
    }

    fn headers_of(cfg: &ImapConfig) -> String {
        let built = build_mime(cfg, &outgoing()).expect("build_mime");
        String::from_utf8_lossy(&built.raw_rfc2822).to_string()
    }

    #[test]
    fn address_list_skips_empty_segments() {
        let out = parse_address_list("a@b.com, , c@d.com,").unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].email.to_string(), "a@b.com");
        assert_eq!(out[1].email.to_string(), "c@d.com");
    }

    #[test]
    fn address_list_keeps_commas_inside_quoted_display_names() {
        let out = parse_address_list("\"Doe, John\" <j@d.com>, a@b.com").unwrap();
        assert_eq!(out.len(), 2, "got: {:?}", out);
        assert_eq!(out[0].email.to_string(), "j@d.com");
        assert_eq!(out[0].name.as_deref(), Some("Doe, John"));
        assert_eq!(out[1].email.to_string(), "a@b.com");
    }

    #[test]
    fn address_list_keeps_commas_inside_angle_brackets() {
        // Malformed but unambiguous — never split a <...> group.
        let out = parse_address_list("John <j@d.com>, Jane <jane@d.com>").unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].email.to_string(), "jane@d.com");
    }

    #[test]
    fn address_list_names_the_broken_fragment_on_error() {
        // Unquoted comma in a display name is still an error — the message
        // must name the fragment so the user can see what to fix.
        let err = parse_address_list("Doe, John <j@d.com>").unwrap_err();
        assert!(err.contains("Doe"), "error was: {}", err);
    }

    fn from_line(raw: &str) -> String {
        raw.lines()
            .find(|l| l.starts_with("From:"))
            .unwrap_or_else(|| panic!("no From header in: {}", raw))
            .to_string()
    }

    #[test]
    fn from_header_uses_send_as_override() {
        let raw = headers_of(&account("ABC@fastmail.fm", Some("DEF@fastmail.fm")));
        let from = from_line(&raw);
        assert!(from.contains("<DEF@fastmail.fm>"), "From was: {}", from);
        assert!(from.contains("Test User"), "From was: {}", from);
        assert!(!raw.contains("ABC@fastmail.fm"), "login leaked into headers: {}", raw);
        // The reporter explicitly does not want a Reply-To — we must not add one.
        assert!(!raw.to_lowercase().contains("reply-to:"));
    }

    #[test]
    fn from_header_falls_back_to_login() {
        for override_value in [None, Some(""), Some("   ")] {
            let raw = headers_of(&account("ABC@fastmail.fm", override_value));
            assert!(
                from_line(&raw).contains("<ABC@fastmail.fm>"),
                "override {:?} produced: {}", override_value, raw
            );
        }
    }

    fn named(email: &str, from_email: Option<&str>, name: &str) -> ImapConfig {
        ImapConfig { name: Some(name.to_string()), ..account(email, from_email) }
    }

    #[test]
    fn from_header_drops_a_name_that_is_the_address() {
        // Compose falls back to the address when no display name is set. lettre
        // RFC 2047-encodes it (`@` is not atom-safe), and Purelymail rejects
        // that header with "501 5.1.7 Invalid or unparseable From address".
        for name in ["prime@graphicmeat.com", "PRIME@graphicmeat.com", " prime@graphicmeat.com "] {
            let raw = headers_of(&named("prime@graphicmeat.com", None, name));
            assert_eq!(from_line(&raw), "From: prime@graphicmeat.com", "name {:?}", name);
        }
    }

    #[test]
    fn from_header_drops_a_name_that_is_the_login_under_send_as() {
        // The same fallback under a send-as override names the login, which
        // would both break the header and leak the login address.
        let raw = headers_of(&named("ABC@fastmail.fm", Some("DEF@fastmail.fm"), "ABC@fastmail.fm"));
        assert_eq!(from_line(&raw), "From: DEF@fastmail.fm");
        assert!(!raw.contains("ABC@fastmail.fm"), "login leaked into headers: {}", raw);
    }

    #[test]
    fn from_header_drops_a_blank_name() {
        let raw = headers_of(&named("me@x.com", None, "   "));
        assert_eq!(from_line(&raw), "From: me@x.com");
    }

    #[test]
    fn from_header_keeps_a_real_name() {
        let raw = headers_of(&named("prime@graphicmeat.com", None, "Rokas"));
        let from = from_line(&raw);
        assert!(from.contains("Rokas") && from.ends_with("<prime@graphicmeat.com>"), "From was: {}", from);
    }

    fn message_id_line(raw: &str) -> String {
        raw.lines()
            .find(|l| l.to_lowercase().starts_with("message-id:"))
            .unwrap_or_else(|| panic!("no Message-ID header in: {}", raw))
            .to_string()
    }

    #[test]
    fn message_id_domain_follows_from_address() {
        let raw = headers_of(&account("ABC@fastmail.fm", Some("hello@graphicmeat.com")));
        let msg_id = message_id_line(&raw);
        assert!(msg_id.contains("@graphicmeat.com"), "message-id was: {}", msg_id);
        assert!(!msg_id.contains("@fastmail.fm"), "message-id was: {}", msg_id);
    }

    #[test]
    fn message_id_is_bracketed() {
        // RFC 5322 §3.6.4: `msg-id = "<" id-left "@" id-right ">"`. lettre's
        // `.message_id(Some(v))` passes the value through verbatim, so an
        // unbracketed `v` ships an unbracketed — malformed — header.
        let raw = headers_of(&account("ABC@fastmail.fm", Some("hello@graphicmeat.com")));
        let value = message_id_line(&raw)
            .splitn(2, ':')
            .nth(1)
            .expect("message-id value")
            .trim()
            .to_string();
        assert!(value.starts_with('<'), "message-id was: {}", value);
        assert!(value.ends_with('>'), "message-id was: {}", value);
        // Brackets must wrap the whole addr-spec, not just decorate one end.
        let inner = &value[1..value.len() - 1];
        assert!(!inner.contains('<') && !inner.contains('>'), "message-id was: {}", value);
        assert!(inner.contains('@'), "message-id was: {}", value);
    }

    /// Built from JSON on purpose: this is the shape compose sends over the
    /// wire (`messageId` beside the rest), and it is what the daemon parses.
    fn outgoing_with_id(message_id: &str) -> OutgoingEmail {
        serde_json::from_value(serde_json::json!({
            "to": "someone@example.com", "subject": "Hi", "text": "body", "messageId": message_id,
        }))
        .expect("OutgoingEmail from JSON")
    }

    fn message_id_value(raw: &str) -> String {
        message_id_line(raw).splitn(2, ':').nth(1).unwrap_or("").trim().to_string()
    }

    /// One message, one Message-ID: compose stages its local Sent copy under
    /// the id `smtp_build_mime` gave it, and the copy that goes out (and the
    /// server's Sent copy, and every reply to it) must carry that same id, or
    /// nothing can ever match the local copy to the server's.
    #[test]
    fn a_caller_message_id_is_reused_verbatim() {
        let built = build_mime(&account("me@x.com", None), &outgoing_with_id("<staged.42@x.com>")).expect("build_mime");
        let raw = String::from_utf8_lossy(&built.raw_rfc2822).to_string();
        assert_eq!(message_id_value(&raw), "<staged.42@x.com>", "{raw}");
    }

    /// The id arrives from the frontend and lands in a header verbatim (lettre
    /// does not check it), so anything that is not a plain `<left@right>` is
    /// dropped for a fresh one — a CRLF in it would be a header injection.
    #[test]
    fn an_unsafe_message_id_is_replaced_by_a_generated_one() {
        let long = format!("<{}@x.com>", "a".repeat(990));
        let bad = [
            "<a@x.com>\r\nBcc: evil@attacker.test",
            "<a@x.com>\nBcc: evil@attacker.test",
            "a@x.com",
            "<a b@x.com>",
            "<a\t@x.com>",
            "<nodomain>",
            "<@x.com>",
            "<a@>",
            "<a@b@x.com>",
            "<<a@x.com>>",
            "<a@x.com",
            "<ä@x.com>",
            "",
            long.as_str(),
        ];
        for id in bad {
            let built = build_mime(&account("me@x.com", None), &outgoing_with_id(id)).expect("build_mime");
            let raw = String::from_utf8_lossy(&built.raw_rfc2822).to_string();
            let value = message_id_value(&raw);
            assert_ne!(value, id, "unsafe id {id:?} was used");
            assert!(value.starts_with('<') && value.ends_with("@x.com>"), "id {id:?} produced {value}");
            assert!(!raw.to_lowercase().contains("evil@attacker.test"), "id {id:?} injected a header: {raw}");
        }
    }

    #[test]
    fn a_display_name_with_a_line_break_builds_instead_of_panicking() {
        let built = build_mime(&named("a@x.com", None, "Rokas\r\nBcc: evil@attacker.test"), &outgoing()).unwrap();
        let raw = String::from_utf8_lossy(&built.raw_rfc2822).to_lowercase();
        assert!(!raw.contains("\nbcc: evil@attacker.test"), "{raw}");
    }

    #[test]
    fn from_address_helper_prefers_override() {
        assert_eq!(account("a@x.com", Some("b@x.com")).from_address(), "b@x.com");
        assert_eq!(account("a@x.com", None).from_address(), "a@x.com");
        assert_eq!(account("a@x.com", Some("  ")).from_address(), "a@x.com");
        assert_eq!(account("a@x.com", Some(" b@x.com ")).from_address(), "b@x.com");
    }

    #[test]
    fn error_mapping_flags_send_as_rejection() {
        let cases = [
            "550 5.7.1 Sender address rejected: not owned by user ABC@fastmail.fm",
            "553 5.7.1 <DEF@fastmail.fm>: Sender address rejected",
            "SendAsDenied; DEF@contoso.com not allowed to send as",
        ];
        for raw in cases {
            let msg = friendly_smtp_error("smtp.x.com", 587, "DEF@fastmail.fm", raw);
            assert!(msg.contains("refused to send as DEF@fastmail.fm"), "{} → {}", raw, msg);
        }
    }

    // ── Microsoft Graph send ─────────────────────────────────────────────

    fn refused(status: u16, code: Option<&str>, retry_after: Option<u64>) -> SendMailError {
        SendMailError::Refused { status, code: code.map(String::from), message: Some("refused".into()), retry_after }
    }

    /// Each Graph refusal in the user's terms, and whether Scheduled Send may
    /// try it again: sign-in, sender and size end the row, throttling, server
    /// faults and a timeout do not. None of it is the SMTP wording.
    #[test]
    fn graph_send_errors_are_worded_and_classified() {
        let word = |e: &SendMailError| friendly_graph_send_error("me@outlook.com", "alias@outlook.com", e);
        let cases = [
            (refused(401, Some("InvalidAuthenticationToken"), None), "Sign in to this account again", true),
            (refused(403, Some("ErrorAccessDenied"), None), "Sign in to this account again", true),
            (refused(403, Some("ErrorSendAsDenied"), None), "refused to send as alias@outlook.com", true),
            (refused(400, Some("ErrorSendAsDenied"), None), "refused to send as alias@outlook.com", true),
            (refused(413, None, None), "the limit is 4 MB", true),
            (SendMailError::TooLarge { encoded_bytes: 5 * 1024 * 1024 }, "5.0 MB once encoded, and the limit is 4 MB", true),
            (refused(429, Some("ApplicationThrottled"), Some(7)), "Try again in 7 seconds", false),
            (refused(429, None, None), "HTTP 429", false),
            (refused(500, Some("InternalServerError"), None), "HTTP 500", false),
            (refused(503, None, None), "HTTP 503", false),
            (refused(400, Some("ErrorInvalidRecipients"), None), "HTTP 400: ErrorInvalidRecipients: refused", false),
            // Graph may have taken it: never tried again, or it goes twice.
            (SendMailError::Transport { timed_out: true, maybe_sent: true, detail: "x".into() }, "may have gone out", true),
            (SendMailError::Transport { timed_out: false, maybe_sent: true, detail: "x".into() }, "may have gone out", true),
            // No connection was made: Graph cannot have it, so try again.
            (SendMailError::Transport { timed_out: true, maybe_sent: false, detail: "connect timed out".into() }, "connect timed out", false),
            (SendMailError::Transport { timed_out: false, maybe_sent: false, detail: "tcp connect error".into() }, "tcp connect error", false),
        ];
        for (err, want, terminal) in cases {
            let msg = word(&err);
            assert!(msg.contains(want), "{err:?} -> {msg}");
            assert_eq!(is_terminal_send_error(&msg), terminal, "{err:?} -> {msg}");
            assert!(!msg.contains("Authentication failed for"), "{msg}");
            assert!(!msg.contains('\u{2014}'), "no em dash in a new message: {msg}");
        }
        // The SMTP wordings keep their classification.
        assert!(is_terminal_send_error(&friendly_smtp_error("smtp.x.com", 587, "me@x.com", "535 Authentication failed")));
        assert!(is_terminal_send_error(&friendly_smtp_error("smtp.x.com", 587, "me@x.com", "SendAsDenied")));
        assert!(!is_terminal_send_error(&friendly_smtp_error("smtp.x.com", 587, "me@x.com", "operation timed out")));
    }

    fn identity(id: &str, email: &str) -> Identity {
        Identity { id: id.into(), email: email.into(), name: String::new(), may_delete: false }
    }

    /// An exact address wins over a wildcard, case-insensitively; a wildcard
    /// covers its own domain only; nothing else is guessed.
    #[test]
    fn a_jmap_identity_is_picked_by_exact_address_then_by_domain_wildcard() {
        let ids = [identity("id1", "Alice@Example.test"), identity("id2", "*@example.test"), identity("id3", "sales@example.test")];
        assert_eq!(pick_identity(&ids, "alice@example.test").map(|i| i.id.as_str()), Some("id1"));
        assert_eq!(pick_identity(&ids, " SALES@example.test ").map(|i| i.id.as_str()), Some("id3"), "exact beats the wildcard");
        assert_eq!(pick_identity(&ids, "support@EXAMPLE.test").map(|i| i.id.as_str()), Some("id2"));
        assert!(pick_identity(&ids, "alice@other.test").is_none());
        assert!(pick_identity(&ids, "not-an-address").is_none());
        assert!(pick_identity(&[], "alice@example.test").is_none());
    }

    /// A refusal destroys the unsent copy and says which refusal; no answer
    /// keeps it and says the message may be out, which no retry follows.
    #[test]
    fn a_jmap_submission_failure_is_a_refusal_only_when_the_server_answered() {
        let refused = JmapError::Method { kind: "forbiddenFrom".into(), description: Some("may not send as x".into()) };
        let (msg, destroy) = jmap_submit_failure(Some(&refused));
        assert_eq!(msg, "E_JMAP_SUBMIT:forbiddenFrom: may not send as x");
        assert!(destroy && is_terminal_send_error(&msg));

        let (msg, destroy) = jmap_submit_failure(Some(&JmapError::Method { kind: "serverFail".into(), description: None }));
        assert!(msg.starts_with("E_JMAP_SUBMIT:serverFail: "), "{msg}");
        assert!(destroy && !is_terminal_send_error(&msg), "a server fault is worth another try: {msg}");

        for (err, destroy_want) in [(JmapError::Unauthorized, true), (JmapError::RateLimited { retry_after: Some(3) }, true)] {
            let (msg, destroy) = jmap_submit_failure(Some(&err));
            assert_eq!((msg.as_str(), destroy), (err.to_string().as_str(), destroy_want));
        }

        for err in [None, Some(JmapError::Transport("connection closed".into())), Some(JmapError::Protocol("bad JMAP response".into()))] {
            let (msg, destroy) = jmap_submit_failure(err.as_ref());
            assert!(msg.contains(MAY_HAVE_GONE_OUT), "{err:?} -> {msg}");
            assert!(!destroy, "{err:?}: the copy may be the Sent copy of a message that went");
            assert!(is_terminal_send_error(&msg), "{msg}");
            assert!(!msg.contains('\u{2014}'), "{msg}");
        }
    }

    /// A 3xx or 4xx status line without a JMAP problem body is a request the
    /// server turned away before any method ran: a refusal, so the unsent
    /// copy goes and the send may be tried again. A 5xx may have run the
    /// submission: kept, and worded as possibly sent.
    #[test]
    fn a_jmap_http_3xx_or_4xx_answer_is_a_refusal_and_5xx_may_have_gone_out() {
        for status in ["HTTP 302", "HTTP 400", "HTTP 404", "HTTP 413"] {
            let (msg, destroy) = jmap_submit_failure(Some(&JmapError::Protocol(status.into())));
            assert_eq!(msg, format!("E_JMAP_SUBMIT:serverFail: the server turned the request away ({status})"));
            assert!(destroy, "{status}: nothing was sent, the copy goes");
            assert!(!is_terminal_send_error(&msg), "{status}: worth another try");
        }
        for status in ["HTTP 500", "HTTP 502", "HTTP x"] {
            let (msg, destroy) = jmap_submit_failure(Some(&JmapError::Protocol(status.into())));
            assert!(msg.contains(MAY_HAVE_GONE_OUT), "{status} -> {msg}");
            assert!(!destroy, "{status}: may be the Sent copy of a message that went");
        }
    }

    /// Scheduled Send ends a row on the JMAP refusals and keeps trying the rest.
    #[test]
    fn jmap_send_errors_are_classified_for_the_retry_ladder() {
        for terminal in [
            "E_JMAP_AUTH: authentication failed",
            "E_JMAP_AUTH: there is no password or API token for a@x.test to send with",
            "E_JMAP_NO_IDENTITY: the server lists no identity for b@x.test, so it will not send as that address",
            "E_JMAP_NO_SUBMISSION: the server does not let a@x.test send with these credentials",
            "E_JMAP_TOO_LARGE: this message is 9 bytes and the server takes at most 1 bytes",
            "E_JMAP_SUBMIT:forbiddenToSend: quota",
            "E_JMAP_SUBMIT:noRecipients: the server refused the message",
            "E_JMAP_SUBMIT:tooManyRecipients: x",
        ] {
            assert!(is_terminal_send_error(terminal), "{terminal}");
        }
        for transient in [
            "E_JMAP_RATE: rate limited, retry after 3s",
            "E_JMAP_TRANSPORT: dns error",
            "E_JMAP_PROTOCOL: HTTP 500",
            "E_JMAP_SUBMIT:serverFail: the server refused the message",
        ] {
            assert!(!is_terminal_send_error(transient), "{transient}");
        }
    }

    /// The send's budget is the SMTP and Graph one.
    #[test]
    fn the_jmap_send_budget_grows_with_size_and_is_capped() {
        assert_eq!(jmap_send_timeout(0), Duration::from_secs(60));
        assert_eq!(jmap_send_timeout(5_000_000), Duration::from_secs(160));
        assert_eq!(jmap_send_timeout(500_000_000), Duration::from_secs(600));
    }

    /// A sign-in or throttle message must not read as the network being down
    /// (that would park the row as offline instead of classifying it).
    #[test]
    fn graph_refusal_wording_does_not_look_like_a_network_outage() {
        for err in [refused(401, None, None), refused(403, Some("ErrorSendAsDenied"), None), refused(429, None, Some(3)), refused(500, None, None)] {
            let msg = friendly_graph_send_error("me@outlook.com", "me@outlook.com", &err);
            assert!(!crate::net::looks_like_network_down(&msg), "{msg}");
        }
    }

    fn mailbox(s: &str) -> Mailbox {
        s.parse().unwrap()
    }

    #[test]
    fn bcc_header_is_added_at_the_end_of_the_header_block() {
        let raw = b"From: a@x.com\r\nTo: b@x.com\r\nSubject: s\r\n\r\nbody\r\n".to_vec();
        let out = String::from_utf8(with_bcc_header(raw, &[mailbox("c@x.com"), mailbox("D <d@x.com>")])).unwrap();
        assert_eq!(out, "From: a@x.com\r\nTo: b@x.com\r\nSubject: s\r\nBcc: c@x.com, D <d@x.com>\r\n\r\nbody\r\n");
    }

    #[test]
    fn bcc_header_follows_a_bare_lf_message() {
        let raw = b"From: a@x.com\nTo: b@x.com\n\nbody\n".to_vec();
        let out = String::from_utf8(with_bcc_header(raw, &[mailbox("c@x.com")])).unwrap();
        assert_eq!(out, "From: a@x.com\nTo: b@x.com\nBcc: c@x.com\n\nbody\n");
    }

    /// The header block ends at the first blank line, whatever its line
    /// ending: a bare-LF message whose body holds a CRLF blank line had the
    /// Bcc written into its body, where Graph never reads it.
    #[test]
    fn bcc_header_goes_at_the_first_blank_line_whatever_its_line_ending() {
        let lf = b"From: a@x.com\nTo: b@x.com\n\nbody\r\n\r\nmore\n".to_vec();
        let out = String::from_utf8(with_bcc_header(lf, &[mailbox("c@x.com")])).unwrap();
        assert_eq!(out, "From: a@x.com\nTo: b@x.com\nBcc: c@x.com\n\nbody\r\n\r\nmore\n");

        // The other way round already held: a CRLF message with a bare-LF
        // blank line in its body.
        let crlf = b"From: a@x.com\r\nTo: b@x.com\r\n\r\nbody\n\nmore\r\n".to_vec();
        let out = String::from_utf8(with_bcc_header(crlf, &[mailbox("c@x.com")])).unwrap();
        assert_eq!(out, "From: a@x.com\r\nTo: b@x.com\r\nBcc: c@x.com\r\n\r\nbody\n\nmore\r\n");
    }

    #[test]
    fn bcc_header_is_never_doubled_and_never_empty() {
        let has = b"From: a@x.com\r\nBCC: kept@x.com\r\n\r\nbody".to_vec();
        assert_eq!(with_bcc_header(has.clone(), &[mailbox("c@x.com")]), has, "an existing Bcc (any case) is the message's own");
        let none = b"From: a@x.com\r\n\r\nbody".to_vec();
        assert_eq!(with_bcc_header(none.clone(), &[]), none, "no Bcc recipients, no header");
        // A "bcc:" inside the body is not a header.
        let body_only = b"From: a@x.com\r\n\r\nbcc: not-a-header@x.com".to_vec();
        let out = String::from_utf8(with_bcc_header(body_only, &[mailbox("c@x.com")])).unwrap();
        assert!(out.starts_with("From: a@x.com\r\nBcc: c@x.com\r\n\r\n"), "{out}");
    }

    /// The SMTP path is untouched by the Graph branch: a non-Graph account
    /// without an SMTP host still fails on that, not by going to Graph.
    #[tokio::test]
    async fn a_non_graph_account_never_takes_the_graph_path() {
        let mut cfg = account("me@x.com", None);
        cfg.smtp_host = None;
        let built = build_mime(&cfg, &outgoing()).unwrap();
        let err = send_built(&cfg, &outgoing(), built).await.err().expect("no SMTP host");
        assert_eq!(err, "SMTP host not configured");
        assert!(!cfg.uses_graph());
    }

    // ── inline images (cid:) ─────────────────────────────────────────────

    fn attachment(filename: &str, content_type: &str, cid: Option<&str>) -> OutgoingAttachment {
        OutgoingAttachment {
            filename: filename.to_string(),
            // Valid base64; the bytes themselves don't matter here.
            content: "iVBORw0KGgo=".to_string(),
            content_type: Some(content_type.to_string()),
            cid: cid.map(String::from),
        }
    }

    fn raw_with(html: Option<&str>, attachments: Vec<OutgoingAttachment>) -> String {
        let mut email = outgoing();
        email.html = html.map(String::from);
        email.attachments = Some(attachments);
        let built = build_mime(&account("me@x.com", None), &email).expect("build_mime");
        String::from_utf8_lossy(&built.raw_rfc2822).to_string()
    }

    #[test]
    fn inline_attachment_builds_multipart_related() {
        let raw = raw_with(
            Some("<p>hi</p><img src=\"cid:logo1\">"),
            vec![attachment("logo.png", "image/png", Some("logo1"))],
        );
        assert!(raw.contains("multipart/related"), "{}", raw);
        assert!(raw.contains("Content-ID: <logo1>"), "{}", raw);
        assert!(raw.contains("Content-Disposition: inline"), "{}", raw);
        // The HTML must survive verbatim or the cid reference dangles.
        assert!(raw.contains("cid:logo1"), "{}", raw);
        // No regular attachments — nothing to wrap in mixed.
        assert!(!raw.contains("multipart/mixed"), "{}", raw);
    }

    #[test]
    fn inline_and_regular_attachments_nest_related_inside_mixed() {
        let raw = raw_with(
            Some("<p>hi</p><img src=\"cid:logo1\">"),
            vec![
                attachment("logo.png", "image/png", Some("logo1")),
                attachment("notes.pdf", "application/pdf", None),
            ],
        );
        let mixed = raw.find("multipart/mixed").expect("multipart/mixed missing");
        let related = raw.find("multipart/related").expect("multipart/related missing");
        assert!(mixed < related, "related must nest inside mixed: {}", raw);
        assert!(
            raw.contains("Content-Disposition: attachment; filename=\"notes.pdf\""),
            "{}",
            raw
        );
    }

    /// A signature logo as compose hands it over (extractInlineImages): the
    /// HTML points at it by cid, the part carries it. Readers that show the
    /// text part keep the words; the rest render the picture from the part,
    /// since Gmail and Outlook drop a data: URI. A scheduled send is frozen
    /// through `build_draft_mime`, so both builders are pinned.
    #[test]
    fn signature_logo_travels_as_an_inline_part_beside_the_text_alternative() {
        let mut email = outgoing();
        email.text = Some("Thanks!\n\n--\nRokas".to_string());
        email.html = Some(
            "<p>Thanks!</p><p></p><p>--</p><p>Rokas</p><p><img src=\"cid:sig-1@mailvault.inline\" alt=\"logo.png\"></p>"
                .to_string(),
        );
        email.attachments = Some(vec![attachment("logo.png", "image/png", Some("sig-1@mailvault.inline"))]);
        let cfg = account("me@x.com", None);
        for built in [build_mime(&cfg, &email).expect("build_mime"), build_draft_mime(&cfg, &email).expect("build_draft_mime")] {
            let raw = String::from_utf8_lossy(&built.raw_rfc2822).to_string();
            let related = raw.find("multipart/related").expect("multipart/related missing");
            let alternative = raw.find("multipart/alternative").expect("multipart/alternative missing");
            assert!(related < alternative, "the text/html pair must nest inside related: {}", raw);
            assert!(raw.contains("Content-Type: text/plain"), "{}", raw);
            assert!(raw.contains("Rokas"), "{}", raw);
            // The html part is quoted-printable: undo its soft line breaks.
            let unfolded = raw.replace("=\r\n", "").replace("=\n", "");
            assert!(unfolded.contains("cid:sig-1@mailvault.inline"), "{}", raw);
            assert!(raw.contains("Content-ID: <sig-1@mailvault.inline>"), "{}", raw);
            assert!(raw.contains("Content-Type: image/png"), "{}", raw);
            assert!(raw.contains("Content-Disposition: inline; filename=\"logo.png\""), "{}", raw);
            // The picture's bytes themselves, not a reference to them.
            assert!(raw.contains("iVBORw0KGgo="), "{}", raw);
            assert!(!raw.contains("data:image"), "{}", raw);
            // An inline logo is not a file the user attached.
            assert!(!raw.contains("multipart/mixed"), "{}", raw);
        }
    }

    #[test]
    fn regular_attachment_without_cid_keeps_mixed_shape() {
        let raw = raw_with(None, vec![attachment("notes.pdf", "application/pdf", None)]);
        assert!(raw.contains("multipart/mixed"), "{}", raw);
        assert!(!raw.contains("multipart/related"), "{}", raw);
    }

    /// The name goes out and comes back as the user's file had it, whatever type it was given.
    #[test]
    fn office_attachments_keep_their_extension() {
        let exts = ["xls", "xlsx", "doc", "docx", "ppt", "pptx"];
        for ext in exts {
            for mime in exts.map(|e| crate::mime_types::mime_of_ext(e).unwrap()) {
                let name = format!("Sąskaitų suvestinė už metus.{ext}");
                let raw = raw_with(Some("<p>hi</p>"), vec![attachment(&name, mime, None)]);
                let read = crate::vault_eml::parse_eml_bytes_light(raw.as_bytes(), 1, vec![]).unwrap();
                assert_eq!(read.attachments[0].filename.as_deref(), Some(name.as_str()), "{mime}");
            }
        }
    }

    #[test]
    fn blank_cid_is_a_regular_attachment() {
        let raw = raw_with(None, vec![attachment("notes.pdf", "application/pdf", Some("  "))]);
        assert!(!raw.contains("multipart/related"), "{}", raw);
        assert!(raw.contains("Content-Disposition: attachment"), "{}", raw);
    }

    #[test]
    fn error_mapping_does_not_flag_recipient_550() {
        // Bare 550 is also "recipient mailbox unavailable" — must not be
        // reported as a sender-identity problem.
        let msg = friendly_smtp_error("smtp.x.com", 587, "DEF@fastmail.fm",
            "550 5.1.1 <nobody@example.com>: Recipient address rejected: User unknown");
        assert!(!msg.contains("refused to send as"), "{}", msg);
    }

    // ── the wire, against the mock SMTP server ──────────────────────────────────
    //
    // Everything above tests what we BUILD; these test what a real SMTP server
    // sees and what comes back. The e2e harness leans on exactly this pairing —
    // `MAILVAULT_SMTP_PLAINTEXT=1` plus `mock-imap`'s SMTP listener — and an e2e
    // cycle on the runner is fifteen minutes, so the handshake is pinned here.

    mod wire_tests {
        use super::super::*;
        use super::{account, outgoing};
        use mock_imap::{MockImap, Scenario};

        /// What a server stores for `bytes`: DATA ends with `CRLF.CRLF`, and the
        /// CRLF is the message's last line ending, so a message without one gets
        /// one (RFC 5321 §4.1.1.4). The wire cannot tell the two apart.
        fn on_the_wire(bytes: &[u8]) -> Vec<u8> {
            let mut v = bytes.to_vec();
            if !v.ends_with(b"\r\n") {
                v.extend_from_slice(b"\r\n");
            }
            v
        }

        /// The hatch is a process-wide env var and cargo runs these in parallel.
        static ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

        fn config_for(server: &MockImap) -> ImapConfig {
            let mut cfg = account("luke@mock.test", None);
            cfg.smtp_host = Some("127.0.0.1".to_string());
            cfg.smtp_port = Some(server.smtp_port());
            cfg.smtp_secure = Some(false);
            cfg
        }

        async fn send_to(server: &MockImap, to: &str) -> Result<SendResult, String> {
            let cfg = config_for(server);
            let mut email = outgoing();
            email.to = to.to_string();
            email.subject = "Wire subject".to_string();
            let built = build_mime(&cfg, &email).expect("build_mime");
            send_built(&cfg, &email, built).await
        }

        #[tokio::test]
        async fn a_send_succeeds_against_the_mock_and_the_server_holds_the_message() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());

            let result = send_to(&server, "partner@example.com").await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            let result = result.expect("send against the mock SMTP server");
            assert!(!result.raw_rfc2822.is_empty());

            // The bytes the server took in are the message we built, not a
            // paraphrase of it — dot-stuffing and the terminator both undone.
            let sent = server.sent_messages();
            assert_eq!(sent.len(), 1, "commands: {:?}", server.smtp_commands());
            let raw = String::from_utf8_lossy(&sent[0]).to_string();
            assert!(raw.contains("Subject: Wire subject"), "{}", raw);
            assert!(raw.contains("To: partner@example.com"), "{}", raw);
            assert!(raw.contains("From: \"Test User\" <luke@mock.test>"), "{}", raw);

            // It authenticated on the way in — a mock that skipped AUTH would let a
            // broken credential path pass unnoticed.
            let log = server.smtp_commands();
            assert!(log.iter().any(|l| l.starts_with("AUTH")), "{:?}", log);
            assert!(log.iter().any(|l| l.starts_with("RCPT TO:<partner@example.com>")), "{:?}", log);
        }

        /// Network Activity: one SMTP event per send, bytes up = the message,
        /// the account named by its address.
        #[tokio::test]
        async fn a_send_records_one_smtp_event_with_the_message_size() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());

            let result = send_to(&server, "partner@example.com").await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            let result = result.expect("send against the mock SMTP server");

            let events: Vec<_> = crate::net_activity::snapshot()
                .into_iter()
                .filter(|e| e.protocol == Protocol::Smtp && e.port == server.smtp_port())
                .collect();
            assert_eq!(events.len(), 1, "{events:?}");
            let e = &events[0];
            assert_eq!(e.purpose, "send");
            assert_eq!(e.result, "ok");
            assert_eq!(e.host, "127.0.0.1");
            assert_eq!(e.direction, crate::net_activity::Direction::Out);
            assert_eq!(e.bytes_up, result.raw_rfc2822.len() as u64);
            assert_eq!(e.account.as_deref(), Some("luke@mock.test"), "the page names the account");
        }

        /// What the SMTP server takes in carries the id compose staged the
        /// local copy under — `send_email` builds its own MIME, and used to
        /// mint a second id for it.
        #[tokio::test]
        async fn send_email_delivers_the_caller_message_id() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let cfg = config_for(&server);
            let email: OutgoingEmail = serde_json::from_value(serde_json::json!({
                "to": "partner@example.com", "subject": "Wire subject", "text": "body",
                "messageId": "<staged.7@mock.test>",
            }))
            .unwrap();

            let result = send_email(&cfg, &email).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            let result = result.expect("send against the mock SMTP server");

            let sent = server.sent_messages();
            assert_eq!(sent.len(), 1);
            let raw = String::from_utf8_lossy(&sent[0]).to_string();
            assert!(raw.contains("Message-ID: <staged.7@mock.test>\r\n"), "{raw}");
            // And the bytes handed back for the Sent APPEND are those same bytes.
            assert_eq!(on_the_wire(&result.raw_rfc2822), sent[0]);
        }

        /// SMTP carries Bcc on the envelope only. The Graph path puts a Bcc
        /// header into the MIME (Graph has no envelope); none of that may leak
        /// into what an SMTP server is handed, or every recipient sees it.
        #[tokio::test]
        async fn the_smtp_path_keeps_bcc_off_the_message_and_on_the_envelope() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let cfg = config_for(&server);
            let mut email = outgoing();
            email.to = "partner@example.com".to_string();
            email.bcc = Some("Hidden Person <hidden@example.com>".to_string());

            let built = build_mime(&cfg, &email).expect("build_mime");
            let result = send_built(&cfg, &email, built).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            result.expect("send against the mock SMTP server");

            let sent = server.sent_messages();
            assert_eq!(sent.len(), 1);
            let raw = String::from_utf8_lossy(&sent[0]).to_string();
            let headers = raw.split("\r\n\r\n").next().unwrap_or("").to_lowercase();
            assert!(!headers.contains("\nbcc:") && !headers.starts_with("bcc:"), "{raw}");
            assert!(!raw.contains("hidden@example.com"), "{raw}");
            let log = server.smtp_commands();
            assert!(log.iter().any(|l| l.starts_with("RCPT TO:<hidden@example.com>")), "{log:?}");
        }

        /// Compose's staged copy goes out as it is: the bytes the build made,
        /// not a second build, with the recipients the build put on its
        /// envelope (Bcc there only, a Cc list it could not read left out).
        #[tokio::test]
        async fn send_staged_sends_the_built_bytes_on_the_builds_envelope() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let cfg = config_for(&server);
            let mut email = outgoing();
            email.to = "partner@example.com".to_string();
            email.cc = Some("copy@example.com".to_string());
            email.bcc = Some("Hidden Person <hidden@example.com>".to_string());
            let built = build_mime(&cfg, &email).expect("build_mime");
            email.message_id = message_id_of(&built.raw_rfc2822);
            let mut unreadable_cc = outgoing();
            unreadable_cc.to = email.to.clone();
            unreadable_cc.cc = Some("not an address <<".to_string());
            unreadable_cc.bcc = email.bcc.clone();

            let result = send_staged(&cfg, &email, built.raw_rfc2822.clone()).await;
            let second = send_staged(&cfg, &unreadable_cc, built.raw_rfc2822.clone()).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            let result = result.expect("send against the mock SMTP server");
            second.expect("a Cc list the build dropped does not fail the send");

            let sent = server.sent_messages();
            assert_eq!(sent.len(), 2);
            assert_eq!(sent[0], on_the_wire(&built.raw_rfc2822), "the staged bytes, not a rebuild");
            assert_eq!(result.raw_rfc2822, built.raw_rfc2822);
            let log = server.smtp_commands();
            let rcpts = |who: &str| log.iter().filter(|l| l.starts_with(&format!("RCPT TO:<{who}>"))).count();
            assert_eq!(rcpts("partner@example.com"), 2, "{log:?}");
            assert_eq!(rcpts("copy@example.com"), 1, "{log:?}");
            assert_eq!(rcpts("hidden@example.com"), 2, "{log:?}");
            assert!(log.iter().any(|l| l.starts_with("MAIL FROM:<luke@mock.test>")), "{log:?}");
        }

        fn smime_email() -> OutgoingEmail {
            use crate::smime::import_p12;
            let id = |file: &[u8], password| import_p12(file, password).unwrap().remove(0);
            let ann = id(include_bytes!("../tests/fixtures/smime/ann.p12"), "");
            let contacts = vec![
                id(include_bytes!("../tests/fixtures/smime/bob.p12"), "secret").cert().unwrap(),
                id(include_bytes!("../tests/fixtures/smime/kim-ec384.p12"), "secret").cert().unwrap(),
            ];
            let mut email = outgoing();
            email.to = "bob@x.test".into();
            email.bcc = Some("Kim <kim@x.test>, robert@x.test".into());
            email.smime = Protect { sign: true, encrypt: true };
            email.smime_keys = Some(Keys { ids: vec![ann], contacts, ..Default::default() });
            email
        }

        /// Each Bcc person of an encrypted mail gets one only they can read, and nobody else can
        /// tell: not from the main mail's bytes, nor from its envelope.
        #[tokio::test]
        async fn bcc_people_of_an_encrypted_mail_get_copies_of_their_own() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let mut cfg = config_for(&server);
            cfg.from_email = Some("ann@x.test".into());
            let email = smime_email();
            let built = build_mime(&cfg, &email).expect("build_mime");
            let raw = built.raw_rfc2822.clone();
            let result = send_built(&cfg, &email, built).await;
            let frozen = FrozenEnvelope { from: "ann@x.test".into(), to: "bob@x.test".into(), bcc: "kim@x.test".into(), smime_keys: email.smime_keys.clone(), ..Default::default() };
            let scheduled = send_raw(&cfg, &frozen, raw.clone()).await;
            let without_keys = send_raw_phased(&cfg, &FrozenEnvelope { smime_keys: None, ..frozen }, raw.clone()).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            assert_eq!(result.expect("sent").raw_rfc2822, raw, "Sent keeps the main mail");
            scheduled.expect("scheduled");
            assert_eq!(without_keys.err().unwrap().phase, SendPhase::NotSent);

            let sent = server.sent_messages();
            assert_eq!(sent.len(), 5);
            assert_eq!([&sent[2], &sent[4]], [&on_the_wire(&raw), &on_the_wire(&raw)], "the main mail goes last");
            let kim = crate::smime::import_p12(include_bytes!("../tests/fixtures/smime/kim-ec384.p12"), "secret").unwrap();
            let reads = |n: usize| crate::smime::decrypt(&sent[n], &kim).is_ok();
            assert_eq!([reads(0), reads(1), reads(2), reads(3), reads(4)], [true, false, false, true, false]);
            assert!(!sent.iter().any(|m| String::from_utf8_lossy(m).contains("kim@x.test")), "a Bcc address in a message");
            let rcpts: Vec<String> = server.smtp_commands().into_iter().filter(|l| l.starts_with("RCPT TO:")).collect();
            assert_eq!(rcpts.iter().map(|r| r.split(['<', '>']).nth(1).unwrap()).collect::<Vec<_>>(), ["kim@x.test", "robert@x.test", "bob@x.test", "kim@x.test", "bob@x.test"]);
        }

        #[tokio::test]
        async fn a_send_that_stops_after_a_bcc_copy_is_never_tried_again() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let refuse = |who: &str| MockImap::start(Scenario::new().smtp_refuse(who));
            let (main, copy) = (refuse("bob@x.test"), refuse("kim@x.test"));
            let email = smime_email();
            let mut errors = Vec::new();
            for server in [&main, &copy] {
                let mut cfg = config_for(server);
                cfg.from_email = Some("ann@x.test".into());
                let built = build_mime(&cfg, &email).expect("build_mime");
                errors.push(send_built_phased(&cfg, &email, built).await.err().expect("refused"));
            }
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            assert_eq!(errors[0].phase, SendPhase::MayHaveSent);
            assert!(errors[0].message.starts_with("2 of 2 Bcc") && is_terminal_send_error(&errors[0].message), "{}", errors[0].message);
            assert_eq!(errors[1].phase, SendPhase::NotSent, "the first copy: nobody got anything");
            assert!(copy.sent_messages().is_empty());
        }

        #[test]
        fn a_copy_for_graph_names_nobody_and_is_a_message_of_its_own() {
            let raw = b"From: a@x.test\r\nTo: b@x.test,\r\n c@x.test\r\nCC: d@x.test\r\nMessage-ID: <1@x.test>\r\nSubject: s\r\n\r\nTo: body\r\n";
            let out = String::from_utf8(as_own_message(raw, "a@x.test", &["to:", "cc:"])).unwrap();
            assert!(out.starts_with("From: a@x.test\r\nSubject: s\r\nMessage-ID: <") && out.ends_with("@x.test>\r\n\r\nTo: body\r\n"), "{out}");
            assert!(!out.contains("<1@x.test>"));
        }

        #[tokio::test]
        async fn a_refused_recipient_fails_the_send_and_leaves_nothing_behind() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new().smtp_refuse("@refused.test"));

            let result = send_to(&server, "bounce@refused.test").await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");

            let Err(err) = result else { panic!("a 550 at RCPT TO must fail the send") };
            assert!(err.contains("550") || err.to_lowercase().contains("reject"), "{}", err);
            // The refusal is the whole point: nothing may reach the server.
            assert!(server.sent_messages().is_empty());
        }

        /// The scheduled-send path: build once, freeze the bytes, then send
        /// those exact bytes through `send_raw` rather than through the
        /// `Message` object `send_built` would re-serialize.
        #[tokio::test]
        async fn send_raw_delivers_the_exact_frozen_bytes() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let cfg = config_for(&server);

            let mut email = outgoing();
            email.to = "partner@example.com".to_string();
            let built = build_mime(&cfg, &email).expect("build_mime");
            let frozen = built.raw_rfc2822.clone();

            let envelope = FrozenEnvelope {
                from: cfg.from_address().to_string(),
                to: "partner@example.com".to_string(),
                ..Default::default()
            };
            let result = send_raw(&cfg, &envelope, frozen.clone()).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            result.expect("send_raw against the mock SMTP server");

            let sent = server.sent_messages();
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0], on_the_wire(&frozen), "the server must receive the exact frozen bytes, not a re-serialization");
        }

        #[tokio::test]
        async fn send_raw_with_no_recipients_is_an_error_and_nothing_is_sent() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
            let server = MockImap::start(Scenario::new());
            let cfg = config_for(&server);
            let envelope = FrozenEnvelope { from: cfg.from_address().to_string(), ..Default::default() };

            let result = send_raw(&cfg, &envelope, b"From: a@b.com\r\n\r\nbody".to_vec()).await;
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");

            let Err(err) = result else { panic!("no to/cc/bcc must refuse to send") };
            assert!(err.contains("no recipients"), "{err}");
            assert!(server.sent_messages().is_empty());
        }

        #[tokio::test]
        async fn without_the_env_hatch_the_plaintext_server_is_refused() {
            let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
            std::env::remove_var("MAILVAULT_SMTP_PLAINTEXT");
            let server = MockImap::start(Scenario::new());

            // STARTTLS is required by default and the mock does not offer it, so a
            // shipped binary cannot be talked into plaintext by the port alone.
            let Err(err) = send_to(&server, "partner@example.com").await else {
                panic!("STARTTLS is required by default — a plaintext server must not be used")
            };
            assert!(!err.is_empty());
            assert!(server.sent_messages().is_empty(), "a message crossed an unencrypted link");
        }
    }
}
