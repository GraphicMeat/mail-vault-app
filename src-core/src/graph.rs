use base64::Engine;
use crate::net_activity::{http_client, http_client_with, pause_before_repeat, worth_repeating, Tracked};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::imap::{EmailAddress, EmailHeader, ServerSearch};

// ---------------------------------------------------------------------------
// Domain detection
// ---------------------------------------------------------------------------

/// Personal Microsoft domains that should use Graph API instead of IMAP.
/// These accounts are affected by a Microsoft server-side IMAP OAuth regression
/// (since Dec 2024) that causes "User is authenticated but not connected" errors.
const PERSONAL_MS_DOMAINS: &[&str] = &[
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "outlook.co.uk",
    "hotmail.co.uk",
    "live.co.uk",
    "outlook.fr",
    "hotmail.fr",
    "live.fr",
    "outlook.de",
    "hotmail.de",
    "live.de",
    "outlook.jp",
    "hotmail.co.jp",
    "live.jp",
];

pub fn is_personal_microsoft(email: &str) -> bool {
    email
        .split('@')
        .nth(1)
        .map(|domain| {
            PERSONAL_MS_DOMAINS
                .iter()
                .any(|d| domain.eq_ignore_ascii_case(d))
        })
        .unwrap_or(false)
}

/// Whether Microsoft's realm answer for an address says it is a personal
/// account under its own domain: `Unknown` is a domain no work tenant owns.
/// `Managed` and `Federated` are tenants; anything unreadable is not a yes.
pub fn realm_is_personal(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["account_type"].as_str().map(|t| t.eq_ignore_ascii_case("Unknown")))
        .unwrap_or(false)
}

/// Ask Microsoft whether `email` is a personal account under its own domain
/// (an alias of an Outlook.com account), which the domain list cannot tell.
/// Personal accounts need Graph transport: their token cannot log in over
/// IMAP. Any failure to ask is `false`, the work-account path the add flow
/// always took.
pub async fn is_personal_microsoft_account(email: &str) -> bool {
    let url = format!(
        "https://login.microsoftonline.com/common/userrealm/{}?api-version=1.0",
        percent_encode(email.trim())
    );
    let client = http_client("microsoft-realm", Some(std::time::Duration::from_secs(8)));
    let Ok(resp) = client.send(client.get(&url)).await else { return false };
    if !resp.status().is_success() {
        return false;
    }
    resp.text().await.map(|body| realm_is_personal(&body)).unwrap_or(false)
}

/// URL of a newest-first message listing, optionally from a moment backwards.
fn messages_list_url(base: &str, folder_id: &str, top: u32, skip: u32, before: Option<&str>) -> String {
    let filter = before.map(|b| format!("&$filter=receivedDateTime le {b}")).unwrap_or_default();
    let folder_id = percent_encode(folder_id);
    format!(
        "{base}/me/mailFolders/{folder_id}/messages?$top={top}&$skip={skip}{filter}&$select=id,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,internetMessageId,flag,bodyPreview&$orderby=receivedDateTime desc"
    )
}

/// Most messages one search reads through: all Graph answers a `$search` with.
const SEARCH_READ_LIMIT: usize = 1000;

/// One folder's search as a request: `$search` (KQL, `ServerSearch::graph_query`) when there is
/// something to look for, else a `$filter` of the yes/no filters, as Graph refuses the two
/// together. `$orderby` goes only with the `$filter`, which must then name the received time
/// first. `None`: the search asks for nothing.
fn search_url(base: &str, folder_id: &str, search: &ServerSearch<'_>, limit: usize) -> Option<String> {
    let query = search.graph_query();
    let ask = if query.is_empty() {
        let mut filter = "receivedDateTime ge 1970-01-01T00:00:00Z".to_string();
        for (asked, clause) in [
            (search.unseen, "isRead eq false"),
            (search.flagged, "flag/flagStatus eq 'flagged'"),
            (search.has_attachments, "hasAttachments eq true"),
        ] {
            if asked {
                filter.push_str(" and ");
                filter.push_str(clause);
            }
        }
        if !(search.unseen || search.flagged || search.has_attachments) {
            return None;
        }
        format!("$filter={filter}&$orderby=receivedDateTime desc")
    } else {
        let phrase = format!("\"{}\"", query.replace(['\r', '\n'], " ").replace('\\', "\\\\").replace('"', "\\\""));
        format!("$search={}", percent_encode(&phrase))
    };
    let (folder_id, top) = (percent_encode(folder_id), limit.clamp(1, SEARCH_READ_LIMIT));
    Some(format!("{base}/me/mailFolders/{folder_id}/messages?$top={top}&{ask}&$select={SYNCED_SELECT}"))
}

/// A `receivedDateTime` as Graph writes it (`2026-01-05T10:00:00Z`, maybe with
/// fractional seconds). Nothing else goes into a `$filter`; `+` is left out as
/// a query would read it as a space.
pub fn is_graph_timestamp(text: &str) -> bool {
    (10..=40).contains(&text.len())
        && text.starts_with(|c: char| c.is_ascii_digit())
        && text.chars().all(|c| c.is_ascii_digit() || matches!(c, 'T' | 'Z' | ':' | '.' | '-'))
}

// ---------------------------------------------------------------------------
// Graph API data structures (serde deserialization from Graph JSON)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphMailFolder {
    pub id: String,
    pub display_name: String,
    pub total_item_count: i64,
    pub unread_item_count: i64,
    #[serde(default)]
    pub child_folder_count: i64,
    /// Graph's own name for a default folder ("inbox", "sentitems", "drafts",
    /// "deleteditems", "junkemail", "archive"); None for a user folder. Filled
    /// by `list_folders` from a `$batch` of well-known lookups. Graph v1.0's
    /// listing has no such property, and `displayName` follows the MAILBOX's
    /// language ("Gesendete Elemente"), so it cannot be the key.
    #[serde(default)]
    pub well_known_name: Option<String>,
    /// The locale-independent name every store keys this folder by: the vault
    /// directory, the sidecar dir with its uid ledger, the local index, the
    /// mirror. Computed here, never read from Graph. When the well-known
    /// lookup fails the whole listing fails, so this is never a display name
    /// standing in for a key the lookup could not resolve.
    #[serde(default, skip_deserializing)]
    pub storage_key: String,
    /// Under another folder: `storage_key` is then a path, the parent's key
    /// and this folder's name around `/`.
    #[serde(default, skip_deserializing)]
    pub nested: bool,
}

impl GraphMailFolder {
    /// The hierarchy delimiter of `storage_key`: none for a top-level folder
    /// with a `/` in its own name, which is no path.
    pub fn delimiter(&self) -> Option<&'static str> {
        (self.nested || !self.storage_key.contains('/')).then_some("/")
    }

    /// The folder as a migration names it: a top-level one by its display
    /// name, one under another by its path.
    pub fn migration_path(&self) -> &str {
        if self.nested { &self.storage_key } else { &self.display_name }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphMessage {
    pub id: String,
    pub subject: Option<String>,
    pub from: Option<GraphEmailAddress>,
    pub to_recipients: Option<Vec<GraphEmailAddress>>,
    pub cc_recipients: Option<Vec<GraphEmailAddress>>,
    pub bcc_recipients: Option<Vec<GraphEmailAddress>>,
    pub received_date_time: Option<String>,
    pub sent_date_time: Option<String>,
    pub is_read: Option<bool>,
    pub has_attachments: Option<bool>,
    pub internet_message_id: Option<String>,
    pub body: Option<GraphBody>,
    pub internet_message_headers: Option<Vec<GraphHeader>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_preview: Option<String>,
    /// Outlook's flag, MailVault's star.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flag: Option<GraphFlag>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphFlag {
    pub flag_status: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEmailAddress {
    pub email_address: GraphEmail,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GraphEmail {
    pub name: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBody {
    pub content_type: Option<String>,
    pub content: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GraphHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
pub struct GraphListResponse<T> {
    pub value: Vec<T>,
    #[serde(rename = "@odata.nextLink")]
    pub next_link: Option<String>,
}

// ---------------------------------------------------------------------------
// GraphMessage → EmailHeader conversion
// ---------------------------------------------------------------------------

impl GraphMessage {
    /// Convert a Graph API message into the app's standard `EmailHeader`.
    /// `uid` is a synthetic UID assigned by the caller (Graph messages use
    /// opaque string IDs, so callers map them to sequential u32 UIDs).
    pub fn to_email_header(&self, uid: u32) -> EmailHeader {
        let from = self
            .from
            .as_ref()
            .map(|f| EmailAddress {
                name: f.email_address.name.clone(),
                address: f
                    .email_address
                    .address
                    .clone()
                    .unwrap_or_default(),
            })
            .unwrap_or_default();

        let to: Vec<EmailAddress> = self
            .to_recipients
            .as_ref()
            .map(|list| {
                list.iter()
                    .map(|r| EmailAddress {
                        name: r.email_address.name.clone(),
                        address: r.email_address.address.clone().unwrap_or_default(),
                    })
                    .collect()
            })
            .unwrap_or_default();

        let cc: Vec<EmailAddress> = self
            .cc_recipients
            .as_ref()
            .map(|list| {
                list.iter()
                    .map(|r| EmailAddress {
                        name: r.email_address.name.clone(),
                        address: r.email_address.address.clone().unwrap_or_default(),
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut flags = Vec::new();
        if self.is_read == Some(true) {
            flags.push("\\Seen".to_string());
        }
        if self.is_flagged() {
            flags.push("\\Flagged".to_string());
        }

        // Extract threading headers from internetMessageHeaders
        let in_reply_to = self.get_header("In-Reply-To");
        let references = self.get_header("References").map(|refs_str| {
            refs_str
                .split_whitespace()
                .map(|s| s.to_string())
                .collect::<Vec<String>>()
        });

        EmailHeader {
            jmap_id: None,
            uid,
            seq: uid,
            display_index: None,
            message_id: self.internet_message_id.clone(),
            in_reply_to,
            references,
            subject: self.subject.clone().unwrap_or_default(),
            from,
            to,
            cc,
            bcc: self.bcc_recipients.as_ref().map(|list| list.iter().map(|r| EmailAddress {
                name: r.email_address.name.clone(), address: r.email_address.address.clone().unwrap_or_default(),
            }).collect()).unwrap_or_default(),
            message_date: self.get_header("Date"),
            received_at: self.received_date_time.clone(),
            sent_at: self.sent_date_time.clone(),
            date: self.received_date_time.clone(),
            internal_date: self.received_date_time.clone(),
            flags,
            size: None,
            has_attachments: self.has_attachments.unwrap_or(false),
            source: Some("graph".to_string()),
            reply_to: None,
            return_path: None,
            authentication_results: self.get_header("Authentication-Results"),
            dkim_signature: self.get_header("DKIM-Signature").and_then(|v| crate::dkim::signature_summary(&v)),
            list_unsubscribe: self.get_header("List-Unsubscribe"),
            list_unsubscribe_post: self.get_header("List-Unsubscribe-Post"),
            list_id: self.get_header("List-Id"),
            precedence: self.get_header("Precedence"),
            auto_reply: None,
            snippet: self.body_preview.clone().filter(|p| !p.trim().is_empty()),
        }
    }

    /// Whether Outlook's flag is set (`flag.flagStatus`).
    pub fn is_flagged(&self) -> bool {
        self.flag.as_ref().and_then(|f| f.flag_status.as_deref()).is_some_and(|s| s.eq_ignore_ascii_case("flagged"))
    }

    /// Look up a header by name from `internetMessageHeaders`.
    fn get_header(&self, name: &str) -> Option<String> {
        self.internet_message_headers.as_ref().and_then(|headers| {
            headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case(name))
                .map(|h| h.value.clone())
        })
    }
}

// ---------------------------------------------------------------------------
// Scope listing rows (abd)
// ---------------------------------------------------------------------------

/// One row of `GraphClient::list_page`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphListed {
    pub id: String,
    /// `receivedDateTime`, UTC milliseconds.
    pub received_ms: i64,
    /// As Graph stores it, angle brackets included.
    pub internet_message_id: Option<String>,
    /// `PR_MESSAGE_SIZE`; `None` when the property did not come back.
    pub size: Option<u32>,
}

/// `GraphClient::get_body`: the body (HTML where the message has one) and Graph's
/// plain-text preview.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBodyOnly {
    pub body: Option<GraphBody>,
    pub body_preview: Option<String>,
}

/// One row of `GraphClient::list_attachments`: metadata, no bytes. `odata_type` is
/// `#microsoft.graph.fileAttachment`, `…itemAttachment` (an attached message) or
/// `…referenceAttachment` (a cloud link, no bytes).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphAttachmentInfo {
    #[serde(rename = "@odata.type", default)]
    pub odata_type: Option<String>,
    pub id: String,
    pub name: Option<String>,
    pub content_type: Option<String>,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub is_inline: bool,
}

/// An attachment's bytes as they arrive (`GraphClient::open_attachment`).
pub struct AttachmentStream {
    resp: reqwest::Response,
}

impl AttachmentStream {
    /// The next chunk, `None` at the end.
    pub async fn chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        self.resp
            .chunk()
            .await
            .map(|c| c.map(|b| b.to_vec()))
            .map_err(|e| format!("Graph open_attachment read error: {}", e))
    }
}

/// One row of `GraphClient::list_since`: the message as the full-header
/// listing reads it, and its `replyTo` (where a reply goes; empty when the sender set none).
#[derive(Debug)]
pub struct GraphSynced {
    pub message: GraphMessage,
    pub reply_to: Vec<EmailAddress>,
}

#[derive(Deserialize)]
struct RawSynced {
    #[serde(flatten)]
    message: GraphMessage,
    #[serde(default, rename = "replyTo")]
    reply_to: Option<Vec<GraphEmailAddress>>,
}

/// The fields a [`GraphSynced`] row is read from.
const SYNCED_SELECT: &str =
    "id,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,internetMessageId,flag,replyTo";

impl RawSynced {
    fn into_synced(self) -> GraphSynced {
        GraphSynced {
            reply_to: self
                .reply_to
                .unwrap_or_default()
                .into_iter()
                .filter_map(|a| {
                    let address = a.email_address.address.filter(|x| !x.trim().is_empty())?;
                    Some(EmailAddress { name: a.email_address.name, address })
                })
                .collect(),
            message: self.message,
        }
    }
}

/// The MAPI property `PR_MESSAGE_SIZE` (Integer 0x0E08), read as an extended
/// property because `message` has no size field.
const SIZE_PROPERTY_ID: &str = "Integer 0x0E08";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawListed {
    id: String,
    received_date_time: Option<String>,
    internet_message_id: Option<String>,
    single_value_extended_properties: Option<Vec<RawProperty>>,
}

#[derive(Deserialize)]
struct RawProperty {
    id: String,
    value: Option<serde_json::Value>,
}

impl RawListed {
    fn into_listed(self) -> Option<GraphListed> {
        let received_ms = chrono::DateTime::parse_from_rfc3339(self.received_date_time.as_deref()?)
            .ok()?
            .timestamp_millis();
        let size = self
            .single_value_extended_properties
            .unwrap_or_default()
            .iter()
            .find(|p| is_size_property(&p.id))
            .and_then(|p| match p.value.as_ref()? {
                serde_json::Value::String(s) => s.trim().parse::<u64>().ok(),
                serde_json::Value::Number(n) => n.as_u64(),
                _ => None,
            })
            .and_then(|n| u32::try_from(n).ok());
        Some(GraphListed { id: self.id, received_ms, internet_message_id: self.internet_message_id, size })
    }
}

/// Graph may echo the property id as `Integer 0xe08`; only the hex matters.
fn is_size_property(id: &str) -> bool {
    let id = id.to_ascii_lowercase().replace(' ', "");
    id == "integer0x0e08" || id == "integer0xe08"
}

/// `error.code` of a Graph error body (`{"error":{"code":"ErrorItemNotFound",…}}`).
fn error_code(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    v.get("error")?.get("code")?.as_str().map(str::to_string)
}

/// What `GraphClient::move_message_outcome` found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MoveOutcome {
    /// Moved; the message's new id in the destination.
    Moved(String),
    /// The source no longer holds the message (404 `ErrorItemNotFound`).
    Gone,
}

/// RFC 3986 percent-encoding of one URL component (unreserved characters pass).
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Is `link` under the Graph base (so it is safe to send the token to it)?
fn is_graph_link(link: &str) -> bool {
    is_link_under(graph_base(), link)
}

fn is_link_under(base: &str, link: &str) -> bool {
    link.strip_prefix(base).is_some_and(|rest| rest.starts_with('/') || rest.starts_with('?'))
}

// ---------------------------------------------------------------------------
// Graph API client
// ---------------------------------------------------------------------------

const GRAPH_BASE_DEFAULT: &str = "https://graph.microsoft.com/v1.0";

/// Where every Graph request goes: Microsoft, unless an e2e run points the
/// client at a mock on this machine with `MAILVAULT_GRAPH_BASE`. The override is
/// honoured only for a plain-http loopback URL with no userinfo, because every
/// request carries the user's bearer token and a base anywhere else would hand
/// it over. The loopback rule is the one `MAILVAULT_IMAP_PLAINTEXT` applies on
/// the IMAP side; unlike that hatch, this one is only ever read in debug
/// builds (`graph_base_env`).
fn resolve_graph_base(env: Option<&str>) -> String {
    let Some(raw) = env.map(str::trim).filter(|s| !s.is_empty()) else {
        return GRAPH_BASE_DEFAULT.to_string();
    };
    let loopback = reqwest::Url::parse(raw).ok().is_some_and(|url| {
        url.scheme() == "http"
            && url.username().is_empty()
            && url.password().is_none()
            && url.host_str().is_some_and(|host| {
                host.eq_ignore_ascii_case("localhost")
                    || host
                        .trim_start_matches('[')
                        .trim_end_matches(']')
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            })
    });
    if loopback {
        warn!("[Graph] MAILVAULT_GRAPH_BASE={} — requests go to a loopback mock", raw);
        raw.trim_end_matches('/').to_string()
    } else {
        warn!("[Graph] MAILVAULT_GRAPH_BASE={} ignored — not a loopback http URL", raw);
        GRAPH_BASE_DEFAULT.to_string()
    }
}

fn graph_base() -> &'static str {
    static BASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BASE.get_or_init(|| resolve_graph_base(graph_base_env().as_deref()))
}

/// The e2e override, read in debug builds only (like `MAILVAULT_TEST_CREDENTIALS`):
/// a shipped binary ignores it, so whoever launches MailVault cannot point the
/// user's Outlook token at a listener of their own, loopback or not.
#[cfg(debug_assertions)]
fn graph_base_env() -> Option<String> {
    std::env::var("MAILVAULT_GRAPH_BASE").ok()
}

#[cfg(not(debug_assertions))]
fn graph_base_env() -> Option<String> {
    None
}

/// Well-known folder name -> the storage key every store uses for it.
pub const WELL_KNOWN: [(&str, &str); 6] = [
    ("inbox", "INBOX"),
    ("sentitems", "Sent"),
    ("drafts", "Drafts"),
    ("deleteditems", "Trash"),
    ("junkemail", "Junk"),
    ("archive", "Archive"),
];

/// Why a `$batch` could not resolve the well-known folders. Throttling is the
/// one failure that clears on its own in seconds, so it is a variant of its own
/// and not a string the caller would have to grep.
#[derive(Debug, PartialEq)]
pub enum BatchError {
    /// A sub-request was throttled; `retry_after` is what Graph said, in
    /// seconds, uncapped — the log reports the server's number, the sleep clamps
    /// it.
    Throttled { id: String, retry_after: u64 },
    /// Anything else: a 5xx sub-response, a missing status.
    Broken(String),
}

impl BatchError {
    pub fn message(&self) -> String {
        match self {
            BatchError::Throttled { id, retry_after } => format!(
                "Graph $batch sub-request {} answered (429:retry_after={})",
                id, retry_after
            ),
            BatchError::Broken(m) => m.clone(),
        }
    }
}

/// `{"responses":[{"id":"sentitems","status":200,"body":{"id":"AAMk…"}}, …]}`
/// -> `[("sentitems", "AAMk…")]`. A 404 is a mailbox without that folder (no
/// Archive), and a 200 without a body id has nothing to tag: both are skipped.
///
/// Every other sub-status FAILS the listing. Graph answers the `$batch` POST
/// 200 and throttles or errors the sub-requests INDIVIDUALLY, so a 429 in here
/// is the same outage as a 429 on the POST — and dropping it would tag nothing
/// and key every folder by display name, the degradation this resolution
/// exists to remove. A throttled sub-request is the common case and reads back
/// as `Throttled`, which `resolve_well_known_ids` retries once.
pub fn parse_well_known_batch(
    json: &serde_json::Value,
) -> Result<Vec<(String, String)>, BatchError> {
    let mut out = Vec::new();
    for r in json["responses"].as_array().into_iter().flatten() {
        let id = r["id"].as_str().unwrap_or("?");
        match r["status"].as_u64() {
            Some(200) => {
                if let Some(folder_id) = r["body"]["id"].as_str() {
                    out.push((id.to_string(), folder_id.to_string()));
                }
            }
            Some(404) => {}
            Some(429) => {
                // Carried uncapped, so the log says what Graph said; the caller
                // clamps it the way `retry_after_secs` clamps the POST's.
                let retry_after = r["headers"]["Retry-After"]
                    .as_str()
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(1);
                return Err(BatchError::Throttled { id: id.to_string(), retry_after });
            }
            Some(status) => {
                return Err(BatchError::Broken(format!(
                    "Graph $batch sub-request {} answered {}",
                    id, status
                )))
            }
            None => {
                return Err(BatchError::Broken(format!(
                    "Graph $batch sub-request {} answered no status",
                    id
                )))
            }
        }
    }
    Ok(out)
}

/// Stamp `well_known_name` on every folder whose id the batch resolved.
pub fn tag_well_known(folders: &mut [GraphMailFolder], resolved: &[(String, String)]) -> usize {
    let mut tagged = 0;
    for f in folders.iter_mut() {
        if let Some((name, _)) = resolved.iter().find(|(_, id)| *id == f.id) {
            f.well_known_name = Some(name.clone());
            tagged += 1;
        }
    }
    tagged
}

/// The key `$batch` earned this folder, or its display name. There is no
/// display-name table: guessing "Sent Items" -> Sent gets an English mailbox
/// right and every other one wrong, which is the bug. A listing whose
/// well-known lookup failed is an error, not a listing keyed by language.
pub fn storage_key_for(folder: &GraphMailFolder) -> String {
    folder
        .well_known_name
        .as_deref()
        .and_then(|n| WELL_KNOWN.iter().find(|(name, _)| *name == n))
        .map(|(_, key)| key.to_string())
        // A user folder literally named "Sent Items" beside a tagged Sent keys
        // as "Sent Items": the display name, never the well-known word.
        .unwrap_or_else(|| folder.display_name.clone())
}

pub fn assign_storage_keys(folders: &mut [GraphMailFolder]) {
    for f in folders.iter_mut() {
        f.storage_key = storage_key_for(f);
    }
}

/// `children` as listed under `folders[parent]`, keyed by their path. A `/`
/// in a name becomes `_`, and a key another folder holds gets a mark of the
/// folder's own id: two folders under one key would file two messages under
/// one uid.
fn add_children(folders: &mut Vec<GraphMailFolder>, parent: usize, children: Vec<GraphMailFolder>) {
    use sha2::{Digest, Sha256};
    let parent_key = folders[parent].storage_key.clone();
    for mut child in children {
        if folders.iter().any(|f| f.id == child.id) {
            continue;
        }
        let mut key = format!("{parent_key}/{}", child.display_name.replace('/', "_"));
        if folders.iter().any(|f| f.storage_key.eq_ignore_ascii_case(&key)) {
            key.push_str(&format!(" {}", &format!("{:x}", Sha256::digest(&child.id))[..8]));
        }
        child.storage_key = key;
        child.nested = true;
        folders.push(child);
    }
}

/// Graph refuses a request body over 4 MB. A `sendMail` MIME body goes
/// base64-encoded, so this caps the encoded bytes (about 3 MB of message).
pub const SEND_MAIL_LIMIT_BYTES: usize = 4 * 1024 * 1024;

/// Why `GraphClient::send_mime` did not send. The words the user reads are
/// `smtp`'s to choose: this says only what happened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendMailError {
    /// Over `SEND_MAIL_LIMIT_BYTES` once encoded: refused before any request.
    TooLarge { encoded_bytes: usize },
    /// The request got no answer (connect, TLS, timeout, a dropped
    /// connection). `maybe_sent` is false only for what reqwest reports as a
    /// failed connect, so Graph cannot have the message; anything else may
    /// have reached it. A connect that hangs fails as a connect too, after
    /// `SEND_CONNECT_TIMEOUT` (`GraphClient::for_send`), since nothing was
    /// written yet; a client without that timeout would report it as the
    /// request's own timeout, so as maybe sent. `detail` is the error with its
    /// causes, the URL left out.
    Transport { timed_out: bool, maybe_sent: bool, detail: String },
    /// Graph answered, and not with a 2xx. `code` and `message` are the error
    /// body's `error.code` / `error.message` when it had them.
    Refused { status: u16, code: Option<String>, message: Option<String>, retry_after: Option<u64> },
}

/// Graph's `emailAddress` object: the address, and the name when there is one.
fn email_address(address: &str, name: Option<&str>) -> serde_json::Value {
    let mut out = serde_json::json!({ "address": address });
    if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        out["name"] = serde_json::json!(name);
    }
    out
}

/// A reqwest error and its causes on one line, the URL left out.
fn error_chain(e: reqwest::Error) -> String {
    crate::net_activity::error_chain(&e.without_url())
}

/// How long a send waits for its connection to open, TCP and TLS, before it
/// gives up. Without it a connect that never answers (a captive portal, a
/// firewall that drops the packets) ran into the request's own timeout,
/// which reads as a send Microsoft may have taken. This way it fails as a
/// connect, before any byte of the request was written. Well under the
/// send's own timeout (a minute at least, `smtp::send_via_graph`).
const SEND_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The send's HTTP client: purpose "send", and a connect that gives up
/// after `connect_timeout`.
fn send_client(connect_timeout: std::time::Duration) -> Tracked {
    http_client_with("send", reqwest::Client::builder().connect_timeout(connect_timeout))
}

/// A send request that got no answer. Only a failed connect wrote nothing,
/// so anything else may have reached Graph (`SendMailError::Transport`).
fn transport_error(e: reqwest::Error) -> SendMailError {
    SendMailError::Transport { timed_out: e.is_timeout(), maybe_sent: !e.is_connect(), detail: error_chain(e) }
}

/// A request before the send itself that got no answer. Nothing can have
/// gone out yet (at most a draft was made), so it is never "maybe sent".
fn before_send_error(e: reqwest::Error) -> SendMailError {
    SendMailError::Transport { timed_out: e.is_timeout(), maybe_sent: false, detail: error_chain(e) }
}

/// What a non-2xx answer of a send request says (`SendMailError::Refused`).
async fn refused(resp: reqwest::Response) -> SendMailError {
    let status = resp.status();
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    let body = resp.text().await.unwrap_or_default();
    let error: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
    let field = |k: &str| error["error"][k].as_str().map(str::to_string).filter(|s| !s.is_empty());
    SendMailError::Refused { status: status.as_u16(), code: field("code"), message: field("message"), retry_after }
}

/// `retry-after` in whole seconds, for the one `$batch` retry. Clamped to
/// 1..=5: capped so a throttled listing cannot hold a caller for the minutes
/// Graph sometimes asks for, floored so `retry-after: 0` is a retry rather than
/// an immediate second hammer. 1 when the header is missing or is an HTTP date.
fn retry_after_secs(headers: &reqwest::header::HeaderMap) -> u64 {
    headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(1)
        .clamp(1, 5)
}

const CONNECT_LIMIT: std::time::Duration = std::time::Duration::from_secs(20);
const SILENCE_LIMIT: std::time::Duration = std::time::Duration::from_secs(60);

pub struct GraphClient {
    // pub (not pub(crate)) so the daemon's migration.rs can issue custom
    // authenticated Graph requests not covered by GraphClient's own methods.
    pub client: Tracked,
    pub access_token: String,
}

impl GraphClient {
    pub fn new(access_token: &str) -> Self {
        Self::for_purpose(access_token, "sync")
    }

    /// A client whose requests show under `purpose` in Network Activity.
    /// A connection that goes silent fails (`with_stall_limits`) instead of holding its caller.
    pub fn for_purpose(access_token: &str, purpose: &str) -> Self {
        Self::with_stall_limits(access_token, purpose, CONNECT_LIMIT, SILENCE_LIMIT)
    }

    /// A client for `send_mime`, purpose "send", whose connection gives up
    /// after `SEND_CONNECT_TIMEOUT`: a send that never left then reports a
    /// failed connect, never one that may have gone out.
    pub fn for_send(access_token: &str) -> Self {
        Self { client: send_client(SEND_CONNECT_TIMEOUT), access_token: access_token.to_string() }
    }

    /// A client whose connection gives up after `connect` and whose every
    /// read (headers, then each chunk of a body) gives up after `read` of
    /// silence: a half-open socket fails instead of holding its caller, and a
    /// long download that keeps moving is never cut. The mobile engine's.
    pub fn with_stall_limits(access_token: &str, purpose: &str, connect: std::time::Duration, read: std::time::Duration) -> Self {
        Self {
            client: http_client_with(purpose, reqwest::Client::builder().connect_timeout(connect).read_timeout(read)),
            access_token: access_token.to_string(),
        }
    }

    /// Its requests shown as `email`'s (`Tracked::for_account`).
    pub fn for_account(mut self, email: &str) -> Self {
        self.client = self.client.for_account(email);
        self
    }

    /// Every mail folder, subfolders too, each stamped with its well-known
    /// name (when it has one) and its storage key. The top-level folders come
    /// first, then each level under them, so the order of a listing without
    /// subfolders (what a backup resumes by) is its beginning. One request
    /// more for each folder that has subfolders; any that fails, fails the
    /// listing: a folder left out would read as one that is gone.
    pub async fn list_folders(&self) -> Result<Vec<GraphMailFolder>, String> {
        self.list_folders_until(|_| false).await
    }

    /// `list_folders`, cut short once it holds the folder keyed `key`: a sync
    /// of one folder does not ask for every subfolder of the mailbox.
    pub async fn list_folders_to(&self, key: &str) -> Result<Vec<GraphMailFolder>, String> {
        self.list_folders_until(|folders| folders.iter().any(|f| f.storage_key == key)).await
    }

    async fn list_folders_until(&self, done: impl Fn(&[GraphMailFolder]) -> bool) -> Result<Vec<GraphMailFolder>, String> {
        let mut folders = self.list_top_folders().await?;
        let mut next = 0;
        while next < folders.len() && !done(&folders) {
            if folders[next].child_folder_count > 0 {
                let children = self.list_child_folders(&folders[next].id).await?;
                add_children(&mut folders, next, children);
            }
            next += 1;
        }
        Ok(folders)
    }

    /// `list_folders` without the subfolders.
    pub async fn list_top_folders(&self) -> Result<Vec<GraphMailFolder>, String> {
        let mut folders = self.folder_pages(format!("{}/me/mailFolders?$top=100", graph_base()), "list_folders").await?;
        // Fail closed: a listing whose keys could not be resolved is an error.
        // Keying by display name instead would re-split the store for exactly
        // the non-English mailboxes this resolution exists for, and the caller
        // already retries a failed listing (10-minute folder cache, scheduler).
        let resolved = self.resolve_well_known_ids().await?;
        // Inbox exists in every mailbox, so zero tags is a broken lookup, not a
        // mailbox without default folders.
        if tag_well_known(&mut folders, &resolved) == 0 {
            return Err("Graph well-known lookup resolved no folder (inbox always exists)".into());
        }
        assign_storage_keys(&mut folders);
        Ok(folders)
    }

    /// One `$batch` of `GET /me/mailFolders/{well-known}?$select=id` for the
    /// six default folders. Well-known names resolve whatever the mailbox's
    /// language calls the folder; the listing's displayName does not.
    ///
    /// A 429 is retried once after `retry-after`, because throttling is the one
    /// failure that clears on its own in seconds. It counts whether Graph
    /// answered the POST 429 or answered 200 and threw the 429 in a
    /// SUB-response, which is the common shape: one retry budget covers both.
    /// Anything else — a second 429 included — is an `Err` the caller retries on
    /// its own schedule.
    async fn resolve_well_known_ids(&self) -> Result<Vec<(String, String)>, String> {
        let requests: Vec<serde_json::Value> = WELL_KNOWN
            .iter()
            .map(|(name, _)| serde_json::json!({
                "id": name,
                "method": "GET",
                "url": format!("/me/mailFolders/{}?$select=id", name),
            }))
            .collect();
        let body = serde_json::json!({ "requests": requests });
        let mut retried = false;
        loop {
            let resp = self
                .client
                .fetch(self.client
                    .post(format!("{}/$batch", graph_base()))
                    .bearer_auth(&self.access_token)
                    .json(&body))
                .await
                .map_err(|e| format!("Graph $batch request failed: {}", e))?;
            let status = resp.status();
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS && !retried {
                let wait = retry_after_secs(resp.headers());
                warn!("[Graph] $batch throttled, one retry in {}s", wait);
                tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                retried = true;
                continue;
            }
            if !status.is_success() {
                // A second 429 keeps the marker the file's other 429 sites use.
                let throttle = (status == reqwest::StatusCode::TOO_MANY_REQUESTS)
                    .then(|| format!("429:retry_after={}", retry_after_secs(resp.headers())));
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Graph $batch failed ({}) {}",
                    throttle.unwrap_or_else(|| status.as_u16().to_string()),
                    body
                ));
            }
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("Graph $batch parse error: {}", e))?;
            match parse_well_known_batch(&json) {
                Err(BatchError::Throttled { id, retry_after }) if !retried => {
                    let wait = retry_after.clamp(1, 5);
                    warn!("[Graph] $batch sub-request {} throttled, one retry in {}s", id, wait);
                    tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                    retried = true;
                }
                other => return other.map_err(|e| e.message()),
            }
        }
    }

    /// List messages in a folder with pagination.
    /// Returns the messages and an optional next-link URL for the next page.
    pub async fn list_messages(
        &self,
        folder_id: &str,
        top: u32,
        skip: u32,
    ) -> Result<(Vec<GraphMessage>, Option<String>), String> {
        self.list_messages_at(&messages_list_url(&graph_base(), folder_id, top, skip, None)).await
    }

    /// The same listing from a moment backwards: messages received at or
    /// before `before` (a `receivedDateTime` Graph itself returned), then
    /// `skip` of those. A position by moment survives mail deleted or arriving
    /// elsewhere in the folder, which a bare `skip` does not.
    pub async fn list_messages_before(
        &self,
        folder_id: &str,
        top: u32,
        skip: u32,
        before: &str,
    ) -> Result<(Vec<GraphMessage>, Option<String>), String> {
        if !is_graph_timestamp(before) {
            return Err("Graph list_messages refused a malformed receivedDateTime".into());
        }
        self.list_messages_at(&messages_list_url(&graph_base(), folder_id, top, skip, Some(before))).await
    }

    /// Continue a full-header listing using Graph's opaque link. The same
    /// response parser and HTTP error handling as the first page apply.
    pub async fn list_messages_next(&self, next: &str) -> Result<(Vec<GraphMessage>, Option<String>), String> {
        if !is_graph_link(next) {
            return Err("Graph list_messages refused a nextLink outside the Graph base".into());
        }
        self.list_messages_at(next).await
    }

    async fn list_messages_at(&self, url: &str) -> Result<(Vec<GraphMessage>, Option<String>), String> {
        let resp = self
            .client
            .fetch(self.client
                .get(url)
                .bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph list_messages request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph list_messages failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Graph list_messages failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        let list: GraphListResponse<GraphMessage> = resp
            .json()
            .await
            .map_err(|e| format!("Graph list_messages parse error: {}", e))?;

        Ok((list.value, list.next_link))
    }

    /// Get a single message with full body and internet headers.
    pub async fn get_message(&self, message_id: &str) -> Result<GraphMessage, String> {
        let url = format!(
            "{}/me/messages/{}?$select=id,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,internetMessageId,body,internetMessageHeaders",
            graph_base(), percent_encode(message_id)
        );

        let resp = self
            .client
            .fetch(self.client
                .get(&url)
                .bearer_auth(&self.access_token)
                .header("Prefer", "outlook.body-content-type=\"html\""))
            .await
            .map_err(|e| format!("Graph get_message request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph get_message failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Graph get_message failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        resp.json()
            .await
            .map_err(|e| format!("Graph get_message parse error: {}", e))
    }

    /// Mark a message as read or unread.
    ///
    /// A 404 `ErrorItemNotFound` is success, as for `delete_message`: the
    /// message is no longer where the list saw it (deleted in Outlook, or moved,
    /// which gives it a new id), so there is nothing left to mark and the vault
    /// copy has already taken the flag. Marking many messages at once
    /// otherwise raised one error per stale id.
    pub async fn set_read_status(
        &self,
        message_id: &str,
        is_read: bool,
    ) -> Result<(), String> {
        self.patch_marks(message_id, serde_json::json!({ "isRead": is_read })).await
    }

    /// The read mark and the star in one request, for a message just copied
    /// here: each is set when true and left alone otherwise.
    pub async fn set_marks(&self, message_id: &str, is_read: bool, flagged: bool) -> Result<(), String> {
        let mut marks = serde_json::Map::new();
        if is_read {
            marks.insert("isRead".into(), true.into());
        }
        if flagged {
            marks.insert("flag".into(), serde_json::json!({ "flagStatus": "flagged" }));
        }
        self.patch_marks(message_id, marks.into()).await
    }

    async fn patch_marks(&self, message_id: &str, marks: serde_json::Value) -> Result<(), String> {
        let url = format!("{}/me/messages/{}", graph_base(), percent_encode(message_id));

        let resp = self
            .client
            .fetch(self.client
                .patch(&url)
                .bearer_auth(&self.access_token)
                .json(&marks))
            .await
            .map_err(|e| format!("Graph set_read_status request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph set_read_status failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            if status == reqwest::StatusCode::NOT_FOUND && error_code(&body).as_deref() == Some("ErrorItemNotFound") {
                return Ok(());
            }
            return Err(format!(
                "Graph set_read_status failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        Ok(())
    }

    /// Outlook's flag is MailVault's star: `flag.flagStatus` flagged / notFlagged.
    ///
    /// Graph has exactly two of our flags — `isRead` above and this one.
    /// \Answered and keywords have no equivalent and never reach here.
    /// A 404 `ErrorItemNotFound` is success, for the reason `set_read_status` gives.
    pub async fn set_flag_status(&self, message_id: &str, flagged: bool) -> Result<(), String> {
        let url = format!("{}/me/messages/{}", graph_base(), percent_encode(message_id));

        let resp = self
            .client
            .fetch(self.client
                .patch(&url)
                .bearer_auth(&self.access_token)
                .json(&serde_json::json!({
                    "flag": { "flagStatus": if flagged { "flagged" } else { "notFlagged" } }
                })))
            .await
            .map_err(|e| format!("Graph set_flag_status request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph set_flag_status failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            if status == reqwest::StatusCode::NOT_FOUND && error_code(&body).as_deref() == Some("ErrorItemNotFound") {
                return Ok(());
            }
            return Err(format!(
                "Graph set_flag_status failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        Ok(())
    }

    /// Delete a message (moves to Deleted Items by default in Graph API).
    ///
    /// A 404 `ErrorItemNotFound` is success: the message is already not there
    /// (deleted in Outlook, or an earlier try that landed), which is what the
    /// delete asked for. A message moved away on the server answers the same
    /// (Graph gives it a new id); the next list shows it where it went. Any
    /// other 404 still fails.
    pub async fn delete_message(&self, message_id: &str) -> Result<(), String> {
        let url = format!("{}/me/messages/{}", graph_base(), percent_encode(message_id));

        let resp = self
            .client
            .fetch(self.client
                .delete(&url)
                .bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph delete_message request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph delete_message failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            if status == reqwest::StatusCode::NOT_FOUND && error_code(&body).as_deref() == Some("ErrorItemNotFound") {
                return Ok(());
            }
            return Err(format!(
                "Graph delete_message failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        Ok(())
    }

    /// Move a message to a different folder. Returns the new message ID.
    /// A message the source no longer holds is an error carrying `(404)`, as
    /// every other 404 (`abd::throttle::classify_graph` reads it as gone).
    pub async fn move_message(
        &self,
        message_id: &str,
        destination_folder_id: &str,
    ) -> Result<String, String> {
        Self::moved_id(self.move_message_outcome(message_id, destination_folder_id).await?)
    }

    /// `move_message` asked once: a lost answer is an error, never a 404 that
    /// may be the move's own work. For a caller that counts what it moved.
    pub async fn move_message_once(&self, message_id: &str, destination_folder_id: &str) -> Result<String, String> {
        Self::moved_id(self.move_message_as(message_id, destination_folder_id, false).await?)
    }

    fn moved_id(outcome: MoveOutcome) -> Result<String, String> {
        match outcome {
            MoveOutcome::Moved(new_id) => Ok(new_id),
            MoveOutcome::Gone => Err("Graph move_message failed (404) ErrorItemNotFound".to_string()),
        }
    }

    /// `move_message`, telling a message the source no longer holds (404
    /// `ErrorItemNotFound`, read as `delete_message` reads it) apart from a
    /// failure: an earlier move that landed with its reply lost answers so,
    /// since Graph gives a moved message a new id.
    pub async fn move_message_outcome(
        &self,
        message_id: &str,
        destination_folder_id: &str,
    ) -> Result<MoveOutcome, String> {
        self.move_message_as(message_id, destination_folder_id, true).await
    }

    async fn move_message_as(&self, message_id: &str, destination_folder_id: &str, repeat: bool) -> Result<MoveOutcome, String> {
        let url = format!("{}/me/messages/{}/move", graph_base(), percent_encode(message_id));

        let req = self
            .client
            .post(&url)
            .bearer_auth(&self.access_token)
            .json(&serde_json::json!({ "destinationId": destination_folder_id }));
        let resp = if repeat { self.client.fetch(req).await } else { self.client.send(req).await }
            .map_err(|e| format!("Graph move_message request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph move_message failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            if status == reqwest::StatusCode::NOT_FOUND && error_code(&body).as_deref() == Some("ErrorItemNotFound") {
                return Ok(MoveOutcome::Gone);
            }
            return Err(format!(
                "Graph move_message failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        let moved: GraphMessage = resp
            .json()
            .await
            .map_err(|e| format!("Graph move_message parse error: {}", e))?;

        Ok(MoveOutcome::Moved(moved.id))
    }

    /// Download the raw MIME (.eml) content of a message.
    pub async fn get_mime_content(&self, message_id: &str) -> Result<Vec<u8>, String> {
        let url = format!("{}/me/messages/{}/$value", graph_base(), percent_encode(message_id));

        let resp = self
            .client
            .fetch(self.client
                .get(&url)
                .bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph get_mime_content request failed: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph get_mime_content failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Graph get_mime_content failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        resp.bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| format!("Graph get_mime_content read error: {}", e))
    }

    // -----------------------------------------------------------------------
    // Migration helpers: MIME upload + folder creation
    // -----------------------------------------------------------------------

    /// Whether Drafts certainly holds no message with `mime`'s Message-ID: an upload whose answer
    /// was lost did not land. `false` when it cannot be told.
    async fn absent_from_drafts(&self, mime: &[u8]) -> bool {
        let Some(id) = crate::maildir::message_id_in(mime) else { return false };
        self.find_by_internet_message_id("drafts", &format!("<{id}>")).await.is_ok_and(|hits| hits.is_empty())
    }

    /// Upload a raw MIME message to the drafts folder, returning the new message ID.
    /// Graph API requires the MIME content to be base64-encoded with Content-Type: text/plain.
    pub async fn create_message_from_mime(&self, mime_bytes: &[u8]) -> Result<String, String> {
        let encoded = base64::engine::general_purpose::STANDARD.encode(mime_bytes);
        let url = format!("{}/me/messages", graph_base());
        let client = self.client.without_limits();
        let limit = std::time::Duration::from_secs(60 + encoded.len() as u64 / 20_000);

        let mut tries = 0;
        let resp = loop {
            let req = client
                .post(&url)
                .bearer_auth(&self.access_token)
                .header("Content-Type", "text/plain")
                .timeout(limit)
                .body(encoded.clone());
            match client.send(req).await {
                Ok(resp) => break resp,
                Err(e) if worth_repeating(&e, tries) && self.absent_from_drafts(mime_bytes).await => {
                    tries += 1;
                    pause_before_repeat(tries).await;
                }
                Err(e) => return Err(format!("Graph create_message_from_mime request failed: {}", e)),
            }
        };

        let status = resp.status();
        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph create_message_from_mime failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Graph create_message_from_mime failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        let msg: GraphMessage = resp
            .json()
            .await
            .map_err(|e| format!("Graph create_message_from_mime parse error: {}", e))?;

        Ok(msg.id)
    }

    /// Send a complete MIME message as it is (`POST /me/sendMail`, the bytes
    /// base64-encoded, `Content-Type: text/plain`). Graph answers 202 and
    /// files the copy in Sent Items itself. Recipients come off the MIME's
    /// To/Cc/Bcc headers: there is no envelope.
    ///
    /// Never retried here: a request that timed out after Graph took it has
    /// already sent the mail, and a second try would send it twice.
    pub async fn send_mime(&self, mime: &[u8], timeout: std::time::Duration) -> Result<(), SendMailError> {
        let encoded = base64::engine::general_purpose::STANDARD.encode(mime);
        if encoded.len() > SEND_MAIL_LIMIT_BYTES {
            return Err(SendMailError::TooLarge { encoded_bytes: encoded.len() });
        }
        let url = format!("{}/me/sendMail", graph_base());
        let resp = self
            .client
            .send(self.client
                .post(&url)
                .bearer_auth(&self.access_token)
                .header("Content-Type", "text/plain")
                .timeout(timeout)
                .body(encoded))
            .await
            .map_err(transport_error)?;

        if resp.status().is_success() {
            return Ok(());
        }
        Err(refused(resp).await)
    }

    /// Send a complete MIME message as `from`, an address of this mailbox
    /// other than the login (`None`: as the login). `keep` false asks for no
    /// copy in Sent Items, which `sendMail` cannot do for MIME. `sendMail` sends as the mailbox whatever the
    /// MIME's From says (an alias comes out as the login), so the message goes
    /// through a draft instead: made from the MIME (`POST /me/messages`), its
    /// `from` set (`PATCH`), read back to make sure Microsoft took it, then
    /// sent (`POST .../send`, 202, Sent filed by Graph). When Microsoft will
    /// not take the alias as sender (it keeps the login, or refuses the
    /// PATCH), the message still goes, as the login, with the alias as
    /// Reply-To so replies reach it: a refusal would make the alias unusable.
    ///
    /// A draft is deleted for good when nothing went out: a refusal before
    /// the send, or a 4xx from it. It stays when the send may have gone
    /// (no answer, or a 5xx, which a gateway can return for a message
    /// Exchange took): it may already be the sent message. The send is never
    /// retried here, for the reason `send_mime` gives.
    pub async fn send_mime_as(
        &self,
        mime: &[u8],
        from: Option<(&str, Option<&str>)>,
        keep: bool,
        timeout: std::time::Duration,
    ) -> Result<(), SendMailError> {
        let encoded = base64::engine::general_purpose::STANDARD.encode(mime);
        if encoded.len() > SEND_MAIL_LIMIT_BYTES {
            return Err(SendMailError::TooLarge { encoded_bytes: encoded.len() });
        }
        let create_url = format!("{}/me/messages", graph_base());
        let resp = self
            .client
            .send(self.client
                .post(&create_url)
                .bearer_auth(&self.access_token)
                .header("Content-Type", "text/plain")
                .timeout(timeout)
                .body(encoded))
            .await
            .map_err(before_send_error)?;
        if !resp.status().is_success() {
            return Err(refused(resp).await);
        }
        #[derive(Deserialize)]
        struct Created {
            id: String,
        }
        let id = resp
            .json::<Created>()
            .await
            .map_err(|e| SendMailError::Transport { timed_out: false, maybe_sent: false, detail: format!("unreadable answer: {e}") })?
            .id;

        let url = format!("{}/me/messages/{}", graph_base(), percent_encode(&id));
        if let Some((from, name)) = from {
            match self.set_draft_from(&url, from, name, timeout).await {
                Ok(true) => {}
                Ok(false) => {
                    warn!("[send] Microsoft kept the login as sender instead of {from}; sending as the login with {from} as Reply-To");
                    if let Err(e) = self.set_draft_reply_to(&url, from, name, timeout).await {
                        self.discard_draft(&id).await;
                        return Err(e);
                    }
                }
                Err(e) => {
                    self.discard_draft(&id).await;
                    return Err(e);
                }
            }
        }
        if !keep {
            // A copy left in Sent is no reason not to send.
            if let Err(e) = self.set_draft_unkept(&url, timeout).await {
                warn!("[send] the Sent copy of a Bcc person's own mail will stay: {e:?}");
            }
        }

        let send_url = format!("{url}/send");
        let resp = self
            .client
            .send(self.client.post(&send_url).bearer_auth(&self.access_token).timeout(timeout))
            .await
            .map_err(transport_error);
        let resp = match resp {
            Ok(resp) => resp,
            Err(e) => {
                if matches!(e, SendMailError::Transport { maybe_sent: false, .. }) {
                    self.discard_draft(&id).await;
                }
                return Err(e);
            }
        };
        let status = resp.status();
        if status.is_success() {
            return Ok(());
        }
        let refusal = refused(resp).await;
        if status.is_client_error() && status != reqwest::StatusCode::REQUEST_TIMEOUT {
            self.discard_draft(&id).await;
        }
        Err(refusal)
    }

    /// Set a draft's `from` and read it back: true when Microsoft took it,
    /// false when it keeps another address or refuses the sender
    /// (`ErrorSendAsDenied`). Nothing here can have sent the message.
    async fn set_draft_from(
        &self,
        url: &str,
        from: &str,
        name: Option<&str>,
        timeout: std::time::Duration,
    ) -> Result<bool, SendMailError> {
        let resp = self
            .client
            .fetch(self.client
                .patch(url)
                .bearer_auth(&self.access_token)
                .timeout(timeout)
                .json(&serde_json::json!({ "from": { "emailAddress": email_address(from, name) } })))
            .await
            .map_err(before_send_error)?;
        if !resp.status().is_success() {
            return match refused(resp).await {
                SendMailError::Refused { code, message, .. }
                    if format!("{} {}", code.as_deref().unwrap_or(""), message.as_deref().unwrap_or(""))
                        .to_lowercase()
                        .contains("sendasdenied") =>
                {
                    Ok(false)
                }
                other => Err(other),
            };
        }

        let read_url = format!("{url}?$select=from");
        let resp = self
            .client
            .fetch(self.client.get(&read_url).bearer_auth(&self.access_token).timeout(timeout))
            .await
            .map_err(before_send_error)?;
        if !resp.status().is_success() {
            return Err(refused(resp).await);
        }
        // An answer that cannot be read says nothing about the sender: a
        // fault to try again, not a reason to fall back.
        let held: serde_json::Value = resp.json().await.map_err(before_send_error)?;
        let kept = held["from"]["emailAddress"]["address"].as_str();
        Ok(kept.is_some_and(|k| k.eq_ignore_ascii_case(from)))
    }

    /// Ask Exchange to file no copy in Sent when the draft at `url` is sent
    /// (PidTagDeleteAfterSubmit). Nothing here can have sent the message.
    async fn set_draft_unkept(&self, url: &str, timeout: std::time::Duration) -> Result<(), SendMailError> {
        let resp = self
            .client
            .fetch(self.client
                .patch(url)
                .bearer_auth(&self.access_token)
                .timeout(timeout)
                .json(&serde_json::json!({ "singleValueExtendedProperties": [{ "id": "Boolean 0x0E01", "value": "true" }] })))
            .await
            .map_err(before_send_error)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(refused(resp).await)
        }
    }

    /// Point a draft's replies at `address`. Nothing here can have sent the message.
    async fn set_draft_reply_to(
        &self,
        url: &str,
        address: &str,
        name: Option<&str>,
        timeout: std::time::Duration,
    ) -> Result<(), SendMailError> {
        let resp = self
            .client
            .fetch(self.client
                .patch(url)
                .bearer_auth(&self.access_token)
                .timeout(timeout)
                .json(&serde_json::json!({ "replyTo": [{ "emailAddress": email_address(address, name) }] })))
            .await
            .map_err(before_send_error)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(refused(resp).await)
        }
    }

    /// Delete a draft for good, best effort and bounded: the send it belonged
    /// to is already settled, and must not wait on this.
    async fn discard_draft(&self, id: &str) {
        let attempt = tokio::time::timeout(std::time::Duration::from_secs(15), self.permanent_delete(id)).await;
        match attempt {
            Ok(Ok(())) => {}
            Ok(Err(e)) => warn!("[send] could not delete the draft an alias send left: {e}"),
            Err(_) => warn!("[send] deleting the draft an alias send left timed out"),
        }
    }

    /// Create a mail folder. If `parent_folder_id` is provided, creates a child folder.
    /// Handles 409 Conflict (folder already exists) by listing the folders it
    /// would sit among (the parent's children, or the top level) and
    /// returning the match: never a namesake elsewhere in the mailbox.
    pub async fn create_folder(
        &self,
        display_name: &str,
        parent_folder_id: Option<&str>,
    ) -> Result<GraphMailFolder, String> {
        let url = match parent_folder_id {
            Some(parent_id) => format!(
                "{}/me/mailFolders/{}/childFolders",
                graph_base(), percent_encode(parent_id)
            ),
            None => format!("{}/me/mailFolders", graph_base()),
        };

        let resp = self
            .client
            .fetch(self.client
                .post(&url)
                .bearer_auth(&self.access_token)
                .json(&serde_json::json!({ "displayName": display_name })))
            .await
            .map_err(|e| format!("Graph create_folder request failed: {}", e))?;

        let status = resp.status();

        // 409 Conflict = folder already exists — find and return it
        if status.as_u16() == 409 {
            let folders = match parent_folder_id {
                Some(parent_id) => self.list_child_folders(parent_id).await?,
                None => self.list_top_folders().await?,
            };
            return folders
                .into_iter()
                .find(|f| f.display_name.eq_ignore_ascii_case(display_name))
                .ok_or_else(|| {
                    format!(
                        "Graph create_folder: 409 Conflict but could not find folder '{}'",
                        display_name
                    )
                });
        }

        if !status.is_success() {
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after = resp.headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30);
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Graph create_folder failed (429:retry_after={}) {}", retry_after, body));
            }
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "Graph create_folder failed ({}) {}",
                status.as_u16(),
                body
            ));
        }

        resp.json()
            .await
            .map_err(|e| format!("Graph create_folder parse error: {}", e))
    }

    /// The folders directly under `parent_id`, every page of them.
    pub async fn list_child_folders(&self, parent_id: &str) -> Result<Vec<GraphMailFolder>, String> {
        self.folder_pages(format!("{}/me/mailFolders/{}/childFolders?$top=100", graph_base(), percent_encode(parent_id)), "list_child_folders").await
    }

    async fn folder_pages(&self, mut url: String, what: &str) -> Result<Vec<GraphMailFolder>, String> {
        let mut out = Vec::new();
        loop {
            let resp = self
                .client
                .fetch(self.client.get(&url).bearer_auth(&self.access_token))
                .await
                .map_err(|e| format!("Graph {what} request failed: {}", e))?;
            if !resp.status().is_success() {
                return Err(Self::failure_text(resp, what).await);
            }
            let page: GraphListResponse<GraphMailFolder> = resp.json().await.map_err(|e| format!("Graph {what} parse error: {}", e))?;
            out.extend(page.value);
            match page.next_link {
                Some(next) if is_graph_link(&next) => url = next,
                Some(_) => return Err(format!("Graph {what} refused a nextLink outside the Graph base")),
                None => return Ok(out),
            }
        }
    }

    /// Rename a folder. Graph names folders, it does not path them, so this is
    /// the whole of a rename — the subtree comes along untouched.
    pub async fn rename_folder(&self, folder_id: &str, display_name: &str) -> Result<(), String> {
        let url = format!("{}/me/mailFolders/{}", graph_base(), percent_encode(folder_id));

        let resp = self
            .client
            .fetch(self.client
                .patch(&url)
                .bearer_auth(&self.access_token)
                .json(&serde_json::json!({ "displayName": display_name })))
            .await
            .map_err(|e| format!("Graph rename_folder request failed: {}", e))?;

        Self::folder_op_status(resp, "rename_folder").await
    }

    /// Move a folder under another one. `destination_id` takes a well-known
    /// name as well as an id, which is what makes "deleteditems" the delete.
    ///
    /// A move whose answer was lost is asked again only when the folder is not
    /// under the destination yet: a second move of it could be refused as a
    /// name already taken there.
    pub async fn move_folder(&self, folder_id: &str, destination_id: &str) -> Result<(), String> {
        let url = format!("{}/me/mailFolders/{}/move", graph_base(), percent_encode(folder_id));
        let mut tries = 0;
        loop {
            let sent = self
                .client
                .send(self.client
                    .post(&url)
                    .bearer_auth(&self.access_token)
                    .json(&serde_json::json!({ "destinationId": destination_id })))
                .await;
            match sent {
                Ok(resp) => return Self::folder_op_status(resp, "move_folder").await,
                Err(e) if worth_repeating(&e, tries) => {
                    tries += 1;
                    pause_before_repeat(tries).await;
                    if self.list_child_folders(destination_id).await?.iter().any(|f| f.id == folder_id) {
                        return Ok(());
                    }
                }
                Err(e) => return Err(format!("Graph move_folder request failed: {}", e)),
            }
        }
    }

    /// Delete a folder for good. Graph's DELETE on a folder outside Deleted
    /// Items moves it there instead, so the caller only reaches this for one
    /// that is already in the bin.
    pub async fn delete_folder(&self, folder_id: &str) -> Result<(), String> {
        let url = format!("{}/me/mailFolders/{}", graph_base(), percent_encode(folder_id));

        let resp = self
            .client
            .fetch(self.client
                .delete(&url)
                .bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph delete_folder request failed: {}", e))?;

        match Self::folder_op_status(resp, "delete_folder").await {
            // Already gone (an earlier try that landed) is what was asked for.
            Err(e) if e.contains("failed (404)") && e.contains("ErrorItemNotFound") => Ok(()),
            done => done,
        }
    }

    /// The response check the three folder operations share, including the 429
    /// branch every other Graph call carries.
    async fn folder_op_status(resp: reqwest::Response, what: &str) -> Result<(), String> {
        if resp.status().is_success() {
            return Ok(());
        }
        Err(Self::failure_text(resp, what).await)
    }

    /// The error text of a non-success answer: `Graph <what> failed (<status>)
    /// <body>`, and for a 429 `(429:retry_after=N)` (30 when the header is
    /// missing), which `abd::throttle::classify_graph` and
    /// `sync_core::throttle::retry_after_from` read back.
    async fn failure_text(resp: reqwest::Response, what: &str) -> String {
        let status = resp.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(30);
            let body = resp.text().await.unwrap_or_default();
            return format!("Graph {} failed (429:retry_after={}) {}", what, retry_after, body);
        }
        let body = resp.text().await.unwrap_or_default();
        format!("Graph {} failed ({}) {}", what, status.as_u16(), body)
    }

    // -----------------------------------------------------------------------
    // Archive, back up & delete (abd::graph_ops)
    // -----------------------------------------------------------------------

    /// Every message id in a folder, for a check that only compares.
    pub async fn all_message_ids(&self, folder_id: &str) -> Result<Vec<String>, String> {
        #[derive(Deserialize)]
        struct Id {
            id: String,
        }
        let mut ids = Vec::new();
        let mut url = format!("{}/me/mailFolders/{}/messages?$top=1000&$select=id", graph_base(), percent_encode(folder_id));
        loop {
            let resp = self
                .client
                .fetch(self.client.get(&url).bearer_auth(&self.access_token))
                .await
                .map_err(|e| format!("Graph all_message_ids request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(Self::failure_text(resp, "all_message_ids").await);
            }
            let page: GraphListResponse<Id> = resp.json().await.map_err(|e| format!("Graph all_message_ids parse error: {e}"))?;
            ids.extend(page.value.into_iter().map(|m| m.id));
            match page.next_link {
                // The link carries the bearer token: only ever to Graph.
                Some(next) if is_graph_link(&next) => url = next,
                Some(_) => return Err("Graph all_message_ids refused a nextLink outside the Graph base".into()),
                None => return Ok(ids),
            }
        }
    }

    /// One page of a folder's messages with what a scope listing needs: the
    /// received time, the Message-ID and the size (`PR_MESSAGE_SIZE`, an
    /// extended property, so `None` when Graph does not return it).
    /// `next` is the previous page's link (`None` = first page). The link is
    /// only followed when it points at the Graph base, because every request
    /// carries the bearer token. A message with no usable `receivedDateTime` is
    /// left out: filing it under 1970 would put it in an "older than" scope.
    pub async fn list_page(
        &self,
        folder_id: &str,
        next: Option<&str>,
    ) -> Result<(Vec<GraphListed>, Option<String>), String> {
        let url = match next {
            Some(link) => {
                if !is_graph_link(link) {
                    return Err("Graph list_page refused a nextLink outside the Graph base".to_string());
                }
                link.to_string()
            }
            None => format!(
                "{}/me/mailFolders/{}/messages?$top=1000&$select=id,receivedDateTime,internetMessageId&$expand={}",
                graph_base(),
                percent_encode(folder_id),
                percent_encode(&format!("singleValueExtendedProperties($filter=id eq '{}')", SIZE_PROPERTY_ID)),
            ),
        };
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph list_page request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "list_page").await);
        }
        let list: GraphListResponse<RawListed> = resp
            .json()
            .await
            .map_err(|e| format!("Graph list_page parse error: {}", e))?;
        let total = list.value.len();
        let rows: Vec<GraphListed> = list.value.into_iter().filter_map(RawListed::into_listed).collect();
        if rows.len() < total {
            warn!("[Graph] list_page left out {} message(s) without a received time", total - rows.len());
        }
        Ok((rows, list.next_link))
    }

    // -----------------------------------------------------------------------
    // Mobile engine: a header window, one folder, a body, attachments one by one
    // -----------------------------------------------------------------------

    /// One page of a folder's messages received at or after `since` (a Graph timestamp, see
    /// `is_graph_timestamp`), newest first, with the list fields and Outlook's flag: the mobile
    /// engine's header window. `next` is the previous page's link (`None` = first page), followed
    /// only under the Graph base since every request carries the token. A failure is
    /// `failure_text` (`(429:retry_after=N)` when throttled).
    pub async fn list_since(
        &self,
        folder_id: &str,
        since: &str,
        next: Option<&str>,
    ) -> Result<(Vec<GraphSynced>, Option<String>), String> {
        self.list_since_ordered(folder_id, since, next, "desc").await
    }

    /// [`GraphClient::list_since`], oldest first: the mobile engine's background pass reads what
    /// arrived in arrival order, so a pass that stops between pages has missed nothing older
    /// than what it read.
    pub async fn list_since_oldest_first(
        &self,
        folder_id: &str,
        since: &str,
        next: Option<&str>,
    ) -> Result<(Vec<GraphSynced>, Option<String>), String> {
        self.list_since_ordered(folder_id, since, next, "asc").await
    }

    async fn list_since_ordered(
        &self,
        folder_id: &str,
        since: &str,
        next: Option<&str>,
        order: &str,
    ) -> Result<(Vec<GraphSynced>, Option<String>), String> {
        let url = match next {
            Some(link) => {
                if !is_graph_link(link) {
                    return Err("Graph list_since refused a nextLink outside the Graph base".to_string());
                }
                link.to_string()
            }
            None => {
                if !is_graph_timestamp(since) {
                    return Err("Graph list_since refused a malformed receivedDateTime".to_string());
                }
                format!(
                    "{}/me/mailFolders/{}/messages?$top=100&$filter=receivedDateTime ge {}&$orderby=receivedDateTime {}&$select={}",
                    graph_base(),
                    percent_encode(folder_id),
                    since,
                    order,
                    SYNCED_SELECT
                )
            }
        };
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph list_since request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "list_since").await);
        }
        let list: GraphListResponse<RawSynced> = resp
            .json()
            .await
            .map_err(|e| format!("Graph list_since parse error: {}", e))?;
        let rows = list.value.into_iter().map(RawSynced::into_synced).collect();
        Ok((rows, list.next_link))
    }

    /// Up to `limit` messages of one folder that match `search`, with the same fields as
    /// [`GraphClient::list_since`]: the server search of both apps (`search_url` spells it).
    /// Pages are followed until `limit`, and at most `SEARCH_READ_LIMIT` messages are read. In no
    /// set order; the caller sorts. A failure is `failure_text`.
    pub async fn search_folder(&self, folder_id: &str, search: &ServerSearch<'_>, limit: usize) -> Result<Vec<GraphSynced>, String> {
        let mut next = search_url(graph_base(), folder_id, search, limit);
        let (mut found, mut read) = (Vec::new(), 0);
        while let Some(url) = next.take() {
            let resp = self
                .client
                .fetch(self.client.get(&url).bearer_auth(&self.access_token))
                .await
                .map_err(|e| format!("Graph search request failed: {}", e))?;
            if !resp.status().is_success() {
                return Err(Self::failure_text(resp, "search").await);
            }
            let list: GraphListResponse<RawSynced> = resp.json().await.map_err(|e| format!("Graph search parse error: {}", e))?;
            let page = list.value.len();
            read += page;
            // `$search` has no key for read and starred.
            found.extend(list.value.into_iter().map(RawSynced::into_synced).filter(|row| {
                (!search.unseen || row.message.is_read != Some(true)) && (!search.flagged || row.message.is_flagged())
            }));
            if page > 0 && found.len() < limit && read < SEARCH_READ_LIMIT {
                next = list.next_link.filter(|link| is_graph_link(link));
            }
        }
        found.truncate(limit);
        Ok(found)
    }

    /// The newest message of a folder (by received time) as `(id, lastModifiedDateTime)`, `None`
    /// for an empty folder: one small request, the mobile engine's live poll compares it with the
    /// last one and syncs only on a difference. A failure is `failure_text`.
    pub async fn newest_in(&self, folder_id: &str) -> Result<Option<(String, Option<String>)>, String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Newest {
            id: String,
            last_modified_date_time: Option<String>,
        }
        let url = format!(
            "{}/me/mailFolders/{}/messages?$top=1&$orderby=receivedDateTime desc&$select=id,lastModifiedDateTime",
            graph_base(),
            percent_encode(folder_id)
        );
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph newest_in request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "newest_in").await);
        }
        let list: GraphListResponse<Newest> = resp
            .json()
            .await
            .map_err(|e| format!("Graph newest_in parse error: {}", e))?;
        Ok(list.value.into_iter().next().map(|m| (m.id, m.last_modified_date_time)))
    }

    /// One folder by its id or a well-known name (`inbox`): its name and counts.
    /// `well_known_name` and `storage_key` are left empty (no `$batch` here).
    pub async fn get_folder(&self, folder_id: &str) -> Result<GraphMailFolder, String> {
        let url = format!(
            "{}/me/mailFolders/{}?$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount",
            graph_base(),
            percent_encode(folder_id)
        );
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph get_folder request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "get_folder").await);
        }
        resp.json().await.map_err(|e| format!("Graph get_folder parse error: {}", e))
    }

    /// The message's body and preview only (`$select=body,bodyPreview`), the body as
    /// HTML where the message has one (`Prefer: outlook.body-content-type="html"`): what a
    /// reader shows, with no attachment bytes. A refused answer is `failure_text`
    /// (`(404)` when the message is gone).
    pub async fn get_body(&self, message_id: &str) -> Result<GraphBodyOnly, String> {
        let url = format!("{}/me/messages/{}?$select=body,bodyPreview", graph_base(), percent_encode(message_id));
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token).header("Prefer", "outlook.body-content-type=\"html\""))
            .await
            .map_err(|e| format!("Graph get_body request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "get_body").await);
        }
        resp.json().await.map_err(|e| format!("Graph get_body parse error: {}", e))
    }

    /// The message's attachments, metadata only, every page of them. `$select` names only
    /// properties of the base `attachment` type (`id,name,contentType,size,isInline`): Graph
    /// answers 400 to one of a derived type's (`contentId`, `contentBytes`) on the collection,
    /// and without a `$select` it would send every file's bytes. `@odata.type` comes back anyway
    /// and tells a file from an item (an attached message) or a reference (a cloud link).
    pub async fn list_attachments(&self, message_id: &str) -> Result<Vec<GraphAttachmentInfo>, String> {
        let mut url = format!(
            "{}/me/messages/{}/attachments?$select=id,name,contentType,size,isInline",
            graph_base(),
            percent_encode(message_id)
        );
        let mut out = Vec::new();
        loop {
            let resp = self
                .client
                .fetch(self.client.get(&url).bearer_auth(&self.access_token))
                .await
                .map_err(|e| format!("Graph list_attachments request failed: {}", e))?;
            if !resp.status().is_success() {
                return Err(Self::failure_text(resp, "list_attachments").await);
            }
            let page: GraphListResponse<GraphAttachmentInfo> =
                resp.json().await.map_err(|e| format!("Graph list_attachments parse error: {}", e))?;
            out.extend(page.value);
            match page.next_link {
                Some(next) if is_graph_link(&next) => url = next,
                Some(_) => return Err("Graph list_attachments refused a nextLink outside the Graph base".into()),
                None => return Ok(out),
            }
        }
    }

    /// Opens one attachment's bytes (`/attachments/{id}/$value`) as a stream the caller reads
    /// chunk by chunk ([`AttachmentStream::chunk`]), so a download shows progress and stops when
    /// asked, and the bytes are never all in memory. An id made only of dots is refused before
    /// any request: as a path segment it would climb to the message's own `$value`. A refused
    /// answer is `failure_text` (`(404)` when gone).
    pub async fn open_attachment(&self, message_id: &str, attachment_id: &str) -> Result<AttachmentStream, String> {
        if attachment_id.is_empty() || attachment_id.bytes().all(|b| b == b'.') {
            return Err("Graph open_attachment refused an attachment id made of dots".to_string());
        }
        let url = format!(
            "{}/me/messages/{}/attachments/{}/$value",
            graph_base(),
            percent_encode(message_id),
            percent_encode(attachment_id)
        );
        let resp = self
            .client
            .open(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph open_attachment request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "open_attachment").await);
        }
        Ok(AttachmentStream { resp })
    }

    /// Does the message still exist (under this id)? A moved message gets a new
    /// id, so the old one answers 404.
    pub async fn message_exists(&self, id: &str) -> Result<bool, String> {
        let url = format!("{}/me/messages/{}?$select=id", graph_base(), percent_encode(id));
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph message_exists request failed: {}", e))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        Self::folder_op_status(resp, "message_exists").await?;
        Ok(true)
    }

    /// The signed-in user's address: `GET /me`'s `mail`, else its
    /// `userPrincipalName`. Needs `User.Read` in the grant (the mobile
    /// engine's sign-in asks for it). `Err` (`Graph me failed (<status>)`)
    /// when Graph refuses, or when it names neither.
    pub async fn me_address(&self) -> Result<String, String> {
        let url = format!("{}/me?$select=mail,userPrincipalName", graph_base());
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph me request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "me").await);
        }
        let m: serde_json::Value = resp.json().await.map_err(|e| format!("Graph me parse error: {}", e))?;
        ["mail", "userPrincipalName"]
            .iter()
            .filter_map(|k| m.get(*k).and_then(|v| v.as_str()).map(str::trim))
            .find(|a| a.contains('@'))
            .map(str::to_string)
            .ok_or_else(|| "Graph me named no address".to_string())
    }

    /// The message's `internetMessageId` as Graph stores it (bracketed), or
    /// `None` when it has none. 404 is `Err` (`Graph message_internet_id failed (404)`).
    pub async fn message_internet_id(&self, id: &str) -> Result<Option<String>, String> {
        let url = format!("{}/me/messages/{}?$select=id,internetMessageId", graph_base(), percent_encode(id));
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph message_internet_id request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "message_internet_id").await);
        }
        let m: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Graph message_internet_id parse error: {}", e))?;
        Ok(m.get("internetMessageId").and_then(|v| v.as_str()).map(str::to_string))
    }

    /// Delete the message for good, skipping the Deleted Items soft delete that
    /// a plain `DELETE` does (`POST .../permanentDelete`, 204).
    pub async fn permanent_delete(&self, id: &str) -> Result<(), String> {
        let url = format!("{}/me/messages/{}/permanentDelete", graph_base(), percent_encode(id));
        let resp = self
            .client
            .fetch(self.client.post(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph permanent_delete request failed: {}", e))?;
        Self::folder_op_status(resp, "permanent_delete").await
    }

    /// Every message id in the folder whose `internetMessageId` is `imid`
    /// (exactly as Graph stores it, angle brackets included). All hits are
    /// returned, up to 10, so a caller can tell a duplicate from a single match.
    pub async fn find_by_internet_message_id(&self, folder_id: &str, imid: &str) -> Result<Vec<String>, String> {
        let filter = format!("internetMessageId eq '{}'", imid.replace('\'', "''"));
        let url = format!(
            "{}/me/mailFolders/{}/messages?$filter={}&$select=id&$top=10",
            graph_base(),
            percent_encode(folder_id),
            percent_encode(&filter),
        );
        let resp = self
            .client
            .fetch(self.client.get(&url).bearer_auth(&self.access_token))
            .await
            .map_err(|e| format!("Graph find_by_internet_message_id request failed: {}", e))?;
        if !resp.status().is_success() {
            return Err(Self::failure_text(resp, "find_by_internet_message_id").await);
        }
        #[derive(Deserialize)]
        struct IdOnly {
            id: String,
        }
        let list: GraphListResponse<IdOnly> = resp
            .json()
            .await
            .map_err(|e| format!("Graph find_by_internet_message_id parse error: {}", e))?;
        Ok(list.value.into_iter().map(|m| m.id).collect())
    }

    /// Every `internetMessageId` in the folder, as Graph stores them
    /// (bracketed), paging by `@odata.nextLink`. A message without one is left
    /// out; a failed page fails the listing, never shortens it.
    pub async fn list_internet_message_ids(&self, folder_id: &str) -> Result<Vec<String>, String> {
        self.internet_message_ids_from(graph_base(), folder_id).await
    }

    /// `list_internet_message_ids` against `base`: a nextLink is followed only
    /// under it, since every request carries the bearer token.
    async fn internet_message_ids_from(&self, base: &str, folder_id: &str) -> Result<Vec<String>, String> {
        #[derive(Deserialize)]
        struct Row {
            #[serde(rename = "internetMessageId")]
            internet_message_id: Option<String>,
        }
        let mut url = format!("{}/me/mailFolders/{}/messages?$select=internetMessageId&$top=1000", base, percent_encode(folder_id));
        let mut ids = Vec::new();
        loop {
            let resp = self
                .client
                .fetch(self.client.get(&url).bearer_auth(&self.access_token))
                .await
                .map_err(|e| format!("Graph list_internet_message_ids request failed: {}", e))?;
            if !resp.status().is_success() {
                return Err(Self::failure_text(resp, "list_internet_message_ids").await);
            }
            let list: GraphListResponse<Row> = resp
                .json()
                .await
                .map_err(|e| format!("Graph list_internet_message_ids parse error: {}", e))?;
            ids.extend(list.value.into_iter().filter_map(|r| r.internet_message_id));
            match list.next_link {
                Some(next) if is_link_under(base, &next) => url = next,
                Some(_) => return Err("Graph list_internet_message_ids refused a nextLink outside the Graph base".to_string()),
                None => return Ok(ids),
            }
        }
    }

    // -----------------------------------------------------------------------
    // Error classification helpers
    // -----------------------------------------------------------------------

    pub fn is_token_expired(error: &str) -> bool {
        error.contains("(401)")
    }

    /// A 429. Every call formats it `(429:retry_after=N)`, so matching `(429)`
    /// alone (as this once did) never fired.
    pub fn is_rate_limited(error: &str) -> bool {
        error.contains("(429)") || error.contains("(429:")
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {

    #[test]
    fn an_attachment_id_of_dots_is_refused_before_any_request() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let c = super::GraphClient::new("t");
        for id in ["", ".", "..", "..."] {
            let e = rt.block_on(c.open_attachment("m=", id)).err().expect("refused");
            assert!(e.contains("made of dots"), "{e}");
        }
    }

    #[test]
    fn a_body_and_attachment_metadata_read() {
        let b: super::GraphBodyOnly = serde_json::from_value(serde_json::json!({
            "body": { "contentType": "html", "content": "<p>x</p>" }, "bodyPreview": "x"
        }))
        .unwrap();
        assert_eq!(b.body.unwrap().content.as_deref(), Some("<p>x</p>"));
        assert_eq!(b.body_preview.as_deref(), Some("x"));
        let page: super::GraphListResponse<super::GraphAttachmentInfo> = serde_json::from_value(serde_json::json!({
            "value": [
                { "@odata.type": "#microsoft.graph.fileAttachment", "id": "a=", "name": "doc.pdf", "contentType": "application/pdf", "size": 1234, "isInline": false },
                { "@odata.type": "#microsoft.graph.referenceAttachment", "id": "b=", "isInline": true }
            ]
        }))
        .unwrap();
        assert_eq!(page.value[0].size, 1234);
        assert_eq!(page.value[0].name.as_deref(), Some("doc.pdf"));
        assert!(page.value[1].is_inline && page.value[1].size == 0);
        assert_eq!(page.value[1].odata_type.as_deref(), Some("#microsoft.graph.referenceAttachment"));
    }

    #[test]
    fn a_window_row_reads_the_message_and_its_flag() {
        let page: super::GraphListResponse<super::RawSynced> = serde_json::from_value(serde_json::json!({
            "value": [
                { "id": "a=", "subject": "One", "isRead": true, "receivedDateTime": "2026-01-05T10:00:00Z", "flag": { "flagStatus": "flagged" } },
                { "id": "b=", "subject": "Two", "flag": { "flagStatus": "notFlagged" } },
                { "id": "c=" }
            ],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/x/messages?$skip=100"
        }))
        .unwrap();
        let flags: Vec<(String, bool)> = page.value.iter().map(|r| (r.message.id.clone(), r.message.is_flagged())).collect();
        assert_eq!(flags, vec![("a=".into(), true), ("b=".into(), false), ("c=".into(), false)]);
        assert_eq!(page.value[0].message.is_read, Some(true));
        assert_eq!(page.value[0].message.subject.as_deref(), Some("One"));
        assert!(page.next_link.is_some());
    }

    #[test]
    fn list_url_without_a_moment_is_the_plain_newest_first_listing() {
        let url = messages_list_url("https://g.test/v1.0", "fld", 200, 400, None);
        assert!(url.starts_with("https://g.test/v1.0/me/mailFolders/fld/messages?$top=200&$skip=400&$select="));
        assert!(url.ends_with("&$orderby=receivedDateTime desc"));
        assert!(!url.contains("$filter"));
    }

    #[test]
    fn a_listed_row_carries_the_body_preview_as_its_snippet() {
        assert!(messages_list_url("https://g.test/v1.0", "fld", 10, 0, None).contains(",bodyPreview"));
        let msg: GraphMessage = serde_json::from_value(serde_json::json!({"id": "m1", "bodyPreview": "Hello there"})).unwrap();
        let row = serde_json::to_value(msg.to_email_header(1)).unwrap();
        assert_eq!(row["snippet"], "Hello there");
    }

    /// The star set in Outlook shows on the desktop's own listing, not only on the phone's.
    #[test]
    fn a_listed_row_carries_outlooks_flag_as_the_star() {
        assert!(messages_list_url("https://g.test/v1.0", "fld", 10, 0, None).contains(",flag,"));
        let row = |status: &str| {
            let msg: GraphMessage = serde_json::from_value(serde_json::json!({"id": "m1", "isRead": true, "flag": {"flagStatus": status}})).unwrap();
            msg.to_email_header(1).flags
        };
        assert_eq!(row("flagged"), ["\\Seen", "\\Flagged"]);
        assert_eq!(row("notFlagged"), ["\\Seen"]);
    }

    #[test]
    fn a_search_is_asked_with_search_or_filter_never_both() {
        let url = |search: ServerSearch| search_url("https://g.test/v1.0", "a/b", &search, 500);
        let words = url(ServerSearch { query: Some("invoice"), unseen: true, ..Default::default() }).unwrap();
        assert!(words.starts_with("https://g.test/v1.0/me/mailFolders/a%2Fb/messages?$top=500&$search=%22invoice%22&$select="), "{words}");
        assert!(!words.contains("$filter") && !words.contains("$orderby"));
        let flags = url(ServerSearch { unseen: true, flagged: true, has_attachments: true, ..Default::default() }).unwrap();
        assert!(flags.contains("&$filter=receivedDateTime ge 1970-01-01T00:00:00Z and isRead eq false and flag/flagStatus eq 'flagged' and hasAttachments eq true&$orderby=receivedDateTime desc&"), "{flags}");
        assert!(!flags.contains("$search"));
        assert!(url(ServerSearch::default()).is_none());
    }

    #[test]
    fn a_folder_id_stays_one_path_segment() {
        let url = messages_list_url("https://g.test/v1.0", "../../users/x?y=1", 10, 0, None);
        assert!(url.starts_with("https://g.test/v1.0/me/mailFolders/..%2F..%2Fusers%2Fx%3Fy%3D1/messages?$top=10"), "{url}");
    }

    #[test]
    fn list_url_from_a_moment_reads_at_or_before_it() {
        let url = messages_list_url("https://g.test/v1.0", "fld", 200, 3, Some("2026-01-05T10:00:00Z"));
        assert!(url.contains("&$skip=3&$filter=receivedDateTime le 2026-01-05T10:00:00Z&$select="));
        assert!(url.ends_with("&$orderby=receivedDateTime desc"));
    }

    #[test]
    fn only_a_graph_timestamp_goes_into_a_filter() {
        for ok in ["2026-01-05T10:00:00Z", "2026-01-05T10:00:00.123Z"] {
            assert!(is_graph_timestamp(ok), "{ok}");
        }
        for bad in ["", "yesterday", "2026-01-05 10:00:00", "2026-01-05T10:00:00+02:00", "2026-01-05T10:00:00Z or true", "x&$top=1", "'; drop"] {
            assert!(!is_graph_timestamp(bad), "{bad}");
        }
    }
    use super::*;

    #[tokio::test]
    async fn full_header_next_link_refuses_foreign_origin_before_sending_token() {
        let client = GraphClient::new("synthetic-token");
        let result = client.list_messages_next("https://untrusted.example/messages?$skiptoken=x").await;
        assert!(result.unwrap_err().contains("outside the Graph base"));
    }

    // -- Domain detection ---------------------------------------------------

    #[test]
    fn insights_graph_dates_keep_receive_send_and_original_separate() {
        let msg: GraphMessage = serde_json::from_value(serde_json::json!({
            "id":"m1", "receivedDateTime":"2026-09-09T00:30:00Z",
            "sentDateTime":"2026-09-08T23:30:00Z",
            "bccRecipients":[{"emailAddress":{"address":"hidden@example.test","name":"Hidden"}}],
            "internetMessageHeaders":[{"name":"Date","value":"Tue, 08 Sep 2026 23:00:00 +0000"}]
        })).unwrap();
        let row = serde_json::to_value(msg.to_email_header(17)).unwrap();
        assert_eq!(row["date"], "2026-09-09T00:30:00Z");
        assert_eq!(row["bcc"][0]["address"], "hidden@example.test");
        assert_eq!(row["receivedAt"], "2026-09-09T00:30:00Z");
        assert_eq!(row["sentAt"], "2026-09-08T23:30:00Z");
        assert_eq!(row["messageDate"], "Tue, 08 Sep 2026 23:00:00 +0000");
    }

    #[test]
    fn graph_header_row_carries_the_dkim_summary() {
        let msg: GraphMessage = serde_json::from_value(serde_json::json!({
            "id":"m1",
            "internetMessageHeaders":[{"name":"DKIM-Signature","value":"v=1; a=rsa-sha256; d=brand.test; s=k1; b=abc="}]
        })).unwrap();
        let row = serde_json::to_value(msg.to_email_header(1)).unwrap();
        assert_eq!(row["dkimSignature"], "a=rsa-sha256; d=brand.test; s=k1");
    }

    #[test]
    fn microsoft_realm_answer_says_whether_a_domain_is_a_work_tenant() {
        // A work tenant's domain is Managed or Federated; a domain Microsoft
        // does not know as a tenant is a personal account's own domain.
        assert!(realm_is_personal(r#"{"ver":"1.0","account_type":"Unknown","cloud_instance_name":"microsoftonline.com"}"#));
        assert!(!realm_is_personal(r#"{"account_type":"Managed","domain_name":"contoso.com"}"#));
        assert!(!realm_is_personal(r#"{"account_type":"Federated","domain_name":"contoso.com"}"#));
        assert!(!realm_is_personal(r#"{"something":"else"}"#));
        assert!(!realm_is_personal("<<not json>>"));
        assert!(!realm_is_personal(""));
    }

    #[test]
    fn test_personal_microsoft_detection() {
        assert!(is_personal_microsoft("user@outlook.com"));
        assert!(is_personal_microsoft("user@Outlook.COM"));
        assert!(is_personal_microsoft("user@hotmail.com"));
        assert!(is_personal_microsoft("user@live.com"));
        assert!(is_personal_microsoft("user@msn.com"));
        assert!(is_personal_microsoft("user@outlook.co.uk"));
        assert!(is_personal_microsoft("user@hotmail.de"));
        assert!(is_personal_microsoft("user@live.fr"));
        assert!(is_personal_microsoft("user@outlook.jp"));
        assert!(is_personal_microsoft("user@hotmail.co.jp"));

        assert!(!is_personal_microsoft("user@gmail.com"));
        assert!(!is_personal_microsoft("user@company.onmicrosoft.com"));
        assert!(!is_personal_microsoft("user@custom-domain.com"));
        assert!(!is_personal_microsoft("noatsign"));
        assert!(!is_personal_microsoft(""));
    }

    // -- JSON parsing -------------------------------------------------------

    #[test]
    fn test_parse_graph_folder_response() {
        let json = r#"{
            "value": [
                {
                    "id": "inbox-id-123",
                    "displayName": "Inbox",
                    "totalItemCount": 42,
                    "unreadItemCount": 5,
                    "childFolderCount": 2
                },
                {
                    "id": "sent-id-456",
                    "displayName": "Sent Items",
                    "totalItemCount": 100,
                    "unreadItemCount": 0
                }
            ]
        }"#;

        let resp: GraphListResponse<GraphMailFolder> = serde_json::from_str(json).unwrap();
        assert_eq!(resp.value.len(), 2);
        assert_eq!(resp.value[0].display_name, "Inbox");
        assert_eq!(resp.value[0].total_item_count, 42);
        assert_eq!(resp.value[0].unread_item_count, 5);
        assert_eq!(resp.value[0].child_folder_count, 2);
        assert_eq!(resp.value[1].display_name, "Sent Items");
        // childFolderCount defaults to 0 when missing
        assert_eq!(resp.value[1].child_folder_count, 0);
        assert!(resp.next_link.is_none());
    }

    #[test]
    fn test_parse_graph_message_response() {
        let json = r#"{
            "value": [
                {
                    "id": "msg-id-abc",
                    "subject": "Hello World",
                    "from": {
                        "emailAddress": {
                            "name": "Alice",
                            "address": "alice@outlook.com"
                        }
                    },
                    "toRecipients": [
                        {
                            "emailAddress": {
                                "name": "Bob",
                                "address": "bob@example.com"
                            }
                        }
                    ],
                    "ccRecipients": [],
                    "receivedDateTime": "2025-01-15T10:30:00Z",
                    "isRead": true,
                    "hasAttachments": false,
                    "internetMessageId": "<msg123@outlook.com>"
                }
            ]
        }"#;

        let resp: GraphListResponse<GraphMessage> = serde_json::from_str(json).unwrap();
        assert_eq!(resp.value.len(), 1);

        let msg = &resp.value[0];
        assert_eq!(msg.id, "msg-id-abc");
        assert_eq!(msg.subject.as_deref(), Some("Hello World"));
        assert_eq!(
            msg.from.as_ref().unwrap().email_address.address.as_deref(),
            Some("alice@outlook.com")
        );
        assert_eq!(msg.is_read, Some(true));
        assert_eq!(msg.has_attachments, Some(false));
        assert_eq!(
            msg.internet_message_id.as_deref(),
            Some("<msg123@outlook.com>")
        );
    }

    #[test]
    fn test_graph_message_to_email_header() {
        let msg = GraphMessage {
            flag: None,
            id: "msg-id-1".to_string(),
            subject: Some("Test Subject".to_string()),
            from: Some(GraphEmailAddress {
                email_address: GraphEmail {
                    name: Some("Sender Name".to_string()),
                    address: Some("sender@outlook.com".to_string()),
                },
            }),
            to_recipients: Some(vec![GraphEmailAddress {
                email_address: GraphEmail {
                    name: Some("Recipient".to_string()),
                    address: Some("recipient@example.com".to_string()),
                },
            }]),
            bcc_recipients: None,
            cc_recipients: Some(vec![GraphEmailAddress {
                email_address: GraphEmail {
                    name: None,
                    address: Some("cc@example.com".to_string()),
                },
            }]),
            sent_date_time: None,
            received_date_time: Some("2025-01-15T10:30:00Z".to_string()),
            is_read: Some(true),
            has_attachments: Some(true),
            internet_message_id: Some("<test-123@outlook.com>".to_string()),
            body: None,
            internet_message_headers: None,
            body_preview: None,
        };

        let header = msg.to_email_header(42);

        assert_eq!(header.uid, 42);
        assert_eq!(header.seq, 42);
        assert_eq!(header.subject, "Test Subject");
        assert_eq!(header.from.name.as_deref(), Some("Sender Name"));
        assert_eq!(header.from.address, "sender@outlook.com");
        assert_eq!(header.to.len(), 1);
        assert_eq!(header.to[0].address, "recipient@example.com");
        assert_eq!(header.cc.len(), 1);
        assert_eq!(header.cc[0].address, "cc@example.com");
        assert!(header.bcc.is_empty());
        assert_eq!(header.date.as_deref(), Some("2025-01-15T10:30:00Z"));
        assert!(header.flags.contains(&"\\Seen".to_string()));
        assert!(header.has_attachments);
        assert_eq!(
            header.message_id.as_deref(),
            Some("<test-123@outlook.com>")
        );
        assert_eq!(header.source.as_deref(), Some("graph"));
        assert!(header.in_reply_to.is_none());
        assert!(header.references.is_none());
    }

    #[test]
    fn test_pagination_next_link() {
        let json = r#"{
            "value": [],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=50"
        }"#;

        let resp: GraphListResponse<GraphMessage> = serde_json::from_str(json).unwrap();
        assert!(resp.value.is_empty());
        assert_eq!(
            resp.next_link.as_deref(),
            Some("https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=50")
        );
    }

    // -- Error classification -----------------------------------------------

    #[test]
    fn test_error_classification() {
        assert!(GraphClient::is_token_expired(
            "Graph get_message failed (401) Unauthorized"
        ));
        assert!(!GraphClient::is_token_expired(
            "Graph get_message failed (403) Forbidden"
        ));
        assert!(GraphClient::is_rate_limited(
            "Graph list_messages failed (429) Too Many Requests"
        ));
        assert!(!GraphClient::is_rate_limited(
            "Graph list_messages failed (500) Server Error"
        ));
    }

    #[test]
    fn a_retry_after_429_is_rate_limited_and_its_seconds_are_readable() {
        // Every call formats a 429 this way; matching "(429)" alone never fired.
        let e = "Graph move_message failed (429:retry_after=12) {\"error\":{}}";
        assert!(GraphClient::is_rate_limited(e));
        assert_eq!(crate::sync_core::throttle::retry_after_from(e), Some(12));
        assert!(!GraphClient::is_rate_limited("Graph x failed (4290) nope"));
    }

    #[test]
    fn percent_encode_keeps_unreserved_and_escapes_the_rest() {
        assert_eq!(percent_encode("AaZz09-._~"), "AaZz09-._~");
        assert_eq!(percent_encode("a b+c&d='e'<x@y>"), "a%20b%2Bc%26d%3D%27e%27%3Cx%40y%3E");
        assert_eq!(percent_encode("\u{e4}"), "%C3%A4");
    }

    #[test]
    fn the_size_property_is_read_case_insensitively_and_absent_means_none() {
        let listed = |props: serde_json::Value| -> Option<GraphListed> {
            serde_json::from_value::<RawListed>(serde_json::json!({
                "id": "m", "receivedDateTime": "2024-03-01T10:00:00Z", "singleValueExtendedProperties": props
            }))
            .unwrap()
            .into_listed()
        };
        assert_eq!(listed(serde_json::json!([{"id": "Integer 0x0E08", "value": "2048"}])).unwrap().size, Some(2048));
        assert_eq!(listed(serde_json::json!([{"id": "integer 0xe08", "value": 12}])).unwrap().size, Some(12));
        assert_eq!(listed(serde_json::json!([{"id": "Integer 0x0E08", "value": "-5"}])).unwrap().size, None);
        assert_eq!(listed(serde_json::json!([{"id": "Integer 0x0E08", "value": "99999999999"}])).unwrap().size, None);
        assert_eq!(listed(serde_json::json!([{"id": "String 0x0037", "value": "3"}])).unwrap().size, None);
        assert_eq!(listed(serde_json::Value::Null).unwrap().size, None);
        let undated: RawListed = serde_json::from_value(serde_json::json!({"id": "m"})).unwrap();
        assert!(undated.into_listed().is_none());
        let bad: RawListed = serde_json::from_value(serde_json::json!({"id": "m", "receivedDateTime": "soon"})).unwrap();
        assert!(bad.into_listed().is_none());
    }

    #[test]
    fn only_a_link_under_the_graph_base_is_followed() {
        let base = graph_base().to_string();
        assert!(is_graph_link(&format!("{base}/me/mailFolders/x/messages?$skiptoken=1")));
        assert!(!is_graph_link(&format!("{base}.evil.example/me")));
        assert!(!is_graph_link("https://evil.example/v1.0/me"));
        assert!(!is_graph_link(&format!("{base}9/me")));
    }

    // -- Edge cases ---------------------------------------------------------

    #[test]
    fn test_message_with_no_from() {
        let msg = GraphMessage {
            flag: None,
            id: "msg-no-from".to_string(),
            subject: None,
            from: None,
            to_recipients: None,
            bcc_recipients: None,
            cc_recipients: None,
            sent_date_time: None,
            received_date_time: None,
            is_read: None,
            has_attachments: None,
            internet_message_id: None,
            body: None,
            internet_message_headers: None,
            body_preview: None,
        };

        let header = msg.to_email_header(1);

        // from falls back to default EmailAddress
        assert_eq!(header.from.address, "unknown@unknown.com");
        assert_eq!(header.from.name.as_deref(), Some("Unknown"));
        assert_eq!(header.subject, "");
        assert!(header.to.is_empty());
        assert!(header.cc.is_empty());
        assert!(header.flags.is_empty()); // is_read is None
        assert!(!header.has_attachments);
        assert!(header.date.is_none());
        assert!(header.message_id.is_none());
    }

    #[test]
    fn test_message_with_headers_for_threading() {
        let msg = GraphMessage {
            flag: None,
            id: "msg-threaded".to_string(),
            subject: Some("Re: Discussion".to_string()),
            from: Some(GraphEmailAddress {
                email_address: GraphEmail {
                    name: Some("Alice".to_string()),
                    address: Some("alice@outlook.com".to_string()),
                },
            }),
            to_recipients: None,
            bcc_recipients: None,
            cc_recipients: None,
            sent_date_time: None,
            received_date_time: Some("2025-02-01T12:00:00Z".to_string()),
            is_read: Some(false),
            has_attachments: Some(false),
            internet_message_id: Some("<reply-456@outlook.com>".to_string()),
            body: None,
            internet_message_headers: Some(vec![
                GraphHeader {
                    name: "In-Reply-To".to_string(),
                    value: "<original-123@outlook.com>".to_string(),
                },
                GraphHeader {
                    name: "References".to_string(),
                    value: "<root-000@outlook.com> <original-123@outlook.com>".to_string(),
                },
            ]),
            body_preview: None,
        };

        let header = msg.to_email_header(99);

        assert_eq!(
            header.in_reply_to.as_deref(),
            Some("<original-123@outlook.com>")
        );
        let refs = header.references.unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0], "<root-000@outlook.com>");
        assert_eq!(refs[1], "<original-123@outlook.com>");

        // is_read false → no \\Seen flag
        assert!(header.flags.is_empty());
    }

    // -- Base URL override ---------------------------------------------------

    #[test]
    fn graph_base_defaults_to_microsoft() {
        assert_eq!(resolve_graph_base(None), "https://graph.microsoft.com/v1.0");
        assert_eq!(resolve_graph_base(Some("")), "https://graph.microsoft.com/v1.0");
    }

    #[test]
    fn graph_base_override_is_honoured_for_loopback_http_only() {
        assert_eq!(resolve_graph_base(Some("http://127.0.0.1:43123/v1.0")), "http://127.0.0.1:43123/v1.0");
        assert_eq!(resolve_graph_base(Some("http://localhost:43123/v1.0/")), "http://localhost:43123/v1.0");
        assert_eq!(resolve_graph_base(Some("http://[::1]:43123/v1.0")), "http://[::1]:43123/v1.0");
        // Every request carries the user's bearer token: anywhere but this
        // machine, and the override would hand it over.
        for hostile in [
            "https://graph.example.com/v1.0",
            "http://graph.example.com/v1.0",
            "http://127.0.0.1.example.com/v1.0",
            "http://127.0.0.1:80@example.com/v1.0",
            "http://localhost@example.com/v1.0",
            "ftp://127.0.0.1/v1.0",
            "not a url",
        ] {
            assert_eq!(resolve_graph_base(Some(hostile)), "https://graph.microsoft.com/v1.0", "{hostile}");
        }
    }
    #[test]
    fn a_folder_under_another_is_keyed_by_its_path() {
        let mut folders = vec![folder("in", "Posteingang"), folder("w", "Work"), folder("odd", "A/B")];
        tag_well_known(&mut folders, &[("inbox".into(), "in".into())]);
        assign_storage_keys(&mut folders);
        add_children(&mut folders, 0, vec![folder("i1", "Bills")]);
        add_children(&mut folders, 1, vec![folder("c1", "Clients"), folder("c2", "clients"), folder("c3", "Q1/Q2"), folder("w", "Work")]);
        add_children(&mut folders, 4, vec![folder("d1", "Old")]);
        let keys: Vec<&str> = folders.iter().map(|f| f.storage_key.as_str()).collect();
        assert_eq!(keys[..5], ["INBOX", "Work", "A/B", "INBOX/Bills", "Work/Clients"]);
        assert!(keys[5].starts_with("Work/clients ") && keys[5].len() == "Work/clients ".len() + 8, "{keys:?}");
        assert_eq!(keys[6..], ["Work/Q1_Q2", "Work/Clients/Old"], "a folder listed twice is one folder");
        assert_eq!((folders[2].delimiter(), folders[4].delimiter()), (None, Some("/")));
        assert_eq!((folders[0].migration_path(), folders[4].migration_path()), ("Posteingang", "Work/Clients"));
    }

    // -- Storage keys ---------------------------------------------------------

    fn folder(id: &str, display: &str) -> GraphMailFolder {
        serde_json::from_value(serde_json::json!({
            "id": id, "displayName": display, "totalItemCount": 1, "unreadItemCount": 0
        })).unwrap()
    }

    #[test]
    fn parse_well_known_batch_keeps_200s_and_skips_the_rest() {
        let json = serde_json::json!({ "responses": [
            { "id": "inbox", "status": 200, "body": { "id": "fld-inbox" } },
            { "id": "sentitems", "status": 200, "body": { "id": "fld-sent" } },
            { "id": "archive", "status": 404, "body": { "error": { "code": "ErrorItemNotFound" } } },
            { "id": "drafts", "status": 200 }
        ]});
        assert_eq!(
            parse_well_known_batch(&json).unwrap(),
            vec![("inbox".to_string(), "fld-inbox".to_string()), ("sentitems".to_string(), "fld-sent".to_string())]
        );
        assert!(parse_well_known_batch(&serde_json::json!({})).unwrap().is_empty());
    }

    #[test]
    fn parse_well_known_batch_fails_on_a_throttled_or_broken_sub_request() {
        // Graph answers the POST 200 and throttles the sub-requests one by one.
        // Dropping those silently tags nothing, and every folder then keys by
        // display name: the degradation this resolution exists to remove.
        let throttled = serde_json::json!({ "responses": [
            { "id": "inbox", "status": 200, "body": { "id": "fld-inbox" } },
            { "id": "sentitems", "status": 429, "headers": { "Retry-After": "7" } }
        ]});
        // Throttle and breakage are separate variants, because the caller retries
        // the first once and gives up on the second.
        let err = parse_well_known_batch(&throttled).unwrap_err();
        assert_eq!(err, BatchError::Throttled { id: "sentitems".to_string(), retry_after: 7 });
        assert!(
            err.message().contains("(429:retry_after=7)"),
            "carries the throttle marker: {}",
            err.message()
        );

        let broken = serde_json::json!({ "responses": [
            { "id": "inbox", "status": 500, "body": { "error": { "code": "InternalServerError" } } }
        ]});
        match parse_well_known_batch(&broken).unwrap_err() {
            BatchError::Broken(msg) => assert!(msg.contains("inbox") && msg.contains("500"), "{msg}"),
            e => panic!("a 5xx sub-response is not a throttle: {e:?}"),
        }

        // A 429 with no Retry-After still names a wait, so the marker is uniform
        // and the retry has a floor.
        let bare = serde_json::json!({ "responses": [{ "id": "archive", "status": 429 }] });
        assert_eq!(
            parse_well_known_batch(&bare).unwrap_err(),
            BatchError::Throttled { id: "archive".to_string(), retry_after: 1 }
        );

        // A 404 is a mailbox without that folder (no Archive), not a failure.
        let missing = serde_json::json!({ "responses": [
            { "id": "archive", "status": 404 },
            { "id": "inbox", "status": 200, "body": { "id": "fld-inbox" } }
        ]});
        assert_eq!(
            parse_well_known_batch(&missing).unwrap(),
            vec![("inbox".to_string(), "fld-inbox".to_string())]
        );
    }

    #[test]
    fn tag_well_known_matches_by_id_and_counts() {
        let mut folders = vec![folder("fld-sent", "Gesendete Elemente"), folder("fld-proj", "Projekte")];
        let resolved = vec![("sentitems".to_string(), "fld-sent".to_string()), ("archive".to_string(), "fld-none".to_string())];
        assert_eq!(tag_well_known(&mut folders, &resolved), 1);
        assert_eq!(folders[0].well_known_name.as_deref(), Some("sentitems"));
        assert_eq!(folders[1].well_known_name, None);
    }

    #[test]
    fn storage_key_comes_from_the_well_known_name_first() {
        let mut f = folder("fld-sent", "Gesendete Elemente");
        f.well_known_name = Some("sentitems".to_string());
        assert_eq!(storage_key_for(&f), "Sent");
        let mut i = folder("fld-inbox", "Posteingang");
        i.well_known_name = Some("inbox".to_string());
        assert_eq!(storage_key_for(&i), "INBOX");
        for (name, key) in WELL_KNOWN {
            let mut g = folder("x", "anything");
            g.well_known_name = Some(name.to_string());
            assert_eq!(storage_key_for(&g), key);
        }
    }

    #[test]
    fn storage_key_is_the_display_name_for_an_untagged_folder_even_when_it_looks_well_known() {
        // Only the $batch decides which folder is the real Sent. A folder the
        // batch did not name keys as whatever it is called, English or not.
        assert_eq!(storage_key_for(&folder("x", "Sent Items")), "Sent Items");
        assert_eq!(storage_key_for(&folder("y", "deleted items")), "deleted items");
        assert_eq!(storage_key_for(&folder("z", "Projekte")), "Projekte");
    }

    #[test]
    fn retry_after_defaults_to_one_second_and_caps_at_five() {
        use reqwest::header::{HeaderMap, HeaderValue};
        let mut h = HeaderMap::new();
        assert_eq!(retry_after_secs(&h), 1, "no header at all");
        h.insert("retry-after", HeaderValue::from_static("3"));
        assert_eq!(retry_after_secs(&h), 3);
        h.insert("retry-after", HeaderValue::from_static("120"));
        assert_eq!(retry_after_secs(&h), 5, "a long backoff must not stall the listing");
        h.insert("retry-after", HeaderValue::from_static("Wed, 21 Oct 2026 07:28:00 GMT"));
        assert_eq!(retry_after_secs(&h), 1, "the HTTP-date form is not seconds");
        h.insert("retry-after", HeaderValue::from_static("0"));
        assert_eq!(retry_after_secs(&h), 1, "a zero wait is not a retry, it is a hammer");
    }

    #[test]
    fn assign_storage_keys_fills_every_folder() {
        let mut folders = vec![folder("fld-sent", "Gesendete Elemente"), folder("fld-proj", "Projekte")];
        folders[0].well_known_name = Some("sentitems".to_string());
        assign_storage_keys(&mut folders);
        assert_eq!(folders[0].storage_key, "Sent");
        assert_eq!(folders[1].storage_key, "Projekte");
    }

    #[test]
    fn folder_serializes_the_new_fields_in_camel_case() {
        let mut f = folder("fld-sent", "Gesendete Elemente");
        f.well_known_name = Some("sentitems".to_string());
        f.storage_key = "Sent".to_string();
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(v["wellKnownName"], "sentitems");
        assert_eq!(v["storageKey"], "Sent");
        // A listing parsed from Graph never carries storageKey; it defaults.
        let parsed: GraphMailFolder = serde_json::from_value(serde_json::json!({
            "id": "a", "displayName": "b", "totalItemCount": 0, "unreadItemCount": 0, "storageKey": "IGNORED"
        })).unwrap();
        assert_eq!(parsed.storage_key, "");
        assert_eq!(parsed.well_known_name, None);
    }

    // -- A send whose connection never opens ---------------------------------

    #[tokio::test]
    async fn list_internet_message_ids_uses_graph_base_and_pages() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1.0", listener.local_addr().unwrap());
        let pages = [
            serde_json::json!({"value": [{"internetMessageId": "<a@x>"}, {"internetMessageId": null}], "@odata.nextLink": format!("{base}/me/mailFolders/f/messages?$skiptoken=2")}),
            serde_json::json!({"value": [{"internetMessageId": "<b@x>"}]}),
        ];
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for page in pages {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = s.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                seen.push(String::from_utf8_lossy(&buf).lines().next().unwrap_or_default().to_string());
                let body = page.to_string();
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                s.write_all(resp.as_bytes()).await.unwrap();
            }
            seen
        });

        let ids = GraphClient::new("tok").internet_message_ids_from(&base, "fold/er").await.unwrap();

        assert_eq!(ids, ["<a@x>", "<b@x>"]);
        let seen = server.await.unwrap();
        assert_eq!(seen[0], "GET /v1.0/me/mailFolders/fold%2Fer/messages?$select=internetMessageId&$top=1000 HTTP/1.1");
        assert_eq!(seen[1], "GET /v1.0/me/mailFolders/f/messages?$skiptoken=2 HTTP/1.1");
        assert!(is_link_under(&base, &format!("{base}/me?x")));
        assert!(!is_link_under(&base, &format!("{base}.evil/me")));
        assert!(!is_link_under(&base, "https://evil.example/v1.0/me"));
    }

    /// A loopback port whose accept queue is full: nothing accepts, so the
    /// kernel drops the next SYN and a connect to it hangs (Linux). Where the
    /// system resets a full queue instead (macOS 27, Windows), a loopback
    /// address the host does not hold: macOS routes 127.0.0.2 to lo0 and
    /// drops it there, so that connect hangs too, with no network involved.
    /// `None` where neither hangs (Windows).
    /// The listener and the connections that fill it must outlive the test.
    async fn hanging_port() -> Option<(std::net::SocketAddr, tokio::net::TcpListener, Vec<std::net::TcpStream>)> {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let listener = socket.listen(1).unwrap();
        let addr = listener.local_addr().unwrap();
        let hangs = |addr| matches!(std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)), Err(e) if e.kind() == std::io::ErrorKind::TimedOut);
        let mut held = Vec::new();
        for _ in 0..64 {
            match std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)) {
                Ok(stream) => held.push(stream),
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => return Some((addr, listener, held)),
                Err(_) => break,
            }
        }
        // Windows reports a refused loopback connect only after its retries,
        // which a short probe would take for a hang.
        let unheld = std::net::SocketAddr::from(([127, 0, 0, 2], addr.port()));
        (cfg!(target_os = "macos") && hangs(unheld)).then_some((unheld, listener, held))
    }

    /// A captive portal or a firewall that drops the packets: the connect to
    /// Graph never opens and nothing is written, so the send could not reach
    /// Microsoft, which may be tried again. The send client's connect timeout
    /// fires first and says so. Without one (the control, the client sends
    /// used before) the request's own timeout fired first, and reqwest called
    /// that a timeout, not a connect: "may have gone out", the end of a
    /// scheduled send. The timeouts are shortened here because a system may
    /// give up a dropped loopback SYN by itself after some seconds (Windows
    /// after about 3, then refuses, which is not a hang); the real ones are 20
    /// seconds for the connect and a minute or more for the send.
    #[tokio::test]
    async fn a_send_whose_connection_never_opens_was_not_sent() {
        let Some((addr, _listener, _held)) = hanging_port().await else {
            assert!(!cfg!(target_os = "macos"), "a connect to an address lo0 does not hold must hang on macOS");
            eprintln!("skipped: this system refuses every loopback connect instead of leaving one hanging");
            return;
        };
        let url = format!("http://{addr}/me/sendMail");
        let request_timeout = std::time::Duration::from_secs(2);
        assert!(SEND_CONNECT_TIMEOUT < std::time::Duration::from_secs(60), "the connect must give up before the send does");

        let send = send_client(std::time::Duration::from_millis(1000));
        let err = send.send(send.post(&url).timeout(request_timeout).body("mime")).await.expect_err("nothing accepts");
        let SendMailError::Transport { maybe_sent, detail, .. } = transport_error(err) else { panic!("a transport error") };
        assert!(!maybe_sent, "nothing was written: {detail}");
        assert!(crate::net::looks_like_network_down(&detail), "{detail}");

        let plain = http_client("send", None);
        let err = plain.send(plain.post(&url).timeout(request_timeout).body("mime")).await.expect_err("nothing accepts");
        let control = transport_error(err);
        assert!(matches!(control, SendMailError::Transport { maybe_sent: true, timed_out: true, .. }), "control: {control:?}");
    }
}
